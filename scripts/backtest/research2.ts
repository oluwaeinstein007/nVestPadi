/**
 * Round 2: rules with published evidence on US large caps (short-term mean reversion, turn of month,
 * relative strength) and market-regime filters for crypto.
 *   npx tsx scripts/backtest/research2.ts [market]
 */
import { readFileSync } from "node:fs";
import type { Side } from "../../src/analysis/signals.js";
import { type TradingSignal, atr, bollingerBands, rsi, sma } from "../../src/analysis/technicalAnalysis.js";
import type { PriceBar } from "../../src/markets/types.js";
import { type Candidate, type Exits, SWING, type Strat, TREND, ok, report, sig } from "./research.js";

/** Mean-reversion exits: a quick small target, a wide stop, out within a week. */
const MR: Exits = { horizon: 5, stopAtr: 4, targetAtr: 1 };

const ref = (file: string) => JSON.parse(readFileSync(`.backtest-cache/${file}.json`, "utf8")) as PriceBar[];
/** Dates on which the reference index closed above its 200-day average. */
function regime(bars: PriceBar[]): Map<string, { up: boolean; ret126: number | null }> {
	const c = bars.map((b) => b.close);
	const s = sma(c, 200);
	return new Map(
		bars.map((b, i) => [b.date, { up: ok(s[i]) && c[i]! > s[i]!, ret126: i >= 126 ? c[i]! / c[i - 126]! - 1 : null }]),
	);
}
const SPY = regime(ref("US-SPY"));
const BTC = regime(ref("CRYPTO-BTC"));

type Test = (i: number, c: number[], bars: PriceBar[]) => boolean;
const rule =
	(side: Side, prep: (bars: PriceBar[]) => Test): Strat =>
	(bars) => {
		const c = bars.map((b) => b.close);
		const test = prep(bars);
		const out: TradingSignal[] = [];
		for (let i = 200; i < bars.length; i++) if (test(i, c, bars)) out.push(sig(bars, i, side));
		return out;
	};

const uptrend = (c: number[]) => {
	const s = sma(c, 200);
	return (i: number) => ok(s[i]) && c[i]! > s[i]!;
};
const withRegime =
	(s: Strat, reg: typeof SPY, side: Side): Strat =>
	(bars) =>
		s(bars).filter((x) => (reg.get(x.date as string)?.up ?? false) === (side === "BUY"));

const rsi2Buy = rule("BUY", (bars) => {
	const c = bars.map((b) => b.close);
	const r = rsi(c, 2);
	const up = uptrend(c);
	return (i) => up(i) && ok(r[i]) && r[i]! < 10;
});
const ibsBuy = rule("BUY", (bars) => {
	const up = uptrend(bars.map((b) => b.close));
	return (i) => {
		const b = bars[i] as PriceBar;
		if (b.high === null || b.low === null || b.high <= b.low) return false;
		return up(i) && (b.close - b.low) / (b.high - b.low) < 0.15;
	};
});
const bbBuy = rule("BUY", (bars) => {
	const c = bars.map((b) => b.close);
	const bb = bollingerBands(c, 20, 2);
	const up = uptrend(c);
	return (i) => up(i) && ok(bb.lower[i]) && c[i]! < bb.lower[i]!;
});
const shockBuy = rule("BUY", (bars) => {
	const c = bars.map((b) => b.close);
	const a = atr(
		bars.map((b) => b.high ?? b.close),
		bars.map((b) => b.low ?? b.close),
		c,
		14,
	);
	const up = uptrend(c);
	return (i) => up(i) && ok(a[i - 1]) && c[i - 1]! - c[i]! > 2.5 * a[i - 1]!;
});
const sma50Touch = rule("BUY", (bars) => {
	const c = bars.map((b) => b.close);
	const s50 = sma(c, 50);
	const s200 = sma(c, 200);
	return (i) => ok(s50[i]) && ok(s200[i]) && s50[i]! > s200[i]! * 1.05 && c[i]! < s50[i]! && c[i - 1]! >= s50[i - 1]!;
});
/** Last trading day of the month (the next bar is in a new month). */
const turnOfMonth = rule("BUY", (bars) => (i) => {
	const next = bars[i + 1];
	return next !== undefined && next.date.slice(0, 7) !== (bars[i] as PriceBar).date.slice(0, 7);
});
/** New 50-session high while outperforming the index over 6 months, in an index uptrend. */
const relStrength = rule("BUY", (bars) => {
	const c = bars.map((b) => b.close);
	let was = false;
	const hits = c.map((v, i) => i >= 50 && v > Math.max(...c.slice(i - 50, i)));
	return (i) => {
		const r = SPY.get((bars[i] as PriceBar).date);
		const fresh = hits[i] && !hits[i - 1];
		was = hits[i] as boolean;
		return !!fresh && !!r?.up && r.ret126 !== null && i >= 126 && c[i]! / c[i - 126]! - 1 > r.ret126 && was;
	};
});
const altBreakout = rule("BUY", (bars) => {
	const c = bars.map((b) => b.close);
	const hits = c.map((v, i) => i >= 20 && v > Math.max(...c.slice(i - 20, i)));
	const up = uptrend(c);
	return (i) => !!hits[i] && !hits[i - 1] && up(i);
});
const below50 = rule("SELL", (bars) => {
	const c = bars.map((b) => b.close);
	const s = sma(c, 50);
	return (i) => ok(s[i]) && ok(s[i - 1]) && c[i]! < s[i]! && c[i - 1]! >= s[i - 1]!;
});

export const US: Candidate[] = [
	{ name: "rsi2<10 MR", side: "BUY", strategy: rsi2Buy, exits: MR },
	{ name: "rsi2<10 MR spy-up", side: "BUY", strategy: withRegime(rsi2Buy, SPY, "BUY"), exits: MR },
	{ name: "ibs<0.15 MR", side: "BUY", strategy: ibsBuy, exits: MR },
	{ name: "ibs<0.15 MR spy-up", side: "BUY", strategy: withRegime(ibsBuy, SPY, "BUY"), exits: MR },
	{ name: "bb-lower MR", side: "BUY", strategy: bbBuy, exits: MR },
	{ name: "shock2.5atr MR", side: "BUY", strategy: shockBuy, exits: MR },
	{ name: "sma50 touch", side: "BUY", strategy: sma50Touch, exits: SWING },
	{ name: "turn of month", side: "BUY", strategy: turnOfMonth, exits: { horizon: 4, stopAtr: 4, targetAtr: 4 } },
	{ name: "rel strength", side: "BUY", strategy: relStrength, exits: TREND },
];
export const CRYPTO: Candidate[] = [
	{ name: "breakout20 btc-up", side: "BUY", strategy: withRegime(altBreakout, BTC, "BUY"), exits: TREND },
	{ name: "breakout20 btc-up swing", side: "BUY", strategy: withRegime(altBreakout, BTC, "BUY"), exits: SWING },
	{ name: "below50 btc-down", side: "SELL", strategy: withRegime(below50, BTC, "SELL"), exits: TREND },
	{ name: "rsi2<10 MR", side: "BUY", strategy: rsi2Buy, exits: MR },
	{ name: "turn of month", side: "BUY", strategy: turnOfMonth, exits: { horizon: 4, stopAtr: 4, targetAtr: 4 } },
];

const m = process.argv[2];
if (process.argv[1]?.endsWith("research2.ts")) {
	if (!m || m === "US") report(["US"], US);
	if (!m || m === "CRYPTO") report(["CRYPTO"], CRYPTO);
}
