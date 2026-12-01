/**
 * Walk-forward test of a self-correcting rule selector. Every quarter, each candidate rule is scored on the
 * trades it closed in the previous LOOKBACK years against a random entry with the same exits (clustered by
 * month, so coins that all move together don't count as independent evidence). The best rule per side is used
 * for the next quarter only if its edge is significant; otherwise that side stays silent. The quarters it
 * traded are out-of-sample by construction.
 *   npx tsx scripts/backtest/walkforward.ts [market]
 */
import type { Side } from "../../src/analysis/signals.js";
import type { PriceBar } from "../../src/markets/types.js";
import { CANDIDATES, type Candidate, type Exits, everyBar, load } from "./research.js";
import { CRYPTO, US } from "./research2.js";

const LOOKBACK_YEARS = Number(process.env.LOOKBACK ?? 3);
const MIN_T = Number(process.env.MIN_T ?? 2);
const MIN_MONTHS = 12;

interface T {
	sec: number;
	entry: string;
	exit: string;
	net: number;
}

import { analyzeSignals } from "../../src/analysis/signals.js";
function trades(u: PriceBar[][], c: { strategy: Candidate["strategy"]; side: Side; exits: Exits }): T[] {
	const out: T[] = [];
	u.forEach((bars, sec) => {
		for (const t of analyzeSignals(bars, { strategy: c.strategy, ...c.exits, maxTrades: 1e9 }).trades)
			if (t.side === c.side && t.exitDate) out.push({ sec, entry: t.entryDate, exit: t.exitDate, net: t.netReturnPct });
	});
	return out;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
/** Monthly baseline: average net and win share of random entries by entry month. */
function monthly(ts: T[]) {
	const m = new Map<string, number[]>();
	for (const t of ts) m.set(t.entry.slice(0, 7), [...(m.get(t.entry.slice(0, 7)) ?? []), t.net]);
	return new Map([...m].map(([k, xs]) => [k, { avg: mean(xs), win: xs.filter((x) => x > 0).length / xs.length }]));
}

/** Clustered edge: per-month mean excess return over the random baseline, t-stat across months. */
function edge(ts: T[], base: ReturnType<typeof monthly>) {
	const byMonth = new Map<string, { ex: number[]; wex: number[] }>();
	for (const t of ts) {
		const b = base.get(t.entry.slice(0, 7));
		if (!b) continue;
		const k = t.entry.slice(0, 7);
		const e = byMonth.get(k) ?? { ex: [], wex: [] };
		e.ex.push(t.net - b.avg);
		e.wex.push((t.net > 0 ? 1 : 0) - b.win);
		byMonth.set(k, e);
	}
	const ex = [...byMonth.values()].map((v) => mean(v.ex));
	const wex = [...byMonth.values()].map((v) => mean(v.wex));
	if (ex.length < 2) return { months: ex.length, ex: 0, wex: 0, t: 0, tw: 0 };
	const sd = (xs: number[]) => {
		const m = mean(xs);
		return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
	};
	return {
		months: ex.length,
		ex: mean(ex),
		wex: mean(wex),
		t: mean(ex) / (sd(ex) / Math.sqrt(ex.length)),
		tw: mean(wex) / (sd(wex) / Math.sqrt(wex.length)),
	};
}

const addYears = (d: string, y: number) => `${Number(d.slice(0, 4)) + y}${d.slice(4)}`;
function quarters(from: string, to: string) {
	const out: string[] = [];
	for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++)
		for (const m of ["01", "04", "07", "10"]) {
			const d = `${y}-${m}-01`;
			if (d >= from && d <= to) out.push(d);
		}
	return out;
}
const nextQ = (d: string) => {
	const [y, m] = [Number(d.slice(0, 4)), Number(d.slice(5, 7))];
	return m === 10 ? `${y + 1}-01-01` : `${y}-${String(m + 3).padStart(2, "0")}-01`;
};

