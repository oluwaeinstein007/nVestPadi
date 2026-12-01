/**
 * From indicator signals to something an investor can act on:
 *
 * - the **current call**: a moderate or strong BUY/SELL from the last few
 *   sessions that hasn't been contradicted since
 * - a **trade plan** for it: entry, stop and target sized from the stock's
 *   own volatility (ATR), and how long the idea is expected to take
 * - a **track record**: every past signal of the same kind on this security,
 *   replayed with the same rules, so the "success rate" is measured, not claimed
 *
 * Backtest rules (kept simple and stated in the UI):
 * - one position at a time per side; signals while in a position are ignored
 * - enter at the next session's open (its close if the source has no open)
 * - exit at the stop, the target, an opposite moderate+ signal (next open),
 *   or after `horizon` sessions at the close, whichever comes first
 * - if a session touches both stop and target, the stop is assumed to hit first
 * - sessions without an intraday range (close-only history) are checked on the close
 * - returns are shown before and after trading costs (`costs.ts`); "success" means
 *   a profit after costs, and the random baseline is held to the same bar
 * A SELL is scored the same way, mirrored: it succeeds when the price falls by more than the costs.
 *
 * Which signal rules: `breakoutStrategy` (a new 50-session closing high above
 * the 200-day average). It was chosen by replaying four rule sets on ~10 years
 * of NGX, US and crypto history, picking on data before Nov 2023 and checking
 * on the three years after. Only NGX breakout BUYs beat a random entry in both
 * periods (~58–61% vs ~47–49% reaching a profit). The older indicator vote
 * (`compositeStrategy`) did no better than chance anywhere; US, crypto and
 * SELL signals showed no reliable edge with any rule set. That's why every
 * call carries its own measured record and the random baseline next to it.
 */
import { round } from "../lib/util.js";
import type { PriceBar } from "../markets/types.js";
import { type TradingCosts, costsFor, netReturnPct, roundTripPct } from "./costs.js";
import type { SignalContext, SignalRule } from "./rules.js";
import { type TradingSignal, atr, bollingerBands, generateSignals, macd, rsi, sma } from "./technicalAnalysis.js";

export type Side = "BUY" | "SELL";

export interface TradePlan {
	side: Side;
	entry: number;
	/** BUY: exit if the price falls here. SELL: the idea is wrong if the price rises here. */
	stop: number;
	/** BUY: take-profit level. SELL: where the expected decline would be completed. */
	target: number;
	riskPct: number;
	rewardPct: number;
	/** Sessions the idea is given before it's considered stale. */
	horizon: number;
}

export interface BacktestTrade {
	side: Side;
	signalDate: string;
	entryDate: string;
	entryPrice: number;
	exitDate: string | null;
	exitPrice: number;
	exitReason: "target" | "stop" | "signal" | "time" | "open";
	/** Before costs. Positive = the signal was right (for a SELL, the price fell). */
	returnPct: number;
	/** After a round trip of trading costs. Positive = a success. */
	netReturnPct: number;
	sessions: number;
}

export interface TrackRecord {
	side: Side;
	/** Closed trades only; an open trade isn't scored yet. */
	trades: number;
	/** Closed trades that made money after costs. */
	wins: number;
	/** % of closed trades that made money after costs (null with no trades). */
	winRate: number | null;
	/** Average return after costs. */
	avgReturnPct: number | null;
	/** The same before costs, for comparison. */
	grossWins: number;
	grossWinRate: number | null;
	grossAvgReturnPct: number | null;
	/** Round-trip trading cost (%) these results are net of. */
	costPct: number;
	avgWinPct: number | null;
	avgLossPct: number | null;
	avgSessions: number | null;
	/**
	 * % of random entries (one opened every session, one at a time, closed by the same stop, target and time limit)
	 * that made money after costs — the "coin flip" to beat.
	 */
	baseRate: number | null;
	/** Average return of those random entries after costs, signed the signal's way. */
	baseAvgPct: number | null;
	from: string | null;
	to: string | null;
}

export interface SignalCall {
	side: Side;
	strength: "strong" | "moderate";
	date: string;
	reason: string;
	plan: TradePlan | null;
	track: TrackRecord;
}

export interface SignalAnalysis {
	call: SignalCall | null;
	track: { BUY: TrackRecord; SELL: TrackRecord };
	/** Most recent trades of both sides (newest last), for chart markers and the UI. */
	trades: BacktestTrade[];
	rules: { horizon: number; stopAtr: number; targetAtr: number; minTrades: number };
	/** Random-entry trades with the same exits, per side (the baseline the track records are compared with). */
	baseline: { BUY: BacktestTrade[]; SELL: BacktestTrade[] };
}

