/** Clustered (by entry month) excess over random entry, before and after SPLIT. npx tsx scripts/backtest/clustered.ts MARKET */
import { analyzeSignals } from "../../src/analysis/signals.js";
import { CANDIDATES, everyBar, load } from "./research.js";
import { CRYPTO, US } from "./research2.js";

const SPLIT = "2022-01-01";
const market = process.argv[2] ?? "CRYPTO";
const u = load(market);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const all = (s: Parameters<typeof analyzeSignals>[1] & {}, side: string) =>
	u.flatMap((b) => analyzeSignals(b, { ...s, maxTrades: 1e9 }).trades.filter((t) => t.side === side && t.exitDate));
const pool = [...CANDIDATES, ...(market === "US" ? US : market === "CRYPTO" ? CRYPTO : [])];
for (const c of pool) {
	const base = new Map<string, number[]>();
	for (const t of all({ strategy: everyBar(c.side), ...c.exits }, c.side))
		base.set(t.entryDate.slice(0, 7), [...(base.get(t.entryDate.slice(0, 7)) ?? []), t.netReturnPct]);
	const res = [true, false].map((pre) => {
		const m = new Map<string, number[]>();
		for (const t of all({ strategy: c.strategy, ...c.exits }, c.side)) {
			if (t.entryDate < SPLIT !== pre) continue;
			const b = base.get(t.entryDate.slice(0, 7));
			if (b) m.set(t.entryDate.slice(0, 7), [...(m.get(t.entryDate.slice(0, 7)) ?? []), t.netReturnPct - mean(b)]);
		}
		const ex = [...m.values()].map(mean);
		const mu = mean(ex);
		const sd = Math.sqrt(ex.reduce((a, x) => a + (x - mu) ** 2, 0) / (ex.length - 1));
		return `${String(ex.length).padStart(3)}mo ex ${mu.toFixed(2).padStart(6)}% t ${(mu / (sd / Math.sqrt(ex.length))).toFixed(1).padStart(5)}`;
	});
	console.log(`${c.side.padEnd(4)} ${c.name.padEnd(24)} pre ${res[0]} | post ${res[1]}`);
}
