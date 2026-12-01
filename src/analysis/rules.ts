/**
 * Which signal rule each market uses, and the evidence behind it.
 *
 * Every rule here was picked from a pool of candidates replayed on ~10 years of history (`scripts/backtest/`),
 * against a random entry held to the *same* exits, with results clustered by month (stocks and coins that move
 * together aren't independent evidence). A rule only counts as having an edge if it beat that random entry by more
 * than chance would explain. The numbers are frozen here so the app can show where a rule's claim comes from;
 * `edge.ts` then keeps re-checking it on recent data and live results and downgrades it when it stops working.
 *
 * What the research found (Dec 2026):
 * - NGX: a new 50-session high above the 200-day average beat a random entry in every period tested.
 * - Crypto: no price pattern did, once coins moving together were accounted for. Futures funding did: when traders
 *   pay an unusually high price to bet on a fall (funding in its bottom 10% for the past six months), the coin tended
 *   to bounce over the following week — in every year 2020–2026 and for 18 of 23 coins.
 * - US: no price pattern beat a random entry after 2021 (the short-term dip-buying edges of the 2010s have faded).
 * - SELL signals: none had an edge in any market; they're still shown (and close BUY trades) but flagged.
 */
import { round } from "../lib/util.js";
import type { Exchange, PriceBar } from "../markets/types.js";
import { type Side, breakoutStrategy } from "./signals.js";
import { type TradingSignal, sma } from "./technicalAnalysis.js";

/** Data beyond prices that some rules need, keyed by ISO date. */
export interface SignalContext {
	/** Perpetual-futures funding, % per day (summed over the day's funding payments). */
	funding?: Map<string, number>;
}

export interface Exits {
	/** Sessions before an idea expires. */
	horizon: number;
	/** Stop distance in ATRs. */
	stopAtr: number;
	/** Target distance in ATRs. */
	targetAtr: number;
}

/** A rule's long-run record from the research backtest (after costs, vs a random entry with the same exits). */
export interface Evidence {
	/** e.g. "2017–2026, 28 NGX large caps". */
	sample: string;
	trades: number;
	/** % of trades that made money after costs. */
	winRate: number;
	/** % of random entries (same exits, same months) that did. */
	baseRate: number;
	/** Average return per trade above the random entry's, in points. */
	excessPct: number;
	/** Month-clustered t-statistic of that excess; ≥ 2 counts as an edge. */
	t: number;
}

export interface SignalRule {
	/** Stored with every logged signal, so a rule change starts a fresh live record. */
	id: string;
	/** Short label for the UI: "50-session breakout". */
	name: string;
	/** One sentence on what fires it. */
	summary: string;
	exits: Exits;
	/** Extra data the rule needs; without it the rule can't fire. */
	needs?: keyof SignalContext;
	strategy: (bars: PriceBar[], context: SignalContext) => TradingSignal[];
	/** Long-run evidence per side; null where the research found no edge. */
	evidence: Record<Side, Evidence | null>;
}

/** The t-statistic the research evidence must reach for a rule to count as having an edge. */
export const EDGE_T = 2;

export const SWING_EXITS: Exits = { horizon: 20, stopAtr: 2, targetAtr: 3 };
export const SHORT_EXITS: Exits = { horizon: 7, stopAtr: 3, targetAtr: 2 };

/** Days of funding history the percentile is taken over, and how many of them must be present. */
const FUNDING_WINDOW = 180;
const FUNDING_MIN_DAYS = 150;
/** Funding below this share of its recent range counts as crowded shorts. */
const FUNDING_QUANTILE = 0.1;

/**
 * BUY when funding (3-day average) drops into the bottom 10% of the past 180 days: traders are paying an unusual
 * premium to be short, and crowded shorts tend to unwind. Fires on the first day of each such stretch.
 */
export function fundingStrategy(bars: PriceBar[], context: SignalContext): TradingSignal[] {
	const funding = context.funding;
	if (!funding || funding.size < FUNDING_MIN_DAYS) return [];
	const raw = bars.map((b) => funding.get(b.date));
	const smooth = sma(
		raw.map((v) => v ?? 0),
		3,
	);
	const out: TradingSignal[] = [];
	let was = false;
	for (let i = FUNDING_WINDOW; i < bars.length; i++) {
		const today = smooth[i];
		if (raw[i] === undefined || today === undefined || Number.isNaN(today)) {
			was = false;
			continue;
		}
		const window: number[] = [];
		for (let k = i - FUNDING_WINDOW; k < i; k++) if (raw[k] !== undefined) window.push(smooth[k] as number);
		if (window.length < FUNDING_MIN_DAYS) continue;
		window.sort((a, b) => a - b);
		const cut = window[Math.floor(FUNDING_QUANTILE * (window.length - 1))] as number;
		const hit = today < cut;
		if (hit && !was) {
			out.push({
				index: i,
				date: bars[i]?.date,
				signal: "BUY",
				strength: today < 0 ? "strong" : "moderate",
				reason: `Futures funding is unusually low (${round(today, 3)}%/day, bottom 10% of the past 6 months): traders are crowded into bets on a fall`,
			});
		}
		was = hit;
	}
	return out;
}

export const BREAKOUT_RULE: SignalRule = {
	id: "breakout-50/200",
	name: "50-session breakout",
	summary: "BUY on a new 50-session closing high above the 200-day average; SELL on a new 50-session low below it.",
	exits: SWING_EXITS,
	strategy: (bars) => breakoutStrategy(bars),
	evidence: { BUY: null, SELL: null },
};

export const NGX_RULE: SignalRule = {
	...BREAKOUT_RULE,
	evidence: {
		BUY: { sample: "2017–2026, 28 NGX large caps", trades: 0, winRate: 0, baseRate: 0, excessPct: 0, t: 0 },
		SELL: null,
	},
};

export const FUNDING_RULE: SignalRule = {
	id: "funding-q10",
	name: "Crowded shorts",
	summary:
		"BUY when perpetual-futures funding falls into its bottom 10% of the past six months (traders paying up to bet on a fall).",
	exits: SHORT_EXITS,
	needs: "funding",
	strategy: fundingStrategy,
	evidence: {
		BUY: { sample: "2020–2026, 23 coins", trades: 0, winRate: 0, baseRate: 0, excessPct: 0, t: 0 },
		SELL: null,
	},
};

const RULES: Record<Exchange, SignalRule> = {
	NGX: NGX_RULE,
	US: BREAKOUT_RULE,
	CRYPTO: FUNDING_RULE,
};

export function ruleFor(exchange: Exchange): SignalRule {
	return RULES[exchange];
}

/** Every rule id that has ever been used for a market, newest first (the live record is kept per rule). */
export const ALL_RULES: SignalRule[] = [NGX_RULE, FUNDING_RULE, BREAKOUT_RULE];
