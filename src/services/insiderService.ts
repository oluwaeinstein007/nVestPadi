/**
 * Keeps US insider purchases up to date for the stocks the app tracks (the US insider signal rule reads them).
 *
 * Runs at most every `EVERY_HOURS`, from the last successful run with a week's overlap (late filings, and a source
 * that was down last time). Both sources are used and merged:
 * - OpenInsider: one request per quarter covers the whole market, so it also backfills two years on the first run;
 * - SEC EDGAR (when `SEC_USER_AGENT` is set): the official filings, company by company. Each Form 4 is a separate
 *   request, so EDGAR only looks back `SEC_FIRST_DAYS` on the first run and leaves the deeper history to OpenInsider.
 * A purchase both report is stored once: rows are keyed by insider, trade date and role.
 */
import { isTopOfficer } from "../analysis/rules.js";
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
const BACKFILL_DAYS = 730 + 30;
const SEC_FIRST_DAYS = 60;
const OVERLAP_DAYS = 7;
/** The SEC allows 10 requests a second. */
const SEC_GAP_MS = 120;
/** Purchases below this aren't stored (the rule needs $250k+; smaller ones are kept for context). */
const MIN_VALUE = 100_000;
const STATE_KEY = "insiders:synced-through";
const RUN_KEY = "insiders:last-run";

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
	errors: string[];
}

const day = (d: Date, offset = 0) => isoDate(new Date(d.getTime() + offset * 86_400_000));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class InsiderService {
	private secTickers: Map<string, number> | null = null;

	constructor(
		private readonly db: Database,
		private readonly secUserAgent: string | null,
		private readonly sources: InsiderSources = NETWORK,
		private readonly gapMs = SEC_GAP_MS,
	) {}

	async sync(now = new Date(), options: { force?: boolean } = {}): Promise<InsiderSyncResult> {
		const result: InsiderSyncResult = { skipped: false, stored: 0, openInsider: null, sec: null, errors: [] };
		const lastRun = Number((await this.db.jobs.get(RUN_KEY)) ?? 0);
		if (!options.force && now.getTime() - lastRun < EVERY_HOURS * 3_600_000) return { ...result, skipped: true };
		const symbols = new Set((await this.db.market.latestQuotes("US")).map((q) => q.symbol));
		if (!symbols.size) return { ...result, skipped: true };
		await this.db.jobs.set(RUN_KEY, String(now.getTime()));

		const through = await this.db.jobs.get(STATE_KEY);
		const since = through ? day(new Date(`${through}T00:00:00Z`), -OVERLAP_DAYS) : day(now, -BACKFILL_DAYS);
		const today = day(now);
		const found: InsiderPurchase[] = [];

		// A quarter at a time (the site's page limit); its big pages sometimes drop, so one failure loses only that quarter.
		let openInsiderComplete = true;
		for (let from = since; from <= today; from = day(new Date(`${from}T00:00:00Z`), 91)) {
			const to = [day(new Date(`${from}T00:00:00Z`), 90), today].sort()[0] as string;
			try {
				const mine = (await this.sources.openInsider(from, to, MIN_VALUE)).filter((p) => symbols.has(p.symbol));
				result.openInsider = (result.openInsider ?? 0) + mine.length;
				found.push(...mine);
			} catch (err) {
				openInsiderComplete = false;
				result.errors.push(`OpenInsider ${from}–${to}: ${errorMessage(err)}`);
			}
		}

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
		if (result.errors.length) logger.warn("insider purchases sync incomplete", { errors: result.errors });
		return result;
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
