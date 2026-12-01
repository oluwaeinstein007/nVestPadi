import { hindsightWindowsFor } from "../analysis/hindsight.js";
import { type MacroSeries, type RealityWindow, nairaReality } from "../analysis/naira.js";
/**
 * Keeps the naira's exchange rate, Nigerian inflation and T-bill rates up to date (see markets/ngMacro.ts), stored as
 * market events under NGX. Refreshed with NGX syncs, at most every few hours; each source fails on its own.
 */
import { errorMessage, logger } from "../lib/logger.js";
import { round } from "../lib/util.js";
import {
	FX_SYMBOL,
	type InflationPoint,
	type RatePoint,
	TBILL_TENORS,
	type TbillAuction,
	type TbillTenor,
	fetchInflation,
	fetchTbills,
	fetchUsdNgn,
	tbillReturnPct,
	tbillYieldPct,
} from "../markets/ngMacro.js";
import { CURRENCY, type Exchange } from "../markets/types.js";
import type { Database } from "../storage/database.js";

const EVERY_HOURS = 6;
const RETRY_AFTER_MS = 30 * 60_000;
const RUN_KEY = "macro:last-run";
/** Enough for 1Y windows over the two years of price history the app keeps. */
const KEEP_FROM_YEARS = 3;
const CPI = "CPI";
const tbillSymbol = (tenor: number) => `NTB${tenor}`;

export interface MacroSources {
	fx(range: "1mo" | "2y"): Promise<RatePoint[]>;
	inflation(): Promise<InflationPoint[]>;
	tbills(): Promise<TbillAuction[]>;
}

const NETWORK: MacroSources = { fx: fetchUsdNgn, inflation: fetchInflation, tbills: fetchTbills };

export interface MacroSyncResult {
	skipped: boolean;
	fx: number | null;
	inflation: number | null;
	tbills: number | null;
	errors: string[];
}

/** The latest figures, for the dashboard card, the CLI and the bots. */
export interface MacroSnapshot {
	fx: {
		rate: number;
		date: string;
		yearAgo: { rate: number; date: string } | null;
		nairaVsUsdPct: number | null;
	} | null;
	inflation: { pct: number; month: string; yearAgo: number | null } | null;
	tbills: { tenor: TbillTenor; date: string; rate: number; yieldPct: number; returnPct: number }[];
	/** What a naira holding had to make over the last year just to keep up: the year's inflation and the 364-day bill. */
	hurdle: { inflationPct: number | null; tbillPct: number | null };
}

export class MacroService {
	private running = false;

	constructor(
		private readonly db: Database,
		private readonly sources: MacroSources = NETWORK,
	) {}

	async sync(now = new Date(), options: { force?: boolean } = {}): Promise<MacroSyncResult> {
		const result: MacroSyncResult = { skipped: false, fx: null, inflation: null, tbills: null, errors: [] };
		if (this.running) return { ...result, skipped: true };
		// Taken before the first await, and held until the run is recorded, so two calls can never both start.
		this.running = true;
		try {
			const lastRun = Number((await this.db.jobs.get(RUN_KEY)) ?? 0);
			if (!options.force && now.getTime() - lastRun < EVERY_HOURS * 3_600_000) return { ...result, skipped: true };
			const keepFrom = `${now.getUTCFullYear() - KEEP_FROM_YEARS}-01-01`;
			// A source answering with nothing (a changed format, an empty chart) has failed, like one that errors.
			const rows = <T>(list: T[]) => {
				if (!list.length) throw new Error("no rows returned");
				return list;
			};
			const latestFx = (await this.db.events.latestDates("NGX", "fx")).get(FX_SYMBOL);
			try {
				// The last month covers a short gap between runs; after a long one (or the first time), two years.
				const recent = latestFx !== undefined && Date.parse(`${latestFx}T00:00:00Z`) > now.getTime() - 14 * 86_400_000;
				const fx = rows(await this.sources.fx(recent ? "1mo" : "2y"));
				await this.db.events.upsert(
					fx.map((p) => ({ exchange: "NGX", symbol: FX_SYMBOL, kind: "fx", date: p.date, value: p.value })),
				);
				result.fx = fx.length;
			} catch (err) {
				result.errors.push(`USD/NGN: ${errorMessage(err)}`);
			}
			try {
				const cpi = rows(await this.sources.inflation()).filter((p) => p.date >= keepFrom);
				await this.db.events.upsert(
					cpi.map((p) => ({ exchange: "NGX", symbol: CPI, kind: "inflation", date: p.date, value: p.value })),
				);
				result.inflation = cpi.length;
			} catch (err) {
				result.errors.push(`inflation: ${errorMessage(err)}`);
			}
			try {
				const bills = rows(await this.sources.tbills()).filter((a) => a.date >= keepFrom);
				await this.db.events.upsert(
					bills.map((a) => ({
						exchange: "NGX",
						symbol: tbillSymbol(a.tenor),
						kind: "tbill",
						date: a.date,
						value: a.rate,
					})),
				);
				result.tbills = bills.length;
			} catch (err) {
				result.errors.push(`T-bills: ${errorMessage(err)}`);
			}
			const failedAll = result.fx === null && result.inflation === null && result.tbills === null;
			await this.db.jobs.set(
				RUN_KEY,
				String(failedAll ? now.getTime() - (EVERY_HOURS * 3_600_000 - RETRY_AFTER_MS) : now.getTime()),
			);
			if (result.errors.length) logger.warn("naira data sync incomplete", { errors: result.errors });
			return result;
		} finally {
			this.running = false;
		}
	}

