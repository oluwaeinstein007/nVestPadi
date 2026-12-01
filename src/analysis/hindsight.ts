import { mapLimit, round } from "../lib/util.js";
import type { Exchange, PriceBar } from "../markets/types.js";
import type { Database } from "../storage/database.js";
/**
 * Hindsight analytics: what the best possible trade, and the worst fall, were over a stretch of prices.
 *
 * These describe the past only. The best trade is a ceiling nobody could have known in advance, not a strategy, so
 * it is used to measure how much of the available move a signal or a position captured. Order matters throughout:
 * a sell must come after its buy, which is why "highest minus lowest" overstates what was ever possible.
 *
 * Everything is one pass over the closes: carry the cheapest (or highest) price so far, and each new day needs a
 * single comparison against it, instead of checking every pair of days.
 */
import { type TradingCosts, netReturnPct } from "./costs.js";

/** A window needs at least this share of its sessions in stored history before figures are called by its name. */
export const MIN_WINDOW_COVERAGE = 0.6;

/** True when `have` stored sessions cover enough of a `sessions`-long window to report on it. */
export function windowCovered(have: number, sessions: number): boolean {
	return have >= Math.ceil(sessions * MIN_WINDOW_COVERAGE);
}

/** How a pooled capture figure reads: a loss is not "took -N% of the best move". */
export function describeCapture(capturePct: number): string {
	return capturePct < 0
		? "lost money instead of taking the best available move"
		: `took ${capturePct}% of the best available move`;
}

export interface BestTrade {
	buyIndex: number;
	sellIndex: number;
	buyDate: string;
	sellDate: string;
	buyPrice: number;
	sellPrice: number;
	/** Before costs, in % of the buy price. */
	returnPct: number;
	/** Sessions held. */
	sessions: number;
}

/** The single buy-then-sell with the largest gain, or null when prices only fell. One pass over the closes. */
export function bestTrade(bars: Pick<PriceBar, "date" | "close">[]): BestTrade | null {
	if (bars.length < 2) return null;
	let low = 0;
	let best: { buy: number; sell: number; gain: number } | null = null;
	for (let i = 1; i < bars.length; i++) {
		const price = (bars[i] as PriceBar).close;
		const lowPrice = (bars[low] as PriceBar).close;
		const gain = price - lowPrice;
		if (gain > 0 && (best === null || gain / lowPrice > best.gain / (bars[best.buy] as PriceBar).close)) {
			best = { buy: low, sell: i, gain };
		}
		if (price < lowPrice) low = i;
	}
	if (!best) return null;
	const buy = bars[best.buy] as PriceBar;
	const sell = bars[best.sell] as PriceBar;
	return {
		buyIndex: best.buy,
		sellIndex: best.sell,
		buyDate: buy.date,
		sellDate: sell.date,
		buyPrice: buy.close,
		sellPrice: sell.close,
		returnPct: round((best.gain / buy.close) * 100, 2),
		sessions: best.sell - best.buy + 1,
	};
}

/** The same best trade scored by the larger rupee/dollar move rather than the larger % (the textbook version). */
export function bestTradeByAmount(closes: number[]): { buyIndex: number; sellIndex: number; profit: number } | null {
	let low = 0;
	let best: { buyIndex: number; sellIndex: number; profit: number } | null = null;
	for (let i = 1; i < closes.length; i++) {
		const profit = (closes[i] as number) - (closes[low] as number);
		if (profit > 0 && (best === null || profit > best.profit)) best = { buyIndex: low, sellIndex: i, profit };
		if ((closes[i] as number) < (closes[low] as number)) low = i;
	}
	return best;
}

/** The cheapest close so far at every position (the running low). */
export function runningLow(closes: number[]): number[] {
	let low = Number.POSITIVE_INFINITY;
	return closes.map((c) => {
		low = Math.min(low, c);
		return low;
	});
}

/** Positions where the close set a new low for the series, ignoring the first. */
export function newLowIndexes(closes: number[]): number[] {
	const out: number[] = [];
	let low = closes[0] ?? Number.POSITIVE_INFINITY;
	for (let i = 1; i < closes.length; i++) {
		if ((closes[i] as number) < low) {
			low = closes[i] as number;
			out.push(i);
		}
	}
	return out;
}

