/**
 * Candidate signal rules vs. a random entry held to the same exits, pooled per market.
 * Rules are picked on trades entered before SPLIT and judged on trades after it.
 *   npx tsx scripts/backtest/research.ts [market]
 */
import { readFileSync, readdirSync } from "node:fs";
import { type Side, analyzeSignals, breakoutStrategy } from "../../src/analysis/signals.js";
import { type TradingSignal, atr, rsi, sma } from "../../src/analysis/technicalAnalysis.js";
import type { PriceBar } from "../../src/markets/types.js";

const SPLIT = "2022-01-01";
const DIR = ".backtest-cache";

export function load(market: string): PriceBar[][] {
	return readdirSync(DIR)
		.filter((f) => f.startsWith(`${market}-`))
		.map((f) => JSON.parse(readFileSync(`${DIR}/${f}`, "utf8")) as PriceBar[])
		.filter((b) => b.length > 300);
}

export type Strat = (bars: PriceBar[]) => TradingSignal[];
export const sig = (bars: PriceBar[], i: number, side: Side, reason = ""): TradingSignal => ({
	index: i,
	date: bars[i]?.date,
	signal: side,
	strength: "moderate",
	reason,
});
export const ok = (v: number | undefined): v is number => v !== undefined && !Number.isNaN(v);

/** Every session from 200 on: an unconditional entry with the candidate's exits. */
export const everyBar =
	(side: Side): Strat =>
	(bars) =>
		bars.map((_, i) => sig(bars, i, side)).filter((s) => s.index >= 200);

/** Short-term oversold in a long-term uptrend (Connors RSI-2), mirrored for SELL. */
const rsi2 =
	(lo: number, side: Side): Strat =>
	(bars) => {
		const c = bars.map((b) => b.close);
		const r = rsi(c, 2);
		const s200 = sma(c, 200);
		const out: TradingSignal[] = [];
		for (let i = 200; i < bars.length; i++) {
			const [ri, b] = [r[i], s200[i]];
			if (!ok(ri) || !ok(b)) continue;
			if (side === "BUY" && c[i]! > b && ri < lo) out.push(sig(bars, i, "BUY"));
			if (side === "SELL" && c[i]! < b && ri > 100 - lo) out.push(sig(bars, i, "SELL"));
		}
		return out;
	};

/** N-session closing high (low) with the close above (below) the `trend`-day average. */
const donchian =
	(n: number, trend: number, side: Side): Strat =>
	(bars) => {
		const c = bars.map((b) => b.close);
		const t = sma(c, trend);
		const out: TradingSignal[] = [];
		let was = false;
		for (let i = Math.max(200, n); i < bars.length; i++) {
			const prior = c.slice(i - n, i);
			const hit = side === "BUY" ? c[i]! > Math.max(...prior) : c[i]! < Math.min(...prior);
			const trendOk = ok(t[i]) && (side === "BUY" ? c[i]! > t[i]! : c[i]! < t[i]!);
			if (hit && !was && trendOk) out.push(sig(bars, i, side));
			was = hit;
		}
		return out;
	};

/** Close crosses the `n`-day average. */
const smaCross =
	(n: number, side: Side): Strat =>
	(bars) => {
		const c = bars.map((b) => b.close);
		const s = sma(c, n);
		const out: TradingSignal[] = [];
		for (let i = 200; i < bars.length; i++) {
			if (!ok(s[i]) || !ok(s[i - 1])) continue;
			const up = c[i]! > s[i]! && c[i - 1]! <= s[i - 1]!;
			const dn = c[i]! < s[i]! && c[i - 1]! >= s[i - 1]!;
			if ((side === "BUY" && up) || (side === "SELL" && dn)) out.push(sig(bars, i, side));
		}
		return out;
	};

/** `k` lower closes in a row above the 200-day average (BUY); mirrored for SELL. */
const streak =
	(k: number, side: Side): Strat =>
	(bars) => {
		const c = bars.map((b) => b.close);
		const s200 = sma(c, 200);
		const out: TradingSignal[] = [];
		for (let i = 200; i < bars.length; i++) {
			if (!ok(s200[i])) continue;
			let run = true;
			for (let j = 0; j < k; j++) {
				const d = c[i - j]! - c[i - j - 1]!;
				if (side === "BUY" ? d >= 0 : d <= 0) run = false;
			}
			const trendOk = side === "BUY" ? c[i]! > s200[i]! : c[i]! < s200[i]!;
			if (run && trendOk) out.push(sig(bars, i, side));
		}
		return out;
	};

