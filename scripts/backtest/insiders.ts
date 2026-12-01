/**
 * Insider purchases (SEC Form 4, open-market "P" trades of $100k+) as US BUY signals, judged like every other rule:
 * against a random entry with the same exits on the same stocks, clustered by month, before and after SPLIT.
 * The signal is the filing date (when the public could know), entered at the next session's open.
 * Variants were fixed before looking at results.
 *   npx tsx scripts/backtest/insiders.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { clusteredEdge } from "../../src/analysis/edge.js";
import type { Exits } from "../../src/analysis/rules.js";
import { type BacktestTrade, analyzeSignals } from "../../src/analysis/signals.js";
import type { TradingSignal } from "../../src/analysis/technicalAnalysis.js";
import type { PriceBar } from "../../src/markets/types.js";
import type { Purchase } from "./fetchInsiders.js";

const DIR = ".backtest-cache";
const SPLIT = "2022-01-01";
/** Average daily dollar volume (20 sessions) a stock needs for a signal to count as tradeable. */
const MIN_DOLLAR_VOLUME = 1_000_000;

const purchases = (JSON.parse(readFileSync(`${DIR}/insiders.json`, "utf8")) as Purchase[]).filter(
	(p) => p.filed && p.ticker,
);
const isOfficerOrDirector = (title: string) =>
	/\b(CEO|CFO|COO|Pres|Chair|Dir|VP|Officer|GC|Treas|Sec)\b/i.test(title) && !/^10%$/.test(title.trim());
const isTopOfficer = (title: string) => /\b(CEO|CFO)\b/i.test(title);

type Pick = (ps: Purchase[]) => string[]; // filing dates that fire, for one ticker's purchases (sorted by filing)
const VARIANTS: Record<string, Pick> = {
	"officer/director $100k+": (ps) => ps.filter((p) => isOfficerOrDirector(p.title)).map((p) => p.filed),
	"cluster 2+ insiders/30d": (ps) => {
		const out: string[] = [];
		for (let i = 0; i < ps.length; i++) {
			const p = ps[i] as Purchase;
			const from = new Date(Date.parse(p.filed) - 30 * 86_400_000).toISOString().slice(0, 10);
			const who = new Set(ps.filter((q) => q.filed >= from && q.filed <= p.filed).map((q) => q.insider));
			if (who.size >= 2) out.push(p.filed);
		}
		return out;
	},
	"CEO/CFO $250k+": (ps) => ps.filter((p) => isTopOfficer(p.title) && p.value >= 250_000).map((p) => p.filed),
	"stake +10%": (ps) =>
		ps.filter((p) => isOfficerOrDirector(p.title) && (p.ownChangePct ?? 0) >= 10).map((p) => p.filed),
};
const EXITS: Record<string, Exits> = {
	swing20: { horizon: 20, stopAtr: 2, targetAtr: 3 },
	trend40: { horizon: 40, stopAtr: 2.5, targetAtr: 6 },
	hold60: { horizon: 60, stopAtr: 4, targetAtr: 10 },
};

const byTicker = new Map<string, Purchase[]>();
for (const p of purchases) byTicker.set(p.ticker, [...(byTicker.get(p.ticker) ?? []), p]);
for (const ps of byTicker.values()) ps.sort((a, b) => a.filed.localeCompare(b.filed));

/**
 * Yahoo's history for small caps has zero prices and unadjusted splits in places; one such series makes random-entry
 * returns infinite. Drop any series with a non-positive close or a one-day move beyond 3× / ¼× (applies equally to
 * signals and the baseline, and never looks at insider trades).
 */
const clean = (bars: PriceBar[]) =>
	bars.every(
		(b, i) =>
			b.close > 0 &&
			(i === 0 || (b.close / (bars[i - 1] as PriceBar).close < 3 && b.close / (bars[i - 1] as PriceBar).close > 0.25)),
	);

const histories = new Map<string, PriceBar[]>();
for (const t of byTicker.keys()) {
	const f = `${DIR}/insider-prices/${t}.json`;
	if (!existsSync(f)) continue;
	const bars = JSON.parse(readFileSync(f, "utf8")) as PriceBar[];
	if (bars.length > 300 && clean(bars)) histories.set(t, bars);
}
console.log(`${purchases.length} purchases, ${byTicker.size} tickers, ${histories.size} with usable prices`);

/** Signals on the last session on or before each filing date, if the stock was liquid enough then. */
function strategyFor(bars: PriceBar[], dates: string[]) {
	const dollar = bars.map((b) => b.close * (b.volume ?? 0));
	return (): TradingSignal[] => {
		const out: TradingSignal[] = [];
		const seen = new Set<number>();
		for (const d of dates) {
			let i = bars.findIndex((b) => b.date > d) - 1;
			if (i === -2) i = bars.length - 1;
			if (i < 200 || seen.has(i)) continue;
			const adv = dollar.slice(i - 20, i).reduce((a, b) => a + b, 0) / 20;
			if (adv < MIN_DOLLAR_VOLUME) continue;
			seen.add(i);
			out.push({ index: i, date: bars[i]?.date, signal: "BUY", strength: "moderate", reason: "insider buy" });
		}
		return out;
	};
}

const fmt = (e: ReturnType<typeof clusteredEdge>) =>
	e
		? `n${String(e.trades).padStart(5)} ${String(e.months).padStart(3)}mo win ${e.winRate.toFixed(1)} vs ${e.baseRate.toFixed(1)} ex ${e.excessPct.toFixed(2).padStart(6)}% t ${String(e.t).padStart(5)}`
		: "—";

for (const [vname, pick] of Object.entries(VARIANTS)) {
	for (const [ename, exits] of Object.entries(EXITS)) {
		const trades: BacktestTrade[] = [];
		const random: BacktestTrade[] = [];
		for (const [ticker, bars] of histories) {
			const dates = pick(byTicker.get(ticker) as Purchase[]);
			if (!dates.length) continue;
			const a = analyzeSignals(bars, {
				strategy: strategyFor(bars, dates),
				...exits,
				maxTrades: Number.POSITIVE_INFINITY,
			});
			trades.push(...a.trades.filter((t) => t.side === "BUY"));
			random.push(...a.baseline.BUY);
		}
		const pre = clusteredEdge(
			trades.filter((t) => t.entryDate < SPLIT),
			random,
		);
		const post = clusteredEdge(
			trades.filter((t) => t.entryDate >= SPLIT),
			random,
		);
		console.log(`${vname.padEnd(24)} ${ename.padEnd(8)} pre ${fmt(pre)} | post ${fmt(post)}`);
	}
}
