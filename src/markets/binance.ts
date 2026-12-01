/**
 * Perpetual-futures funding rates from Binance's public futures API (no key needed). Funding is what traders on one
 * side of a perpetual contract pay the other every 8 hours: negative means shorts pay longs, i.e. bets on a fall are
 * crowded. Used by the crypto signal rule (`analysis/rules.ts`).
 *
 * Binance's futures API refuses requests from some countries (notably the US); there the crypto rule simply has no
 * funding data and stays silent.
 */
import { HttpError, getJson } from "../lib/http.js";
import { isoDate } from "../lib/util.js";

const API = "https://fapi.binance.com/fapi/v1/fundingRate";
const PAGE = 1000;

/** Binance's USDT perpetual for a coin ticker ("BTC" → "BTCUSDT"). */
export const perpetualSymbol = (coin: string) => `${coin.trim().toUpperCase()}USDT`;

/**
 * Funding for a coin since `since` (ISO date), summed per UTC day, in % per day. Days with only some of their
 * payments published yet (today) are left out. Null when Binance lists no perpetual for the coin.
 */
export async function fetchDailyFunding(
	coin: string,
	since: string,
	now = new Date(),
): Promise<Map<string, number> | null> {
	const daily = new Map<string, { sum: number; count: number }>();
	let start = Date.parse(`${since}T00:00:00Z`);
	for (;;) {
		let rows: { fundingTime: number; fundingRate: string }[];
		try {
			rows = await getJson(`${API}?symbol=${perpetualSymbol(coin)}&limit=${PAGE}&startTime=${start}`, {
				retries: 2,
				timeoutMs: 20_000,
			});
		} catch (err) {
			// An unknown symbol is a 400 ("Invalid symbol").
			if (err instanceof HttpError && err.status === 400) return null;
			throw err;
		}
		for (const r of rows) {
			const d = isoDate(new Date(r.fundingTime));
			const e = daily.get(d) ?? { sum: 0, count: 0 };
			e.sum += Number(r.fundingRate) * 100;
			e.count++;
			daily.set(d, e);
		}
		if (rows.length < PAGE) break;
		start = (rows.at(-1) as { fundingTime: number }).fundingTime + 1;
	}
	daily.delete(isoDate(now));
	return new Map([...daily].map(([d, e]) => [d, e.sum]));
}
