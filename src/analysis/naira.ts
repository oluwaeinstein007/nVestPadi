/**
 * Naira reality: what a holding really made for someone who saves and spends in naira.
 *
 * A stock's price change is only half the story in Nigeria. Over a stretch where the naira lost a third of its value
 * and prices rose 20%, a 25% naira gain is a loss in dollars and roughly break-even after inflation, and a Treasury
 * bill would have paid more with no risk. So each window is shown four ways:
 * - in the asset's own currency (the usual figure),
 * - converted at the USD/NGN rate at each end (naira for a US stock or coin, dollars for an NGX stock),
 * - after Nigerian inflation (in naira),
 * - next to a T-bill of the matching tenor bought at the start (91 days for 3M, 182 for 6M, 364 for 1Y).
 *
 * Everything is before trading costs and taxes, like the other returns in the report, and describes the past only.
 */
import { round } from "../lib/util.js";
import {
	type InflationPoint,
	type RatePoint,
	type TbillAuction,
	type TbillTenor,
	tbillReturnPct,
} from "../markets/ngMacro.js";
import type { PriceBar } from "../markets/types.js";

export interface MacroSeries {
	/** Naira per US dollar, oldest first. */
	fx: RatePoint[];
	/** Monthly year-on-year inflation, oldest first. */
	inflation: InflationPoint[];
	/** T-bill auctions, oldest first. */
	tbills: TbillAuction[];
}

export interface RealityWindow {
	label: string;
	from: string;
	to: string;
	/** Return in the asset's own currency, %. */
	localPct: number;
	/** In the other currency: dollars for a naira asset, naira for a dollar one. Null without exchange rates. */
	convertedPct: number | null;
	/** Naira return less Nigerian inflation over the same days (compounded), %. Null without both. */
	realPct: number | null;
	inflationPct: number | null;
	/** Change in the naira's dollar value: negative = the naira weakened. */
	nairaVsUsdPct: number | null;
	/** What a T-bill of the matching tenor, bought at the window's start, returned. */
	tbill: { tenor: TbillTenor; rate: number; date: string; returnPct: number } | null;
	/** Naira return minus the T-bill's, in percentage points. */
	vsTbillPts: number | null;
}

const WINDOW_TENORS: Record<string, TbillTenor> = { "3M": 91, "6M": 182, "1Y": 364 };
const DAY = 86_400_000;

/** The last point on or before `date` (series oldest first), or null. */
export function valueAt<T extends { date: string }>(series: T[], date: string): T | null {
	let lo = 0;
	let hi = series.length - 1;
	let found: T | null = null;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const p = series[mid] as T;
		if (p.date <= date) {
			found = p;
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found;
}

/**
 * Prices' rise between two dates, compounding each day at its month's year-on-year rate. An approximation: CBN
 * publishes year-on-year rates, not the index itself, and a year-on-year rate describes the twelve months before it,
 * so this lags turning points by a few months. A month not published yet
 * uses the latest one. Null when no inflation data covers the start.
 */
export function inflationBetween(series: InflationPoint[], from: string, to: string): number | null {
	if (!series.length || !valueAt(series, from)) return null;
	let logGrowth = 0;
	for (let t = Date.parse(`${from}T00:00:00Z`); t < Date.parse(`${to}T00:00:00Z`); t += DAY) {
		const month = `${new Date(t).toISOString().slice(0, 7)}-01`;
		const yoy = (valueAt(series, month) as InflationPoint).value;
		logGrowth += Math.log(1 + yoy / 100) / 365;
	}
	return round((Math.exp(logGrowth) - 1) * 100, 2);
}

const pct = (end: number, start: number) => (end / start - 1) * 100;

/**
 * One asset's windows, four ways. `bars` are its daily closes (oldest first), `windows` how many bars each window
 * spans (see hindsightWindowsFor). Windows the history doesn't cover are left out.
 */
export function nairaReality(
	bars: PriceBar[],
	currency: string,
	macro: MacroSeries,
	windows: { label: string; sessions: number }[],
): RealityWindow[] {
	const out: RealityWindow[] = [];
	const last = bars.at(-1);
	if (!last) return out;
	const naira = currency === "NGN";
	for (const w of windows) {
		if (bars.length < w.sessions * 0.95) continue;
		const first = bars[Math.max(0, bars.length - 1 - w.sessions)] as PriceBar;
		const localPct = pct(last.close, first.close);
		const fx0 = valueAt(macro.fx, first.date);
		const fx1 = valueAt(macro.fx, last.date);
		// A rate from well before either end (a stalled feed) says nothing about the window.
		const fresh = (p: RatePoint | null, date: string) => p !== null && Date.parse(date) - Date.parse(p.date) < 10 * DAY;
		const fxOk = fx0 && fx1 && fresh(fx0, first.date) && fresh(fx1, last.date);
		const nairaVsUsdPct = fxOk ? pct(fx0.value, fx1.value) : null;
		// Naira asset: dollars = naira × (rate then / rate now). Dollar asset: naira = dollars × (rate now / rate then).
		const convertedPct = fxOk
			? pct((1 + localPct / 100) * (naira ? fx0.value / fx1.value : fx1.value / fx0.value), 1)
			: null;
		const nairaPct = naira ? localPct : convertedPct;
		const inflationPct = inflationBetween(macro.inflation, first.date, last.date);
		const realPct = nairaPct !== null && inflationPct !== null ? pct(1 + nairaPct / 100, 1 + inflationPct / 100) : null;
		const tenor = WINDOW_TENORS[w.label];
		const auction = tenor
			? valueAt(
					macro.tbills.filter((a) => a.tenor === tenor),
					first.date,
				)
			: null;
		// An auction more than a quarter before the window isn't what was on offer at its start.
		const tbill =
			auction && tenor && Date.parse(first.date) - Date.parse(auction.date) < 92 * DAY
				? { tenor, rate: auction.rate, date: auction.date, returnPct: tbillReturnPct(auction.rate, tenor) }
				: null;
		out.push({
			label: w.label,
			from: first.date,
			to: last.date,
			localPct: round(localPct, 2),
			convertedPct: convertedPct === null ? null : round(convertedPct, 2),
			realPct: realPct === null ? null : round(realPct, 2),
			inflationPct,
			nairaVsUsdPct: nairaVsUsdPct === null ? null : round(nairaVsUsdPct, 2),
			tbill,
			vsTbillPts: tbill && nairaPct !== null ? round(nairaPct - tbill.returnPct, 2) : null,
		});
	}
	return out;
}

/** One-line verdict for a window, from a naira saver's point of view. */
export function describeReality(w: RealityWindow, currency: string): string {
	const naira = currency === "NGN";
	const sign = (v: number) => `${v > 0 ? "+" : ""}${v}%`;
	const parts = [`${w.label}: ${sign(w.localPct)} in ${naira ? "naira" : "dollars"}`];
	if (w.convertedPct !== null) parts.push(`${sign(w.convertedPct)} in ${naira ? "dollars" : "naira"}`);
	if (w.realPct !== null) parts.push(`${sign(w.realPct)} after inflation`);
	if (w.tbill && w.vsTbillPts !== null)
		parts.push(
			`${w.vsTbillPts >= 0 ? "beat" : "trailed"} a ${w.tbill.tenor}-day T-bill (${sign(w.tbill.returnPct)}) by ${Math.abs(w.vsTbillPts)} pts`,
		);
	return parts.join(" · ");
}