	/** Every stored series, oldest first. */
	async series(): Promise<MacroSeries> {
		const [fx, inflation, ...bills] = await Promise.all([
			this.db.events.series("NGX", FX_SYMBOL, "fx"),
			this.db.events.series("NGX", CPI, "inflation"),
			...TBILL_TENORS.map((t) => this.db.events.series("NGX", tbillSymbol(t), "tbill")),
		]);
		return {
			fx: fx.map((e) => ({ date: e.date, value: e.value })),
			inflation: inflation.map((e) => ({ date: e.date, value: e.value })),
			tbills: bills
				.flatMap((rows, i) => rows.map((e) => ({ date: e.date, tenor: TBILL_TENORS[i] as TbillTenor, rate: e.value })))
				.sort((a, b) => a.date.localeCompare(b.date) || a.tenor - b.tenor),
		};
	}

	async snapshot(): Promise<MacroSnapshot> {
		return snapshotOf(await this.series());
	}

	/** One security's 3M/6M/1Y returns in naira, in dollars, after inflation and against a T-bill. */
	async reality(exchange: Exchange, symbol: string, macro?: MacroSeries): Promise<RealityWindow[]> {
		const [bars, quote] = await Promise.all([
			this.db.market.history(exchange, symbol, 730),
			this.db.market.latestQuote(exchange, symbol),
		]);
		return nairaReality(
			bars,
			quote?.currency ?? CURRENCY[exchange],
			macro ?? (await this.series()),
			hindsightWindowsFor(exchange),
		);
	}
}

export function snapshotOf(s: MacroSeries): MacroSnapshot {
	const fxNow = s.fx.at(-1);
	let fx: MacroSnapshot["fx"] = null;
	if (fxNow) {
		const target = new Date(Date.parse(`${fxNow.date}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10);
		const then = [...s.fx].reverse().find((p) => p.date <= target);
		fx = {
			rate: fxNow.value,
			date: fxNow.date,
			yearAgo: then ? { rate: then.value, date: then.date } : null,
			nairaVsUsdPct: then ? round((then.value / fxNow.value - 1) * 100, 2) : null,
		};
	}
	const cpi = s.inflation.at(-1);
	const cpiYearAgo = cpi
		? s.inflation.find((p) => p.date === `${Number(cpi.date.slice(0, 4)) - 1}${cpi.date.slice(4)}`)
		: undefined;
	const tbills = TBILL_TENORS.flatMap((tenor) => {
		const a = s.tbills.filter((x) => x.tenor === tenor).at(-1);
		return a
			? [
					{
						tenor,
						date: a.date,
						rate: a.rate,
						yieldPct: tbillYieldPct(a.rate, tenor),
						returnPct: tbillReturnPct(a.rate, tenor),
					},
				]
			: [];
	});
	return {
		fx,
		inflation: cpi ? { pct: cpi.value, month: cpi.date.slice(0, 7), yearAgo: cpiYearAgo?.value ?? null } : null,
		tbills,
		hurdle: {
			inflationPct: cpi?.value ?? null,
			tbillPct: tbills.find((t) => t.tenor === 364)?.returnPct ?? null,
		},
	};
}