for (const market of process.argv[2] ? [process.argv[2]] : ["NGX", "US", "CRYPTO"]) {
	const u = load(market);
	const pool = [...CANDIDATES, ...(market === "US" ? US : market === "CRYPTO" ? CRYPTO : [])];
	const baseCache = new Map<string, T[]>();
	const rows = pool.map((c) => {
		const key = `${c.side}:${JSON.stringify(c.exits)}`;
		if (!baseCache.has(key))
			baseCache.set(key, trades(u, { strategy: everyBar(c.side), side: c.side, exits: c.exits }));
		const base = baseCache.get(key) as T[];
		return { c, ts: trades(u, c), base, bm: monthly(base) };
	});

	console.log(
		`\n=== ${market}: walk-forward, ${LOOKBACK_YEARS}y lookback, t ≥ ${MIN_T}, ${pool.length} candidate rules`,
	);
	for (const side of ["BUY", "SELL"] as Side[]) {
		const live: { t: T; bm: ReturnType<typeof monthly> }[] = [];
		const picks: string[] = [];
		for (const q of quarters("2019-01-01", "2026-10-01")) {
			const from = addYears(q, -LOOKBACK_YEARS);
			const scored = rows
				.filter((r) => r.c.side === side)
				.map((r) => ({
					r,
					e: edge(
						r.ts.filter((t) => t.entry >= from && t.exit < q),
						r.bm,
					),
				}))
				.filter((x) => x.e.months >= MIN_MONTHS && x.e.t >= MIN_T && x.e.wex > 0)
				.sort((a, b) => b.e.t - a.e.t);
			const best = scored[0];
			picks.push(best ? `${q.slice(0, 7)} ${best.r.c.name} (t${best.e.t.toFixed(1)})` : `${q.slice(0, 7)} —`);
			if (!best) continue;
			for (const t of best.r.ts) if (t.entry >= q && t.entry < nextQ(q)) live.push({ t, bm: best.r.bm });
		}
		const ts = live.map((l) => l.t);
		const closed = ts.length;
		const wins = ts.filter((t) => t.net > 0).length;
		const baseWin = live.length ? mean(live.map((l) => l.bm.get(l.t.entry.slice(0, 7))?.win ?? 0)) * 100 : 0;
		const baseAvg = live.length ? mean(live.map((l) => l.bm.get(l.t.entry.slice(0, 7))?.avg ?? 0)) : 0;
		const e = live.length ? edgeMixed(live) : null;
		console.log(
			`${side}: ${closed} live trades, won ${closed ? ((wins / closed) * 100).toFixed(1) : "-"}% vs random ${baseWin.toFixed(1)}%, avg ${closed ? mean(ts.map((t) => t.net)).toFixed(2) : "-"}% vs ${baseAvg.toFixed(2)}%${e ? `, clustered t ${e.t.toFixed(1)} over ${e.months} months` : ""}`,
		);
		const years = new Map<string, { n: number; ex: number }>();
		for (const l of live) {
			const y = l.t.entry.slice(0, 4);
			const v = years.get(y) ?? { n: 0, ex: 0 };
			v.n++;
			v.ex += l.t.net - (l.bm.get(l.t.entry.slice(0, 7))?.avg ?? 0);
			years.set(y, v);
		}
		console.log(
			`  by year (n, avg excess%): ${[...years]
				.sort()
				.map(([y, v]) => `${y} ${v.n} ${(v.ex / v.n).toFixed(2)}`)
				.join(" | ")}`,
		);
		if (process.env.PICKS) console.log(`  ${picks.join("\n  ")}`);
	}
}

/** Like `edge`, but each trade carries its own rule's baseline. */
function edgeMixed(live: { t: T; bm: ReturnType<typeof monthly> }[]) {
	const byMonth = new Map<string, number[]>();
	for (const { t, bm } of live) {
		const b = bm.get(t.entry.slice(0, 7));
		if (!b) continue;
		byMonth.set(t.entry.slice(0, 7), [...(byMonth.get(t.entry.slice(0, 7)) ?? []), t.net - b.avg]);
	}
	const ex = [...byMonth.values()].map(mean);
	const m = mean(ex);
	const sd = Math.sqrt(ex.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, ex.length - 1));
	return { months: ex.length, t: m / (sd / Math.sqrt(ex.length)) };
}