export interface Drawdown {
	/** Worst peak-to-trough fall, as a positive %. 0 when it never fell below an earlier close. */
	maxPct: number;
	peakDate: string | null;
	troughDate: string | null;
	/** Date a later close first got back to the peak, or null if it has not recovered. */
	recoveredDate: string | null;
	/** How far the latest close is below the highest close so far, as a positive %. */
	currentPct: number;
	/** Date of the highest close in the series. */
	highDate: string | null;
}

/** The worst fall from a high to a later low, plus where the latest close sits against the high. One pass. */
export function maxDrawdown(bars: Pick<PriceBar, "date" | "close">[]): Drawdown {
	const empty: Drawdown = {
		maxPct: 0,
		peakDate: null,
		troughDate: null,
		recoveredDate: null,
		currentPct: 0,
		highDate: null,
	};
	if (!bars.length) return empty;
	let peak = 0;
	let worst = 0;
	let worstPeak = 0;
	let worstTrough = 0;
	for (let i = 1; i < bars.length; i++) {
		const close = (bars[i] as PriceBar).close;
		const peakPrice = (bars[peak] as PriceBar).close;
		if (close > peakPrice) {
			peak = i;
			continue;
		}
		const fall = (peakPrice - close) / peakPrice;
		if (fall > worst) {
			worst = fall;
			worstPeak = peak;
			worstTrough = i;
		}
	}
	const last = bars.at(-1) as PriceBar;
	const high = (bars[peak] as PriceBar).close;
	let recoveredDate: string | null = null;
	if (worst > 0) {
		const peakPrice = (bars[worstPeak] as PriceBar).close;
		recoveredDate = bars.slice(worstTrough + 1).find((b) => b.close >= peakPrice)?.date ?? null;
	}
	return {
		maxPct: round(worst * 100, 2),
		peakDate: worst > 0 ? (bars[worstPeak] as PriceBar).date : null,
		troughDate: worst > 0 ? (bars[worstTrough] as PriceBar).date : null,
		recoveredDate,
		currentPct: high > 0 ? round(((high - last.close) / high) * 100, 2) : 0,
		highDate: (bars[peak] as PriceBar).date,
	};
}

/** What buying the highest close and selling the lowest would suggest, versus what order allowed. */
export interface RangeVersusTrade {
	/** (highest − lowest) / lowest, in %. Ignores order, so it is a range, not something anyone could have made. */
	rangePct: number;
	/** The best buy-then-sell over the same stretch, in %. */
	tradablePct: number;
	/** True when the high came before the low, so the range was never available as a gain. */
	highBeforeLow: boolean;
}

export function rangeVersusTrade(bars: Pick<PriceBar, "date" | "close">[]): RangeVersusTrade | null {
	if (bars.length < 2) return null;
	let hi = bars[0] as PriceBar;
	let lo = bars[0] as PriceBar;
	let hiIdx = 0;
	let loIdx = 0;
	for (const [i, b] of bars.entries()) {
		if (b.close > hi.close) [hi, hiIdx] = [b as PriceBar, i];
		if (b.close < lo.close) [lo, loIdx] = [b as PriceBar, i];
	}
	return {
		rangePct: round(((hi.close - lo.close) / lo.close) * 100, 1),
		tradablePct: bestTrade(bars)?.returnPct ?? 0,
		highBeforeLow: hiIdx < loIdx,
	};
}

export interface WindowStats {
	label: string;
	sessions: number;
	from: string;
	to: string;
	/** Buy-and-hold over the window, before costs. */
	holdPct: number;
	best: BestTrade | null;
	/** Best trade after paying the market's trading costs, or null when no gain survives them. */
	bestNetPct: number | null;
	drawdown: Drawdown;
}

export const HINDSIGHT_WINDOWS: { label: string; sessions: number }[] = [
	{ label: "3M", sessions: 63 },
	{ label: "6M", sessions: 126 },
	{ label: "1Y", sessions: 252 },
];
/** Crypto trades every day, so its windows count calendar days (as the report's horizons do). */
const CRYPTO_WINDOWS: typeof HINDSIGHT_WINDOWS = [
	{ label: "3M", sessions: 91 },
	{ label: "6M", sessions: 182 },
	{ label: "1Y", sessions: 365 },
];
export const WINDOW_LABELS = HINDSIGHT_WINDOWS.map((w) => w.label) as [string, ...string[]];

