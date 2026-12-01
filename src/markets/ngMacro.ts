/**
 * The numbers a Nigerian investor has to beat, from free official sources:
 * - the naira's dollar exchange rate (Yahoo Finance "NGN=X": naira per US dollar, daily)
 * - headline inflation, year on year, per month (Central Bank of Nigeria, from NBS's CPI)
 * - Nigerian Treasury bill auction rates for 91, 182 and 364 days (CBN primary market)
 *
 * T-bills are discount instruments: the auction "rate" is a discount rate, and the bill actually returns more
 * (`tbillReturnPct`). CBN's own "true yield" column is the same sum and is often left blank, so it's recomputed here.
 */
import { getJson } from "../lib/http.js";
import { isoDate, round } from "../lib/util.js";

const CBN = "https://www.cbn.gov.ng/api";
export const FX_SYMBOL = "USDNGN";
export const TBILL_TENORS = [91, 182, 364] as const;
export type TbillTenor = (typeof TBILL_TENORS)[number];

export interface RatePoint {
	date: string;
	value: number;
}

/** Monthly headline inflation: `date` is the month's first day, `value` the % change on a year earlier. */
export interface InflationPoint extends RatePoint {}

export interface TbillAuction {
	date: string;
	tenor: TbillTenor;
	/** Stop (discount) rate in % a year. */
	rate: number;
}

const MONTHS = [
	"january",
	"february",
	"march",
	"april",
	"may",
	"june",
	"july",
	"august",
	"september",
	"october",
	"november",
	"december",
];

/** "November-25-2026" → "2026-11-25"; null if it isn't a date in that form. */
export function cbnDate(text: string): string | null {
	const m = /^([A-Za-z]+)-(\d{1,2})-(\d{4})$/.exec(text.trim());
	if (!m) return null;
	const month = MONTHS.indexOf((m[1] as string).toLowerCase());
	if (month < 0) return null;
	return `${m[3]}-${String(month + 1).padStart(2, "0")}-${(m[2] as string).padStart(2, "0")}`;
}

/** CBN's inflation table: one row per month, newest first. */
export function parseInflation(rows: unknown): InflationPoint[] {
	if (!Array.isArray(rows)) return [];
	const out: InflationPoint[] = [];
	for (const r of rows as Record<string, unknown>[]) {
		const year = Number(r.tyear);
		const month = Number(r.tmonth);
		const value = Number.parseFloat(String(r.allItemsYearOn ?? ""));
		if (!Number.isInteger(year) || !(month >= 1 && month <= 12) || !Number.isFinite(value)) continue;
		out.push({ date: `${year}-${String(month).padStart(2, "0")}-01`, value });
	}
	return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * CBN's primary-market T-bill results. Tenors are written many ways ("91", "91DAY", "182 Day"); one rate is kept per
 * auction and tenor, preferring the "Issue" (stop) rate over marginal or slope rows.
 */
export function parseTbills(rows: unknown): TbillAuction[] {
	if (!Array.isArray(rows)) return [];
	const best = new Map<string, TbillAuction & { issue: boolean }>();
	for (const r of rows as Record<string, unknown>[]) {
		if (r.auction !== undefined && !/primary/i.test(String(r.auction))) continue;
		const date = cbnDate(String(r.auctionDate ?? ""));
		const tenor = Number(/^\s*(\d+)/.exec(String(r.tenor ?? ""))?.[1]);
		const rate = Number.parseFloat(String(r.rate ?? ""));
		if (!date || !TBILL_TENORS.includes(tenor as TbillTenor) || !(rate > 0 && rate < 100)) continue;
		const issue = /issue/i.test(String(r.rateDescription ?? ""));
		const key = `${date}|${tenor}`;
		const seen = best.get(key);
		if (!seen || (issue && !seen.issue)) best.set(key, { date, tenor: tenor as TbillTenor, rate, issue });
	}
	return [...best.values()]
		.map(({ issue: _, ...a }) => a)
		.sort((a, b) => a.date.localeCompare(b.date) || a.tenor - b.tenor);
}

/** What a T-bill bought at `discountPct` returns if held `days` (its tenor), in %. */
export function tbillReturnPct(discountPct: number, days: number): number {
	const discount = (discountPct / 100) * (days / 365);
	return round((discount / (1 - discount)) * 100, 2);
}

/** A bill's return over its tenor expressed a year (simple), in %: the "true yield". */
export function tbillYieldPct(discountPct: number, days: number): number {
	return round((tbillReturnPct(discountPct, days) * 365) / days, 2);
}

export async function fetchInflation(): Promise<InflationPoint[]> {
	return parseInflation(await getJson(`${CBN}/GetAllInflationRates`, { retries: 2 }));
}

export async function fetchTbills(): Promise<TbillAuction[]> {
	return parseTbills(await getJson(`${CBN}/GetAllSecuritiesNTB`, { retries: 2 }));
}

/** Daily naira per US dollar from Yahoo ("NGN=X"), oldest first. */
export async function fetchUsdNgn(range: "1mo" | "2y" = "2y"): Promise<RatePoint[]> {
	const data = await getJson<{
		chart?: { result?: { timestamp?: number[]; indicators: { quote: { close: (number | null)[] }[] } }[] | null };
	}>(`https://query1.finance.yahoo.com/v8/finance/chart/NGN%3DX?interval=1d&range=${range}`, { retries: 3 });
	const r = data.chart?.result?.[0];
	const closes = r?.indicators.quote[0]?.close ?? [];
	const byDay = new Map<string, number>();
	for (const [i, t] of (r?.timestamp ?? []).entries()) {
		const v = closes[i];
		// Yahoo's series (2003 on) runs from about ₦120 to ₦1,900 a dollar; far outside that is a bad print.
		if (v != null && v > 10 && v < 100_000) byDay.set(isoDate(new Date(t * 1000)), round(v, 4));
	}
	return [...byDay].map(([date, value]) => ({ date, value }));
}