export interface SignalOptions {
	/** Sessions before an idea expires. */
	horizon?: number;
	/** Stop distance in ATRs. */
	stopAtr?: number;
	/** Target distance in ATRs. */
	targetAtr?: number;
	/** A call must have fired within this many sessions. */
	freshness?: number;
	/** How many of the most recent trades to return (default 40). */
	maxTrades?: number;
	/** The rule to replay: its strategy and exits (explicit options above override the exits). */
	rule?: SignalRule;
	/** Data beyond prices the rule needs (e.g. funding). */
	context?: SignalContext;
	/** Signal rules to replay, overriding the rule's strategy (research and tests). */
	strategy?: (bars: PriceBar[]) => TradingSignal[];
	/** Trading costs (defaults to the configured costs for the bars' market). */
	costs?: TradingCosts;
}

export const SIGNAL_DEFAULTS = { horizon: 20, stopAtr: 2, targetAtr: 3, freshness: 3 } as const;
/** Below this many closed trades a success rate is shown but flagged as unreliable. */
export const MIN_TRADES = 5;
/** Sessions before the default strategy can fire (it needs the 200-day average). */
const WARMUP = 200;
/**
 * Fewer random-entry trades than this make a security's own baseline meaningless (a dozen trades in one uptrend can
 * all be winners), so it's left out and callers fall back to the market-wide baseline.
 */
const MIN_BASE_WINDOWS = 10;
/** Stops closer than this share of the price get swamped by ordinary daily noise. */
const MIN_STOP_PCT = 0.02;

const actionable = (s: TradingSignal) => s.strength !== "weak" && s.signal !== "HOLD";

const ok = (v: number | undefined): v is number => v !== undefined && !Number.isNaN(v);

function mk(bars: PriceBar[], i: number, side: Side, strong: boolean, reason: string): TradingSignal {
	return { index: i, date: bars[i]?.date, signal: side, strength: strong ? "strong" : "moderate", reason };
}

/**
 * Buy dips inside an established uptrend; sell rallies inside a downtrend.
 * Fires on the first session RSI(14) crosses into the zone, not on every session in it.
 */
export function pullbackStrategy(bars: PriceBar[]): TradingSignal[] {
	const closes = bars.map((b) => b.close);
	const r = rsi(closes, 14);
	const s50 = sma(closes, 50);
	const s200 = sma(closes, 200);
	const bb = bollingerBands(closes, 20, 2);
	const out: TradingSignal[] = [];
	for (let i = 200; i < bars.length; i++) {
		const [c, ri, rp, a, b] = [closes[i] as number, r[i], r[i - 1], s50[i], s200[i]];
		if (!ok(ri) || !ok(rp) || !ok(a) || !ok(b)) continue;
		if (c > b && a > b && ri < 35 && rp >= 35) {
			out.push(
				mk(
					bars,
					i,
					"BUY",
					ri < 30 || c <= (bb.lower[i] ?? 0),
					`Pullback in an uptrend (RSI ${ri.toFixed(0)}, above the 200-day average)`,
				),
			);
		} else if (c < b && a < b && ri > 65 && rp <= 65) {
			out.push(
				mk(
					bars,
					i,
					"SELL",
					ri > 70 || c >= (bb.upper[i] ?? Number.POSITIVE_INFINITY),
					`Rally in a downtrend (RSI ${ri.toFixed(0)}, below the 200-day average)`,
				),
			);
		}
	}
	return out;
}

/** New 50-session closing high above the 200-day average (BUY); new 50-session low below it (SELL). */
export function breakoutStrategy(bars: PriceBar[]): TradingSignal[] {
	const closes = bars.map((b) => b.close);
	const vols = bars.map((b) => b.volume ?? 0);
	const s200 = sma(closes, 200);
	const v20 = sma(vols, 20);
	const out: TradingSignal[] = [];
	const N = 50;
	let wasHigh = false;
	let wasLow = false;
	for (let i = Math.max(200, N); i < bars.length; i++) {
		const prior = closes.slice(i - N, i);
		const c = closes[i] as number;
		const b = s200[i];
		const isHigh = c > Math.max(...prior);
		const isLow = c < Math.min(...prior);
		const heavy = ok(v20[i - 1]) && (v20[i - 1] as number) > 0 && (vols[i] as number) > 1.5 * (v20[i - 1] as number);
		if (ok(b) && isHigh && !wasHigh && c > b) {
			out.push(
				mk(
					bars,
					i,
					"BUY",
					heavy,
					`Breakout to a ${N}-session high${heavy ? " on heavy volume" : ""}, above the 200-day average`,
				),
			);
		} else if (ok(b) && isLow && !wasLow && c < b) {
			out.push(
				mk(
					bars,
					i,
					"SELL",
					heavy,
					`Breakdown to a ${N}-session low${heavy ? " on heavy volume" : ""}, below the 200-day average`,
				),
			);
		}
		wasHigh = isHigh;
		wasLow = isLow;
	}
	return out;
}