/** The 3M, 6M and 1Y windows in bars of this market's history. */
export function hindsightWindowsFor(exchange: Exchange): typeof HINDSIGHT_WINDOWS {
	return exchange === "CRYPTO" ? CRYPTO_WINDOWS : HINDSIGHT_WINDOWS;
}

/** Bars in one window ("1Y" → 252 sessions, or 365 days for crypto); undefined for an unknown label. */
export function windowSessions(exchange: Exchange, label: string): number | undefined {
	return hindsightWindowsFor(exchange).find((w) => w.label === label)?.sessions;
}

/** Best trade, buy-and-hold and drawdown over each standard window that the history covers. */
export function hindsightWindows(bars: PriceBar[], costs: TradingCosts, windows = HINDSIGHT_WINDOWS): WindowStats[] {
	const out: WindowStats[] = [];
	for (const w of windows) {
		// Need most of the window to say anything about it.
		if (!windowCovered(bars.length, w.sessions)) continue;
		const slice = bars.slice(-w.sessions);
		const first = slice[0] as PriceBar;
		const last = slice.at(-1) as PriceBar;
		const best = bestTrade(slice);
		const net = best ? round(netReturnPct(best.returnPct, costs), 2) : null;
		out.push({
			label: w.label,
			sessions: slice.length,
			from: first.date,
			to: last.date,
			holdPct: round(((last.close - first.close) / first.close) * 100, 2),
			best,
			bestNetPct: net !== null && net > 0 ? net : null,
			drawdown: maxDrawdown(slice),
		});
	}
	return out;
}

export interface Capture {
	/** What the trade made after costs, in %. */
	madePct: number;
	/** The best buy-then-sell available in the same stretch, after the same costs, in %. */
	bestPct: number;
	/** madePct as a share of bestPct, 0–100. Negative when the trade lost money. Null when nothing was on offer. */
	capturePct: number | null;
}

/**
 * How much of the best available move a trade took. `bars` should cover the stretch the trade was open (entry to
 * exit, inclusive). For a SELL the best move is the biggest fall, so pass the side. Null when the stretch had no
 * profitable move in that direction (nothing to capture).
 */
export function capture(
	side: "BUY" | "SELL",
	madeGrossPct: number,
	bars: Pick<PriceBar, "date" | "close">[],
	costs: TradingCosts,
): Capture | null {
	// A SELL gains when price falls; maximising p_buy/p_sell picks the same pair as the best trade on 1/price.
	const path = side === "BUY" ? bars : bars.map((b) => ({ ...b, close: 1 / b.close }));
	const best = bestTrade(path);
	if (!best) return null;
	const from = (bars[best.buyIndex] as PriceBar).close;
	const to = (bars[best.sellIndex] as PriceBar).close;
	const bestGross = side === "BUY" ? best.returnPct : round(((from - to) / from) * 100, 2);
	const bestNet = netReturnPct(bestGross, costs);
	if (!(bestNet > 0)) return null;
	const made = netReturnPct(madeGrossPct, costs);
	return {
		madePct: round(made, 2),
		bestPct: round(bestNet, 2),
		capturePct: round((made / bestNet) * 100, 0),
	};
}

export interface VsIdeal {
	sessions: number;
	from: string;
	to: string;
	entry: number;
	exit: number;
	/** What the position made, before and after costs, in %. */
	grossPct: number;
	netPct: number;
	/** The cheapest and highest close in the window. */
	low: { price: number; date: string };
	high: { price: number; date: string };
	/** Entry vs the window's cheapest close, in % above it (negative: bought below anything in the window). */
	entryAboveLowPct: number;
	/** Share of the window's closes that were above the entry price, 0–100: how good the entry was. */
	cheaperThanPct: number;
	best: BestTrade | null;
	/** Null when the window held no profitable trade after costs. */
	capture: Capture | null;
}

