/**
 * Keeps US insider purchases up to date for the stocks the app tracks (the US insider signal rule reads them).
 *
 * Runs at most every `EVERY_HOURS`, from the last successful run with a week's overlap (late filings, and a source
 * that was down last time). Both sources are used and merged:
 * - OpenInsider: one request per quarter covers the whole market, so it also backfills two years on the first run;
 * - SEC EDGAR (when `SEC_USER_AGENT` is set): the official filings, company by company. Each Form 4 is a separate
 *   request, so EDGAR only looks back `SEC_FIRST_DAYS` on the first run and leaves the deeper history to OpenInsider.
 * A purchase both report is stored once: rows are keyed by insider, trade date and role.
 *
 * Discovery: the rule was tested on the whole US market, but the app only syncs the stocks it's told to, and the
 * largest companies' executives rarely buy their own stock. So any US stock whose CEO or CFO bought $250k+ in the past
 * `DISCOVERY_DAYS` (at $5 a share or more) is added to the US sync for `KEEP_DAYS` after that purchase, with two years
 * of price history fetched straight away so the rule can judge it.
 */
import { INSIDER_MIN_PRICE, INSIDER_MIN_VALUE, isTopOfficer } from "../analysis/rules.js";
import { insiderDetail } from "../analysis/signalContext.js";
import { errorMessage, logger } from "../lib/logger.js";
import { isoDate } from "../lib/util.js";
import {
	type InsiderPurchase,
	type SecFiling,
	fetchForm4,
	fetchForm4Filings,
	fetchOpenInsiderPurchases,
	fetchSecTickers,
	parseForm4,
} from "../markets/insiders.js";
import type { Database } from "../storage/database.js";

const EVERY_HOURS = 6;
/** A run where every source failed is retried this soon instead. */
const RETRY_AFTER_MS = 30 * 60_000;
const BACKFILL_DAYS = 730 + 30;
const SEC_FIRST_DAYS = 60;
const OVERLAP_DAYS = 7;
/** The SEC allows 10 requests a second. */
const SEC_GAP_MS = 120;
/** Purchases below this aren't stored (the rule needs $250k+; smaller ones are kept for context). */
const MIN_VALUE = 100_000;
const STATE_KEY = "insiders:synced-through";
const RUN_KEY = "insiders:last-run";
const DISCOVERED_KEY = "insiders:discovered";
/** A qualifying purchase this recent brings its stock into the US sync… */
const DISCOVERY_DAYS = 30;
/** …which keeps it for this long after its latest one (a signal lasts 20 sessions). */
const KEEP_DAYS = 60;
/** Most stocks kept by discovery at once (newest purchases first). */
const MAX_DISCOVERED = 150;
/** Quotes older than this belong to stocks no longer synced. */
const ACTIVE_DAYS = 14;

export interface InsiderSources {
	openInsider(from: string, to: string, minValue: number): Promise<InsiderPurchase[]>;
	secTickers(userAgent: string): Promise<Map<string, number>>;
	secFilings(cik: number, since: string, userAgent: string): Promise<SecFiling[]>;
	secForm4(cik: number, filing: SecFiling, userAgent: string): Promise<string>;
}

const NETWORK: InsiderSources = {
	openInsider: fetchOpenInsiderPurchases,
	secTickers: fetchSecTickers,
	secFilings: fetchForm4Filings,
	secForm4: fetchForm4,
};

export interface InsiderSyncResult {
	skipped: boolean;
	stored: number;
	/** Purchases each source returned for tracked stocks (null = not used). */
	openInsider: number | null;
	sec: number | null;
	/** Stocks added to the US sync this run because their CEO or CFO bought. */
	discovered: string[];
	errors: string[];
}

/** Stocks brought in by recent CEO/CFO purchases, with the filing date of the latest one. */
async function readDiscovered(db: Database): Promise<Map<string, string>> {
	try {
		return new Map(Object.entries(JSON.parse((await db.jobs.get(DISCOVERED_KEY)) ?? "{}") as Record<string, string>));
	} catch {
		return new Map();
	}
}