/** Volatility squeeze: ATR at a 100-session low, then a close above (below) the 20-session range. */
const squeeze =
	(side: Side): Strat =>
	(bars) => {
		const c = bars.map((b) => b.close);
		const a = atr(
			bars.map((b) => b.high ?? b.close),
			bars.map((b) => b.low ?? b.close),
			c,
			14,
		).map((v, i) => v / c[i]!);
		const out: TradingSignal[] = [];
		for (let i = 200; i < bars.length; i++) {
			const win = a.slice(i - 100, i - 1).filter(ok);
			if (!ok(a[i - 1]) || win.length < 50) continue;
			const tight = a[i - 1]! <= Math.min(...win) * 1.1;
			const prior = c.slice(i - 20, i);
			const hit = side === "BUY" ? c[i]! > Math.max(...prior) : c[i]! < Math.min(...prior);
			if (tight && hit) out.push(sig(bars, i, side));
		}
		return out;
	};

const onlySide =
	(s: Strat, side: Side): Strat =>
	(bars) =>
		s(bars).filter((x) => x.signal === side);

export interface Exits {
	horizon: number;
	stopAtr: number;
	targetAtr: number;
}
export interface Candidate {
	name: string;
	side: Side;
	strategy: Strat;
	exits: Exits;
}

export const SWING: Exits = { horizon: 20, stopAtr: 2, targetAtr: 3 };
export const SHORT: Exits = { horizon: 7, stopAtr: 3, targetAtr: 2 };
export const TREND: Exits = { horizon: 40, stopAtr: 2.5, targetAtr: 6 };

export const CANDIDATES: Candidate[] = [];
for (const side of ["BUY", "SELL"] as Side[]) {
	CANDIDATES.push(
		{ name: "breakout50/200", side, strategy: onlySide(breakoutStrategy, side), exits: SWING },
		{ name: "breakout50/200 trend", side, strategy: onlySide(breakoutStrategy, side), exits: TREND },
		{ name: "rsi2<10", side, strategy: rsi2(10, side), exits: SHORT },
		{ name: "rsi2<5", side, strategy: rsi2(5, side), exits: SHORT },
		{ name: "donchian20/100", side, strategy: donchian(20, 100, side), exits: TREND },
		{ name: "donchian20/100 swing", side, strategy: donchian(20, 100, side), exits: SWING },
		{ name: "donchian250/200", side, strategy: donchian(250, 200, side), exits: TREND },
		{ name: "sma50cross", side, strategy: smaCross(50, side), exits: TREND },
		{ name: "streak3", side, strategy: streak(3, side), exits: SHORT },
		{ name: "squeeze", side, strategy: squeeze(side), exits: SWING },
	);
}

export interface Stat {
	n: number;
	win: number;
	avg: number;
}
export const stat = (xs: number[]): Stat => ({
	n: xs.length,
	win: xs.length ? (xs.filter((x) => x > 0).length / xs.length) * 100 : Number.NaN,
	avg: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : Number.NaN,
});

/** Net returns of closed trades, split at SPLIT, plus per-year lists. */
export function run(universe: PriceBar[][], strategy: Strat, side: Side, exits: Exits) {
	const pre: number[] = [];
	const post: number[] = [];
	const years = new Map<string, number[]>();
	for (const bars of universe) {
		const a = analyzeSignals(bars, { strategy, ...exits, maxTrades: 1e9 });
		for (const t of a.trades) {
			if (t.side !== side || t.exitReason === "open") continue;
			(t.entryDate < SPLIT ? pre : post).push(t.netReturnPct);
			const y = t.entryDate.slice(0, 4);
			years.set(y, [...(years.get(y) ?? []), t.netReturnPct]);
		}
	}
	return { pre: stat(pre), post: stat(post), years };
}

const z = (s: Stat, base: Stat) => {
	const p = base.win / 100;
	return ((s.win / 100 - p) / Math.sqrt((p * (1 - p)) / s.n)).toFixed(1);
};
const f = (s: Stat) => `${String(s.n).padStart(5)} ${s.win.toFixed(1).padStart(5)}% ${s.avg.toFixed(2).padStart(6)}%`;

export function report(markets: string[], candidates: Candidate[]) {
	for (const m of markets) {
		const u = load(m);
		console.log(`\n=== ${m} (${u.length} securities) — n, win% after costs, avg net%; pre ${SPLIT} | post`);
		for (const c of candidates) {
			const r = run(u, c.strategy, c.side, c.exits);
			const b = run(u, everyBar(c.side), c.side, c.exits);
			const yrs = [...r.years.entries()]
				.sort()
				.map(([y, xs]) => {
					const s = stat(xs);
					const bs = stat(b.years.get(y) ?? []);
					return s.n >= 10 ? (s.avg > bs.avg ? "+" : "-") : ".";
				})
				.join("");
			console.log(
				`${c.side.padEnd(4)} ${c.name.padEnd(22)} ${f(r.pre)} z${z(r.pre, b.pre).padStart(5)} vs ${f(b.pre)} | ${f(r.post)} z${z(r.post, b.post).padStart(5)} vs ${f(b.post)}  ${yrs}`,
			);
		}
	}
}

if (process.argv[1]?.endsWith("research.ts"))
	report(process.argv[2] ? [process.argv[2]] : ["NGX", "US", "CRYPTO"], CANDIDATES);
