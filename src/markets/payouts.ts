/**
 * Income data beyond NGX notices:
 * - US dividends from Nasdaq's public dividend calendar (the whole market, one request per ex-dividend date) and,
 *   for one stock's past payouts, Yahoo's chart API;
 * - crypto staking yields from DefiLlama, for a short list of the large liquid-staking tokens (crypto has no
 *   dividends; staking is the closest thing to income on a coin).
 */
import { getJson } from "../lib/http.js";
import { isoDate, round, toNumber } from "../lib/util.js";
import { normalizeUsSymbol } from "./nasdaq.js";

/** One dividend with an ex-dividend date: you must own the stock before that day to receive it. */
export interface ListedDividend {
	symbol: string;
	exDate: string;
	/** Per share. */
	amount: number;
	currency: string;
	kind: string;
	recordDate: string | null;
	paymentDate: string | null;
	declaredDate: string | null;
	/** What the company pays over a year at this rate (per share), when known. */
	annualAmount: number | null;
}

interface CalendarResponse {
	data?: {
		calendar?: {
			rows?: {
				symbol?: string;
				dividend_Ex_Date?: string;
				payment_Date?: string;
				record_Date?: string;
				dividend_Rate?: number | string;
				indicated_Annual_Dividend?: number | string;
				announcement_Date?: string;
			}[];
		} | null;
	} | null;
}

/** Nasdaq writes dates as "12/03/2026". */
export function usDate(value: unknown): string | null {
	const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(value ?? "").trim());
	return m ? `${m[3]}-${(m[1] as string).padStart(2, "0")}-${(m[2] as string).padStart(2, "0")}` : null;
}

/** Dividends going ex on `date` (YYYY-MM-DD), for every US-listed security Nasdaq knows. */
export async function fetchNasdaqDividendDay(date: string): Promise<ListedDividend[]> {
	const data = await getJson<CalendarResponse>(`https://api.nasdaq.com/api/calendar/dividends?date=${date}`, {
		// The API rejects requests without a browser-like UA and Accept header.
		headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
		timeoutMs: 30_000,
		retries: 2,
	});
	const out: ListedDividend[] = [];
	for (const row of data.data?.calendar?.rows ?? []) {
		const amount = toNumber(row.dividend_Rate);
		const exDate = usDate(row.dividend_Ex_Date);
		if (!row.symbol || !exDate || amount === null || amount <= 0) continue;
		out.push({
			symbol: normalizeUsSymbol(row.symbol),
			exDate,
			amount,
			currency: "USD",
			kind: "Cash",
			recordDate: usDate(row.record_Date),
			paymentDate: usDate(row.payment_Date),
			declaredDate: usDate(row.announcement_Date),
			annualAmount: toNumber(row.indicated_Annual_Dividend) || null,
		});
	}
	return out;
}

interface DividendChart {
	chart?: {
		result?: { events?: { dividends?: Record<string, { amount?: number; date?: number }> } }[] | null;
	};
}

/** A stock's dividends by ex-dividend date over `range`, oldest first (Yahoo has no payment dates). */
export async function fetchYahooDividends(symbol: string, range = "2y"): Promise<ListedDividend[]> {
	const data = await getJson<DividendChart>(
		`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1mo&range=${range}&events=div`,
		{ retries: 2 },
	);
	const events = Object.values(data.chart?.result?.[0]?.events?.dividends ?? {});
	return events
		.filter((e) => e.date && e.amount && e.amount > 0)
		.map((e) => ({
			symbol,
			exDate: isoDate(new Date((e.date as number) * 1000)),
			amount: e.amount as number,
			currency: "USD",
			kind: "Cash",
			recordDate: null,
			paymentDate: null,
			declaredDate: null,
			annualAmount: null,
		}))
		.sort((a, b) => a.exDate.localeCompare(b.exDate));
}

/** What staking a coin pays, taken from the largest liquid-staking token of its network. */
export interface StakingYield {
	/** Ticker of the staked coin, as in the app's crypto list. */
	symbol: string;
	network: string;
	/** The liquid-staking token and protocol the rate is read from. */
	token: string;
	protocol: string;
	/** Annual percentage yield, paid in the coin. */
	apy: number;
	/** Dollar value locked in that token, a rough guide to how established it is. */
	tvlUsd: number | null;
}

/** DefiLlama pool ids of large liquid-staking tokens (verified Dec 2026). A pool that disappears is just skipped. */
export const STAKING_POOLS = [
	{
		symbol: "ETH",
		network: "Ethereum",
		token: "stETH",
		protocol: "Lido",
		pool: "747c1d2a-c668-4682-b9f9-296708a3dd90",
	},
	{
		symbol: "ETH",
		network: "Ethereum",
		token: "rETH",
		protocol: "Rocket Pool",
		pool: "d4b3c522-6127-4b89-bedf-83641cdcd2eb",
	},
	{
		symbol: "SOL",
		network: "Solana",
		token: "JitoSOL",
		protocol: "Jito",
		pool: "0e7d0722-9054-4907-8593-567b353c0900",
	},
	{
		symbol: "AVAX",
		network: "Avalanche",
		token: "sAVAX",
		protocol: "BENQI",
		pool: "3790c3e5-8644-4f6b-8feb-12434d8b99f9",
	},
	{
		symbol: "BNB",
		network: "BNB Chain",
		token: "slisBNB",
		protocol: "Lista",
		pool: "50bb5f69-85ea-4f70-81da-3661a1633fc4",
	},
] as const;

interface PoolChart {
	data?: { timestamp?: string; apy?: number | null; tvlUsd?: number | null }[];
}

/** The latest rate of each pool in `STAKING_POOLS` (those that fail to load are left out). */
export async function fetchStakingYields(): Promise<StakingYield[]> {
	const results = await Promise.allSettled(
		STAKING_POOLS.map(async (p): Promise<StakingYield> => {
			const chart = await getJson<PoolChart>(`https://yields.llama.fi/chart/${p.pool}`, {
				timeoutMs: 20_000,
				retries: 1,
			});
			const last = [...(chart.data ?? [])].reverse().find((point) => typeof point.apy === "number");
			if (!last || last.apy == null) throw new Error(`no rate for ${p.token}`);
			return {
				symbol: p.symbol,
				network: p.network,
				token: p.token,
				protocol: p.protocol,
				apy: round(last.apy, 2),
				tvlUsd: last.tvlUsd ?? null,
			};
		}),
	);
	return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
}
