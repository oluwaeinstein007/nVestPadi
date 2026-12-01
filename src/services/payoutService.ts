/**
 * Keeps US dividends and crypto staking yields up to date.
 *
 * - US calendar: Nasdaq lists dividends by ex-dividend date, so the sync asks for each weekday from a couple of
 *   weeks back to `AHEAD_DAYS` ahead, keeps the tracked stocks and stores them. Runs at most every `EVERY_HOURS`
 *   (companies keep declaring dividends, so the forward window is re-read each time).
 * - One stock's past payouts (for its trailing yield) come from Yahoo the first time it's asked for, then are kept.
 * - Staking yields change slowly and cost five small requests, so they're cached in memory for an hour.
 */
import { errorMessage, logger } from "../lib/logger.js";
import { isoDate, mapLimit } from "../lib/util.js";
import {
	type ListedDividend,
	type StakingYield,
	fetchNasdaqDividendDay,
	fetchStakingYields,
	fetchYahooDividends,
} from "../markets/payouts.js";
import type { Database } from "../storage/database.js";

const EVERY_HOURS = 6;
const BEHIND_DAYS = 14;
const AHEAD_DAYS = 45;
const RUN_KEY = "payouts:last-run";
const HISTORY_TTL_MS = 24 * 3_600_000;
/** After a failed run (every day failed) the next one is allowed this much sooner than a normal gap. */
const RETRY_AFTER_MS = 30 * 60_000;
/** A Yahoo ex-date can differ from Nasdaq's by a day or two (time zones, late corrections). */
const SAME_PAYOUT_DAYS = 3;
const STAKING_TTL_MS = 3_600_000;

export interface PayoutSources {
	calendarDay(date: string): Promise<ListedDividend[]>;
	history(symbol: string): Promise<ListedDividend[]>;
	staking(): Promise<StakingYield[]>;
}

const NETWORK: PayoutSources = {
	calendarDay: fetchNasdaqDividendDay,
	history: fetchYahooDividends,
	staking: fetchStakingYields,
};

export interface PayoutSyncResult {
	skipped: boolean;
	days: number;
	stored: number;
	errors: string[];
}

const isWeekday = (date: string) => {
	const wd = new Date(`${date}T00:00:00Z`).getUTCDay();
	return wd !== 0 && wd !== 6;
};

export class PayoutService {
	private readonly historyAt = new Map<string, number>();
	private staking: { at: number; rows: StakingYield[] } | null = null;
	private running = false;

	constructor(
		private readonly db: Database,
		private readonly sources: PayoutSources = NETWORK,
	) {}

	/** Refresh the US dividend calendar (a no-op if it ran in the last few hours or is running, unless forced). */
	async sync(now = new Date(), options: { force?: boolean } = {}): Promise<PayoutSyncResult> {
		const result: PayoutSyncResult = { skipped: false, days: 0, stored: 0, errors: [] };
		if (this.running) return { ...result, skipped: true };
		// Taken before the first await, so two calls can never both start.
		this.running = true;
		try {
			const lastRun = Number((await this.db.jobs.get(RUN_KEY)) ?? 0);
			if (!options.force && now.getTime() - lastRun < EVERY_HOURS * 3_600_000) return { ...result, skipped: true };
			const symbols = new Set((await this.db.market.latestQuotes("US")).map((q) => q.symbol));
			if (!symbols.size) return { ...result, skipped: true };
			const day = (offset: number) => isoDate(new Date(now.getTime() + offset * 86_400_000));
			const dates: string[] = [];
			for (let i = -BEHIND_DAYS; i <= AHEAD_DAYS; i++) if (isWeekday(day(i))) dates.push(day(i));
			result.days = dates.length;
			const found: ListedDividend[] = [];
			await mapLimit(dates, 4, async (date) => {
				try {
					found.push(...(await this.sources.calendarDay(date)).filter((d) => symbols.has(d.symbol)));
				} catch (err) {
					result.errors.push(`${date}: ${errorMessage(err)}`);
				}
			});
			await this.db.listedDividends.upsert("US", found);
			result.stored = found.length;
			// A run where every day failed (Nasdaq down or blocking us) is retried soon, not after the usual gap.
			const failedAll = result.errors.length === dates.length;
			await this.db.jobs.set(
				RUN_KEY,
				String(failedAll ? now.getTime() - (EVERY_HOURS * 3_600_000 - RETRY_AFTER_MS) : now.getTime()),
			);
			if (result.errors.length)
				logger.warn("US dividend calendar sync incomplete", { errors: result.errors.slice(0, 5) });
			return result;
		} finally {
			this.running = false;
		}
	}

	/**
	 * Make sure a tracked US stock's past payouts are stored (read from Yahoo at most once a day; a failed read is
	 * retried in 10 minutes). Other symbols are ignored, so a request can't make us fetch or store arbitrary tickers.
	 * Yahoo rows that match a stored payout (Nasdaq's or an earlier read) within a few days are dropped, so one
	 * dividend never appears twice and Yahoo's split-adjusted amount never overwrites Nasdaq's.
	 */
	async ensureHistory(symbol: string, now = Date.now()): Promise<void> {
		const at = this.historyAt.get(symbol);
		if (at !== undefined && now - at < HISTORY_TTL_MS) return;
		if (!(await this.db.market.latestQuote("US", symbol))) return;
		this.historyAt.set(symbol, now);
		try {
			const stored = await this.db.listedDividends.forSymbol("US", symbol, 200);
			const near = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) <= SAME_PAYOUT_DAYS * 86_400_000;
			const fresh = (await this.sources.history(symbol)).filter((d) => !stored.some((s) => near(s.exDate, d.exDate)));
			await this.db.listedDividends.upsert("US", fresh);
		} catch (err) {
			this.historyAt.set(symbol, now - (HISTORY_TTL_MS - 10 * 60_000));
			logger.warn(`dividend history for ${symbol} unavailable`, { error: errorMessage(err) });
		}
	}

	async stakingYields(now = Date.now()): Promise<StakingYield[]> {
		if (this.staking && now - this.staking.at < STAKING_TTL_MS) return this.staking.rows;
		try {
			const rows = await this.sources.staking();
			if (rows.length) this.staking = { at: now, rows };
			return rows.length ? rows : (this.staking?.rows ?? []);
		} catch (err) {
			logger.warn("staking yields unavailable", { error: errorMessage(err) });
			return this.staking?.rows ?? [];
		}
	}
}