/** A position's entry and exit set against the best the window offered. `entry` and `exit` are prices per unit. */
export function vsIdeal(bars: PriceBar[], entry: number, exit: number, costs: TradingCosts): VsIdeal | null {
	if (bars.length < 2 || !(entry > 0) || !(exit > 0)) return null;
	let low = bars[0] as PriceBar;
	let high = bars[0] as PriceBar;
	for (const b of bars) {
		if (b.close < low.close) low = b;
		if (b.close > high.close) high = b;
	}
	const grossPct = ((exit - entry) / entry) * 100;
	return {
		sessions: bars.length,
		from: (bars[0] as PriceBar).date,
		to: (bars.at(-1) as PriceBar).date,
		entry,
		exit,
		grossPct: round(grossPct, 2),
		netPct: round(netReturnPct(grossPct, costs), 2),
		low: { price: low.close, date: low.date },
		high: { price: high.close, date: high.date },
		entryAboveLowPct: round(((entry - low.close) / low.close) * 100, 1),
		cheaperThanPct: round((bars.filter((b) => b.close > entry).length / bars.length) * 100, 0),
		best: bestTrade(bars),
		capture: capture("BUY", grossPct, bars, costs),
	};
}

export interface HindsightRow {
	exchange: Exchange;
	symbol: string;
	name: string;
	currency: string;
	window: string;
	sessions: number;
	holdPct: number;
	bestTradePct: number | null;
	buyDate: string | null;
	sellDate: string | null;
	maxDrawdownPct: number;
	currentDrawdownPct: number;
	/** The latest close vs. the running low of the window, % above it. 0 means the latest close is the low. */
	aboveLowPct: number;
}

export const SCAN_SORTS = ["best", "drawdown", "current-drawdown", "hold", "near-low"] as const;
export type ScanSort = (typeof SCAN_SORTS)[number];

/** Rank an exchange's securities by what they did over a window. Needs at least ~60% of the window in stored history. */
export async function hindsightScan(
	db: Database,
	exchange: Exchange,
	options: { sessions?: number; sort?: ScanSort; limit?: number } = {},
): Promise<{ date: string | null; window: number; rows: HindsightRow[] }> {
	const sessions = options.sessions ?? 126;
	const quotes = await db.market.latestQuotes(exchange);
	const date = quotes.reduce<string | null>((max, q) => (max === null || q.date > max ? q.date : max), null);
	const current = quotes.filter((q) => q.date === date);
	const rows = (
		await mapLimit(current, 8, async (q): Promise<HindsightRow | null> => {
			const bars = (await db.market.history(exchange, q.symbol, sessions)).slice(-sessions);
			if (!windowCovered(bars.length, sessions)) return null;
			const best = bestTrade(bars);
			const dd = maxDrawdown(bars);
			const first = bars[0] as PriceBar;
			const last = bars.at(-1) as PriceBar;
			const low = Math.min(...bars.map((b) => b.close));
			return {
				exchange,
				symbol: q.symbol,
				name: q.name,
				currency: q.currency,
				window: `${bars.length} sessions`,
				sessions: bars.length,
				holdPct: round(((last.close - first.close) / first.close) * 100, 2),
				bestTradePct: best?.returnPct ?? null,
				buyDate: best?.buyDate ?? null,
				sellDate: best?.sellDate ?? null,
				maxDrawdownPct: dd.maxPct,
				currentDrawdownPct: dd.currentPct,
				aboveLowPct: low > 0 ? round(((last.close - low) / low) * 100, 2) : 0,
			};
		})
	).filter((r): r is HindsightRow => r !== null);

	const sorters: Record<ScanSort, (a: HindsightRow, b: HindsightRow) => number> = {
		best: (a, b) => (b.bestTradePct ?? -1) - (a.bestTradePct ?? -1),
		drawdown: (a, b) => b.maxDrawdownPct - a.maxDrawdownPct,
		"current-drawdown": (a, b) => b.currentDrawdownPct - a.currentDrawdownPct,
		hold: (a, b) => b.holdPct - a.holdPct,
		"near-low": (a, b) => a.aboveLowPct - b.aboveLowPct,
	};
	rows.sort(sorters[options.sort ?? "best"]);
	return { date, window: sessions, rows: options.limit ? rows.slice(0, options.limit) : rows };
}