/** MACD crossing its signal line in the direction of the 200-day trend. */
export function macdTrendStrategy(bars: PriceBar[]): TradingSignal[] {
	const closes = bars.map((b) => b.close);
	const { histogram: h } = macd(closes);
	const s50 = sma(closes, 50);
	const s200 = sma(closes, 200);
	const out: TradingSignal[] = [];
	for (let i = 200; i < bars.length; i++) {
		const [hi, hp, a, b, c] = [h[i], h[i - 1], s50[i], s200[i], closes[i] as number];
		if (!ok(hi) || !ok(hp) || !ok(b) || !ok(a)) continue;
		if (hi > 0 && hp <= 0 && c > b)
			out.push(mk(bars, i, "BUY", a > b, "MACD bullish crossover above the 200-day average"));
		else if (hi < 0 && hp >= 0 && c < b)
			out.push(mk(bars, i, "SELL", a < b, "MACD bearish crossover below the 200-day average"));
	}
	return out;
}

/** The original indicator vote (RSI, MACD, Bollinger, SMA, stochastic, OBV). */
export function compositeStrategy(bars: PriceBar[]): TradingSignal[] {
	return generateSignals(
		bars.map((b) => b.close),
		bars.map((b) => b.high ?? b.close),
		bars.map((b) => b.low ?? b.close),
		bars.map((b) => b.volume ?? 0),
		bars.map((b) => b.date),
	);
}

export function analyzeSignals(bars: PriceBar[], options: SignalOptions = {}): SignalAnalysis {
	const exits = options.rule?.exits ?? SIGNAL_DEFAULTS;
	const horizon = options.horizon ?? exits.horizon;
	const stopAtr = options.stopAtr ?? exits.stopAtr;
	const targetAtr = options.targetAtr ?? exits.targetAtr;
	const freshness = options.freshness ?? SIGNAL_DEFAULTS.freshness;
	const costs = options.costs ?? (bars[0] ? costsFor(bars[0].exchange) : { buyPct: 0, sellPct: 0 });

	const closes = bars.map((b) => b.close);
	const highs = bars.map((b) => b.high ?? b.close);
	const lows = bars.map((b) => b.low ?? b.close);
	const atrLine = atr(highs, lows, closes, 14);
	const strategy =
		options.strategy ??
		(options.rule
			? (b: PriceBar[]) => (options.rule as SignalRule).strategy(b, options.context ?? {})
			: breakoutStrategy);
	const signals = strategy(bars).filter(actionable);

	const rules = { horizon, stopAtr, targetAtr, minTrades: MIN_TRADES };
	const levels = (side: Side, entry: number, i: number) => {
		const a = atrLine[i];
		const unit = a !== undefined && !Number.isNaN(a) && a > 0 ? a : null;
		if (unit === null) return null;
		const risk = Math.max(unit * stopAtr, entry * MIN_STOP_PCT);
		const reward = Math.max(unit * targetAtr, risk * (targetAtr / stopAtr));
		return side === "BUY"
			? { stop: entry - risk, target: entry + reward }
			: { stop: entry + risk, target: Math.max(entry - reward, entry * 0.01) };
	};

	const buy = simulate("BUY", bars, signals, levels, horizon, costs);
	const sell = simulate("SELL", bars, signals, levels, horizon, costs);
	// The coin flip to beat: a trade opened at every session (one at a time), closed by the same stop, target and
	// time limit. Holding a random entry to the same exits keeps a rule's tight target or wide stop from passing
	// for skill.
	const every = (side: Side) => bars.map((_, i) => ({ index: i, signal: side, strength: "moderate", reason: "" }));
	const randomTrades = (side: Side) =>
		simulate(
			side,
			bars,
			every(side).filter((s) => s.index >= warmup(bars, horizon)) as TradingSignal[],
			levels,
			horizon,
			costs,
			false,
		);
	const baseline = { BUY: randomTrades("BUY"), SELL: randomTrades("SELL") };
	const track = {
		BUY: summarize("BUY", buy, baseline.BUY, bars, horizon, costs),
		SELL: summarize("SELL", sell, baseline.SELL, bars, horizon, costs),
	};

	// Current call: the latest actionable signal in the last `freshness` sessions.
	let call: SignalCall | null = null;
	const latest = signals.at(-1);
	if (latest && latest.index >= bars.length - freshness) {
		const side = latest.signal as Side;
		const entry = closes.at(-1) as number;
		const lv = levels(side, entry, bars.length - 1);
		call = {
			side,
			strength: latest.strength as "strong" | "moderate",
			date: latest.date ?? (bars[latest.index] as PriceBar).date,
			reason: latest.reason,
			plan: lv ? plan(side, entry, lv, horizon) : null,
			track: track[side],
		};
	}

	const trades = [...buy, ...sell]
		.sort((a, b) => a.entryDate.localeCompare(b.entryDate))
		.slice(-(options.maxTrades ?? 40));
	return { call, track, trades, rules, baseline };
}

