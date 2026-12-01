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
 * - Crypto: no price pattern did; breakouts did clearly worse. Futures funding came closest: when traders pay an
 *   unusual premium to bet on a fall (funding in its bottom 10% of the past six months), coins beat a random entry
 *   clearly from 2022 on (t 3.5), but not over the full 2020–2026 record (t 1.2) — "promising", not proven.
 * - US: no price pattern beat a random entry after 2021 (the short-term dip-buying edges of the 2010s have faded),
 *   and breakouts did worse than random.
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
	/** The same for the most recent stretch, when it tells a different story from the full record. */
	recent?: Omit<Evidence, "recent">;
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

/** The breakout rule with no market's evidence attached (tests, research). */
export const BREAKOUT_RULE: SignalRule = {
	id: "breakout-50/200",
	name: "50-session breakout",
	summary: "BUY on a new 50-session closing high above the 200-day average; SELL on a new 50-session low below it.",
	exits: SWING_EXITS,
	strategy: (bars) => breakoutStrategy(bars),
	evidence: { BUY: null, SELL: null },
};

// Evidence: `scripts/backtest/evidence.ts` on daily history to Nov 2026 (NGX: afx; US and crypto: Yahoo; funding:
// Binance), after each market's default trading costs.
export const NGX_RULE: SignalRule = {
	...BREAKOUT_RULE,
	evidence: {
		BUY: {
			sample: "2017–2026, 28 NGX large caps",
			trades: 1095,
			winRate: 53.2,
			baseRate: 47.5,
			excessPct: 0.74,
			t: 2.1,
		},
		SELL: {
			sample: "2017–2026, 28 NGX large caps",
			trades: 649,
			winRate: 36.5,
			baseRate: 42.3,
			excessPct: -0.75,
			t: -2.3,
		},
	},
};

/** US stocks: no rule beat a random entry after 2021, so the breakout stays as information only. */
export const US_RULE: SignalRule = {
	...BREAKOUT_RULE,
	evidence: {
		BUY: {
			sample: "2017–2026, 36 large US stocks and ETFs",
			trades: 1769,
			winRate: 47.1,
			baseRate: 50.6,
			excessPct: -0.86,
			t: -4.1,
		},
		SELL: {
			sample: "2017–2026, 36 large US stocks and ETFs",
			trades: 984,
			winRate: 38.1,
			baseRate: 41.7,
			excessPct: -0.63,
			t: -2.6,
		},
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
		BUY: {
			sample: "2020–2026, 23 coins",
			trades: 1270,
			winRate: 44.8,
			baseRate: 40.9,
			excessPct: 0.99,
			t: 1.2,
			recent: { sample: "2022–2026, 23 coins", trades: 1079, winRate: 44, baseRate: 40.3, excessPct: 1.43, t: 3.5 },
		},
		SELL: null,
	},
};

const RULES: Record<Exchange, SignalRule> = {
	NGX: NGX_RULE,
	US: US_RULE,
	CRYPTO: FUNDING_RULE,
};

export function ruleFor(exchange: Exchange): SignalRule {
	return RULES[exchange];
}

/** Every rule id that has ever been used for a market, newest first (the live record is kept per rule). */
export const ALL_RULES: SignalRule[] = [NGX_RULE, US_RULE, FUNDING_RULE];
