/**
 * Perpetual-futures funding-rate history (every 8h) from Binance for the crypto universe, summed per UTC day.
 *   npx tsx scripts/backtest/fetchFunding.ts
 */
import { existsSync, writeFileSync } from "node:fs";
import { UNIVERSE } from "./universe.js";

const DIR = ".backtest-cache";

for (const coin of UNIVERSE.CRYPTO) {
	const file = `${DIR}/funding-${coin}.json`;
	if (existsSync(file)) continue;
	const daily = new Map<string, number>();
	let start = Date.UTC(2019, 0, 1);
	for (;;) {
		const url = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=${coin}USDT&limit=1000&startTime=${start}`;
		const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
		if (!res.ok) break;
		const rows = (await res.json()) as { fundingTime: number; fundingRate: string }[];
		for (const r of rows) {
			const d = new Date(r.fundingTime).toISOString().slice(0, 10);
			daily.set(d, (daily.get(d) ?? 0) + Number(r.fundingRate) * 100);
		}
		if (rows.length < 1000) break;
		start = (rows.at(-1) as { fundingTime: number }).fundingTime + 1;
		await new Promise((r) => setTimeout(r, 200));
	}
	writeFileSync(file, JSON.stringify(Object.fromEntries(daily)));
	console.log(coin, daily.size, [...daily.keys()][0] ?? "none");
}