/** Sessions the default strategy needs before it can fire; random entries start from the same point. */
function warmup(bars: PriceBar[], horizon: number): number {
	return bars.length > WARMUP + horizon ? WARMUP : 26;
}

function plan(side: Side, entry: number, lv: { stop: number; target: number }, horizon: number): TradePlan {
	const p = (v: number) => round(v, v < 1 ? 6 : 4);
	return {
		side,
		entry: p(entry),
		stop: p(lv.stop),
		target: p(lv.target),
		riskPct: round((Math.abs(entry - lv.stop) / entry) * 100, 1),
		rewardPct: round((Math.abs(lv.target - entry) / entry) * 100, 1),
		horizon,
	};
}

function simulate(
	side: Side,
	bars: PriceBar[],
	signals: TradingSignal[],
	levels: (side: Side, entry: number, i: number) => { stop: number; target: number } | null,
	horizon: number,
	costs: TradingCosts,
	oppositeExits = true,
): BacktestTrade[] {
	const bySide = new Map<number, Side>();
	for (const s of signals) bySide.set(s.index, s.signal as Side);
	const trades: BacktestTrade[] = [];

	let i = 0;
	while (i < bars.length - 1) {
		if (bySide.get(i) !== side) {
			i++;
			continue;
		}
		const signalBar = bars[i] as PriceBar;
		const entryIdx = i + 1;
		const entryBar = bars[entryIdx] as PriceBar;
		const entryPrice = entryBar.open ?? signalBar.close;
		const lv = levels(side, entryPrice, i);
		if (!lv || entryPrice <= 0) {
			i++;
			continue;
		}

		const exit = findExit(
			side,
			bars,
			entryIdx,
			lv,
			horizon,
			(j) => oppositeExits && bySide.has(j) && bySide.get(j) !== side,
		);
		const last = bars.length - 1;
		const exitIdx = exit?.idx ?? last;
		const exitPrice = exit?.price ?? (bars[last] as PriceBar).close;
		const gross = movePct(side, entryPrice, exitPrice);
		trades.push({
			side,
			signalDate: signalBar.date,
			entryDate: entryBar.date,
			entryPrice: round(entryPrice, 6),
			exitDate: exit ? (bars[exitIdx] as PriceBar).date : null,
			exitPrice: round(exitPrice, 6),
			exitReason: exit?.reason ?? "open",
			returnPct: round(gross, 2),
			netReturnPct: round(netReturnPct(gross, costs), 2),
			sessions: exitIdx - entryIdx + 1,
		});
		// The next trade can start the session after this one closes.
		i = exitIdx + 1;
	}
	return trades;
}

/** % move from entry to exit, signed so that positive means the signal was right. */
export function movePct(side: Side, entry: number, exit: number): number {
	return ((exit - entry) / entry) * 100 * (side === "BUY" ? 1 : -1);
}

export interface Exit {
	idx: number;
	price: number;
	reason: Exclude<BacktestTrade["exitReason"], "open">;
}

/**
 * Where a position entered at `bars[entryIdx]` would have been closed, or null if it's still open: an opposite
 * signal (at the next open), the stop, the target, or `horizon` sessions at the close, whichever comes first.
 * Shared by the backtest and the live signal ledger so both score trades identically.
 */