/** Discovered stocks still within their keep window: the US sync adds these to its configured symbols. */
export async function discoveredSymbols(db: Database, now = new Date()): Promise<string[]> {
	const cutoff = day(now, -KEEP_DAYS);
	return [...(await readDiscovered(db))].filter(([, filed]) => filed >= cutoff).map(([symbol]) => symbol);
}

/** A purchase that brings its stock into the sync (the insider rule's own thresholds). */
const qualifies = (p: InsiderPurchase, since: string) =>
	p.filed >= since &&
	isTopOfficer(p.title) &&
	p.value >= INSIDER_MIN_VALUE &&
	(p.price === null || p.price >= INSIDER_MIN_PRICE) &&
	/^[A-Z][A-Z.]{0,5}$/.test(p.symbol);

const day = (d: Date, offset = 0) => isoDate(new Date(d.getTime() + offset * 86_400_000));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class InsiderService {
	private secTickers: Map<string, number> | null = null;
	private running = false;

	constructor(
		private readonly db: Database,
		private readonly secUserAgent: string | null,
		private readonly sources: InsiderSources = NETWORK,
		private readonly gapMs = SEC_GAP_MS,
		/** Fetches and stores a newly discovered stock's price history (MarketService.loadHistory). */
		private readonly loadHistory: (symbol: string) => Promise<unknown> = async () => undefined,
	) {}

	async sync(now = new Date(), options: { force?: boolean } = {}): Promise<InsiderSyncResult> {
		const result: InsiderSyncResult = {
			skipped: false,
			stored: 0,
			openInsider: null,
			sec: null,
			discovered: [],
			errors: [],
		};
		if (this.running) return { ...result, skipped: true };
		// Taken before the first await, and held until the run is recorded, so two calls can never both start.
		this.running = true;
		try {
			const lastRun = Number((await this.db.jobs.get(RUN_KEY)) ?? 0);
			if (!options.force && now.getTime() - lastRun < EVERY_HOURS * 3_600_000) return { ...result, skipped: true };
			// Stocks being synced: recent quotes (configured, watched or discovered), plus discoveries still in their window.
			const quotes = await this.db.market.latestQuotes("US");
			const newest = quotes.reduce((max, q) => (q.date > max ? q.date : max), "");
			const active = newest ? day(new Date(`${newest}T00:00:00Z`), -ACTIVE_DAYS) : "";
			const symbols = new Set(quotes.filter((q) => q.date >= active).map((q) => q.symbol));
			for (const s of await discoveredSymbols(this.db, now)) symbols.add(s);
			if (!symbols.size) return { ...result, skipped: true };
			await this.fetchAndStore(result, symbols, now);
			// Recorded after the work, so a run cut short is retried; one where every source failed is retried soon.
			const failedAll = result.openInsider === null && result.sec === null;
			await this.db.jobs.set(
				RUN_KEY,
				String(failedAll ? now.getTime() - (EVERY_HOURS * 3_600_000 - RETRY_AFTER_MS) : now.getTime()),
			);
			if (result.errors.length) logger.warn("insider purchases sync incomplete", { errors: result.errors });
			return result;
		} finally {
			this.running = false;
		}
	}

	private async fetchAndStore(result: InsiderSyncResult, symbols: Set<string>, now: Date): Promise<void> {
		const through = await this.db.jobs.get(STATE_KEY);
		const since = through ? day(new Date(`${through}T00:00:00Z`), -OVERLAP_DAYS) : day(now, -BACKFILL_DAYS);
		const today = day(now);
		const found: InsiderPurchase[] = [];

		// A quarter at a time (the site's page limit); its big pages sometimes drop, so one failure loses only that quarter.
		let openInsiderComplete = true;
		const market: InsiderPurchase[] = [];
		for (let from = since; from <= today; from = day(new Date(`${from}T00:00:00Z`), 91)) {
			const to = [day(new Date(`${from}T00:00:00Z`), 90), today].sort()[0] as string;
			try {
				market.push(...(await this.sources.openInsider(from, to, MIN_VALUE)));
			} catch (err) {
				openInsiderComplete = false;
				result.errors.push(`OpenInsider ${from}–${to}: ${errorMessage(err)}`);
			}
		}
		result.discovered = await this.discover(market, symbols, now);
		for (const s of result.discovered) symbols.add(s);
		const mine = market.filter((p) => symbols.has(p.symbol));
		if (openInsiderComplete || mine.length) result.openInsider = mine.length;
		found.push(...mine);

		if (this.secUserAgent) {
			try {
				const secSince = through ? since : day(now, -SEC_FIRST_DAYS);
				const mine = await this.fromSec([...symbols], secSince, this.secUserAgent);
				result.sec = mine.length;
				found.push(...mine);
			} catch (err) {
				result.errors.push(`SEC EDGAR: ${errorMessage(err)}`);
			}
		}

		const rows = found
			.filter((p) => p.value >= MIN_VALUE && p.filed)
			.map((p) => ({
				exchange: "US" as const,
				symbol: p.symbol,
				kind: "insider_buy" as const,
				date: p.filed,
				detail: insiderDetail({ insider: p.insider, traded: p.traded, title: role(p.title) }),
				value: p.value,
			}));
		await this.db.events.upsert(rows);
		// Distinct purchases saved (both sources often report the same one).
		result.stored = new Set(rows.map((r) => `${r.symbol}|${r.date}|${r.detail}`)).size;
		// Move the window on once the stretch is covered: by OpenInsider in full, or (after the first run's backfill) by
		// EDGAR. Otherwise the same stretch is fetched again next time; rows already stored are just overwritten.
		const covered = openInsiderComplete || (through !== null && result.sec !== null);
		if (covered) await this.db.jobs.set(STATE_KEY, today);
	}

	/**
	 * Add stocks whose CEO or CFO just bought to the discovery list (dropping ones past their window), fetch history
	 * for the new ones, and return them. A stock whose history can't be fetched isn't kept.
	 */
	private async discover(market: InsiderPurchase[], tracked: Set<string>, now: Date): Promise<string[]> {
		const list = await readDiscovered(this.db);
		const keepFrom = day(now, -KEEP_DAYS);
		for (const [symbol, filed] of list) if (filed < keepFrom) list.delete(symbol);
		const added: string[] = [];
		const recent = market.filter((p) => qualifies(p, day(now, -DISCOVERY_DAYS)));
		recent.sort((a, b) => b.filed.localeCompare(a.filed));
		for (const p of recent) {
			const known = list.get(p.symbol);
			if (known !== undefined) {
				if (p.filed > known) list.set(p.symbol, p.filed);
				continue;
			}
			if (list.size >= MAX_DISCOVERED) continue;
			if (!tracked.has(p.symbol)) {
				try {
					await this.loadHistory(p.symbol);
				} catch (err) {
					logger.debug("discovered stock's history unavailable", { symbol: p.symbol, error: errorMessage(err) });
					continue;
				}
				added.push(p.symbol);
			}
			list.set(p.symbol, p.filed);
		}
		await this.db.jobs.set(DISCOVERED_KEY, JSON.stringify(Object.fromEntries(list)));
		if (added.length) logger.info("insider buying: stocks added to the US sync", { symbols: added.join(",") });
		return added;
	}

	private async fromSec(symbols: string[], since: string, userAgent: string): Promise<InsiderPurchase[]> {
		this.secTickers ??= await this.sources.secTickers(userAgent);
		const out: InsiderPurchase[] = [];
		for (const symbol of symbols) {
			const cik = this.secTickers.get(symbol.replace("-", "."));
			if (!cik) continue;
			await wait(this.gapMs);
			for (const filing of await this.sources.secFilings(cik, since, userAgent)) {
				await wait(this.gapMs);
				const purchase = parseForm4(await this.sources.secForm4(cik, filing, userAgent), filing.filed);
				// A filing lists the issuer's own ticker; keep the app's spelling of it.
				if (purchase) out.push({ ...purchase, symbol });
			}
		}
		return out;
	}
}

/** Sources word titles differently ("CEO" vs "Chief Executive Officer"); only the role matters to the rule. */
export function role(title: string): string {
	return isTopOfficer(title) ? "CEO/CFO" : "Officer/Director";
}
