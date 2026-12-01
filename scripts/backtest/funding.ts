/**
 * Crowded-positioning rules from perpetual-futures funding: when shorts pay longs at an unusual rate (funding in
 * its own bottom tail over the past 180 days), BUY; when longs pay an unusual premium, SELL. Judged like the
 * price rules: against a random entry with the same exits, clustered by month, before and after SPLIT.
 *   npx tsx scripts/backtest/funding.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { type Side, analyzeSignals } from "../../src/analysis/signals.js";
import type { PriceBar } from "../../src/markets/types.js";
import { fundingRule } from "./fundingRule.js";
import { type Exits, SHORT, SWING, type Strat, TREND, everyBar } from "./research.js";
import { UNIVERSE } from "./universe.js";

const SPLIT = "2022-01-01";
const DIR = ".backtest-cache";

const data = UNIVERSE.CRYPTO.filter(
	(c) => existsSync(`${DIR}/funding-${c}.json`) && existsSync(`${DIR}/CRYPTO-${c}.json`),
)
	.map((c) => ({
		bars: JSON.parse(readFileSync(`${DIR}/CRYPTO-${c}.json`, "utf8")) as PriceBar[],
		funding: JSON.parse(readFileSync(`${DIR}/funding-${c}.json`, "utf8")) as Record<string, number>,
	}))
	.filter((d) => d.bars.length > 300);

const CANDS: { name: string; side: Side; make: (f: Record<string, number>) => Strat; exits: Exits }[] = [];
for (const side of ["BUY", "SELL"] as Side[]) {
	for (const [en, exits] of [
		["short", SHORT],
		["swing", SWING],
		["trend", TREND],
	] as const) {
		CANDS.push({ name: `funding q5 ${en}`, side, make: fundingRule(side, 0.05), exits });
		CANDS.push({ name: `funding q10 ${en}`, side, make: fundingRule(side, 0.1), exits });
		CANDS.push({ name: `funding q10 trend-filter ${en}`, side, make: fundingRule(side, 0.1, { trend: true }), exits });
	}
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
for (const c of CANDS) {
	const base = new Map<string, number[]>();
	const own: { d: string; net: number }[] = [];
	for (const d of data) {
		for (const t of analyzeSignals(d.bars, { strategy: everyBar(c.side), ...c.exits, maxTrades: 1e9 }).trades)
			if (t.side === c.side && t.exitDate && t.entryDate >= "2020-03-01")
				base.set(t.entryDate.slice(0, 7), [...(base.get(t.entryDate.slice(0, 7)) ?? []), t.netReturnPct]);
		for (const t of analyzeSignals(d.bars, { strategy: c.make(d.funding), ...c.exits, maxTrades: 1e9 }).trades)
			if (t.side === c.side && t.exitDate) own.push({ d: t.entryDate, net: t.netReturnPct });
	}
	const res = [true, false].map((pre) => {
		const m = new Map<string, { ex: number[]; w: number[] }>();
		for (const t of own) {
			if (t.d < SPLIT !== pre) continue;
			const b = base.get(t.d.slice(0, 7));
			if (!b) continue;
			const e = m.get(t.d.slice(0, 7)) ?? { ex: [], w: [] };
			e.ex.push(t.net - mean(b));
			e.w.push((t.net > 0 ? 1 : 0) - b.filter((x) => x > 0).length / b.length);
			m.set(t.d.slice(0, 7), e);
		}
		const ex = [...m.values()].map((v) => mean(v.ex));
		const w = [...m.values()].map((v) => mean(v.w));
		const mu = mean(ex);
		const sd = Math.sqrt(ex.reduce((a, x) => a + (x - mu) ** 2, 0) / (ex.length - 1));
		const n = [...m.values()].reduce((a, v) => a + v.ex.length, 0);
		return `n${String(n).padStart(4)} ${String(ex.length).padStart(2)}mo win ${(mean(w) * 100).toFixed(1).padStart(5)}pt ex ${mu.toFixed(2).padStart(6)}% t ${(mu / (sd / Math.sqrt(ex.length))).toFixed(1).padStart(5)}`;
	});
	console.log(`${c.side.padEnd(4)} ${c.name.padEnd(30)} pre ${res[0]} | post ${res[1]}`);
}