export function findExit(
	side: Side,
	bars: PriceBar[],
	entryIdx: number,
	lv: { stop: number; target: number },
	horizon: number,
	opposite: (index: number) => boolean,
): Exit | null {
	for (let j = entryIdx; j < bars.length; j++) {
		const b = bars[j] as PriceBar;
		const ranged = b.high !== null && b.low !== null;
		const hi = ranged ? (b.high as number) : b.close;
		const lo = ranged ? (b.low as number) : b.close;
		const open = b.open ?? b.close;
		const stopHit = side === "BUY" ? lo <= lv.stop : hi >= lv.stop;
		const targetHit = side === "BUY" ? hi >= lv.target : lo <= lv.target;
		if (j > entryIdx && opposite(j - 1)) {
			// An opposite signal yesterday: act on it at today's open, before anything else happens.
			return { idx: j, price: open, reason: "signal" };
		}
		if (stopHit) {
			// A gap through the stop fills at the open, not at the stop.
			const gapped = side === "BUY" ? open < lv.stop : open > lv.stop;
			return { idx: j, price: ranged ? (gapped ? open : lv.stop) : b.close, reason: "stop" };
		}
		if (targetHit) {
			const gapped = side === "BUY" ? open > lv.target : open < lv.target;
			return { idx: j, price: ranged ? (gapped ? open : lv.target) : b.close, reason: "target" };
		}
		if (j - entryIdx + 1 >= horizon) return { idx: j, price: b.close, reason: "time" };
	}
	return null;
}

function summarize(
	side: Side,
	all: BacktestTrade[],
	random: BacktestTrade[],
	bars: PriceBar[],
	horizon: number,
	costs: TradingCosts,
): TrackRecord {
	const closed = all.filter((t) => t.exitReason !== "open");
	const wins = closed.filter((t) => t.netReturnPct > 0);
	const losses = closed.filter((t) => t.netReturnPct <= 0);
	const grossWins = closed.filter((t) => t.returnPct > 0).length;
	const avg = (list: number[]) => (list.length ? round(list.reduce((a, b) => a + b, 0) / list.length, 2) : null);

	const start = warmup(bars, horizon);
	const randomClosed = random.filter((t) => t.exitReason !== "open");
	const windows = randomClosed.length;
	const favourable = randomClosed.filter((t) => t.netReturnPct > 0).length;
	const moveSum = randomClosed.reduce((a, t) => a + t.netReturnPct, 0);

	return {
		side,
		trades: closed.length,
		wins: wins.length,
		winRate: closed.length ? round((wins.length / closed.length) * 100, 1) : null,
		avgReturnPct: avg(closed.map((t) => t.netReturnPct)),
		grossWins,
		grossWinRate: closed.length ? round((grossWins / closed.length) * 100, 1) : null,
		grossAvgReturnPct: avg(closed.map((t) => t.returnPct)),
		costPct: round(roundTripPct(costs), 2),
		avgWinPct: avg(wins.map((t) => t.netReturnPct)),
		avgLossPct: avg(losses.map((t) => t.netReturnPct)),
		avgSessions: avg(closed.map((t) => t.sessions)),
		baseRate: windows >= MIN_BASE_WINDOWS ? round((favourable / windows) * 100, 1) : null,
		baseAvgPct: windows >= MIN_BASE_WINDOWS ? round(moveSum / windows, 2) : null,
		from: bars[start]?.date ?? null,
		to: bars.at(-1)?.date ?? null,
	};
}

/** "Won 14 of 22 past BUY signals (64%), avg +3.1% in 9 sessions" — or why there's no rate yet. */
export function describeTrack(t: TrackRecord): string {
	if (t.trades === 0) return `No completed ${t.side} signals in this history yet, so there's no success rate.`;
	const avg = t.avgReturnPct === null ? "" : `, avg ${t.avgReturnPct >= 0 ? "+" : ""}${t.avgReturnPct}%`;
	const days = t.avgSessions === null ? "" : ` over ${Math.round(t.avgSessions)} sessions`;
	const base = t.baseRate === null ? "" : ` (any random ${t.side === "BUY" ? "entry" : "exit"}: ${t.baseRate}%)`;
	const caution = t.trades < MIN_TRADES ? " Too few signals to rely on." : "";
	const verb = t.side === "BUY" ? "made money" : "saw the price fall";
	const fees = t.costPct > 0 ? " after costs" : "";
	return `${t.wins} of ${t.trades} past ${t.side} signals ${verb}${fees} (${t.winRate}%${avg}${days})${base}.${caution}`;
}
