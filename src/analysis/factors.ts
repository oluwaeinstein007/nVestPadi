/**
 * Does anything beyond the price signal improve the odds? News tone, volume, the market's trend and a stock's
 * strength against it are all plausible, and none of them is assumed to work.
 *
 * Every factor is stated up front as a yes/no reading taken *when the signal fires*, relative to the trade's side
 * (a BUY with the market's trend, a SELL against it, headlines that agree with the call…). Then the outcomes are
 * split by it: how often did signals with the factor make money after costs, against those without? A factor only
 * counts as "helps" or "hurts" once both groups are big enough and the gap is larger than luck would explain.
 *
 * Two sources of evidence, kept apart:
 * - **replay**: the same rules run over stored price history. Possible for price-based factors only; there is no
 *   archive of past news to replay. It tells us what is worth watching, but it is hindsight over data the rules were
 *   chosen on, so it never changes a number users see.
 * - **live**: signals the app logged (with their factor readings frozen at that moment) and later scored. This is the
 *   only evidence that adjusts displayed confidence, and only for a factor that clears the bar.
 *
 * Until a factor clears the bar its reading is shown as context and labelled unproven.
 */
import { round } from "../lib/util.js";
import type { Exchange, PriceBar } from "../markets/types.js";
import { type Confidence, applyAdjustment } from "./confidence.js";
import { TONE_THRESHOLD } from "./sentiment.js";
import type { BacktestTrade, Side } from "./signals.js";
import { sma } from "./technicalAnalysis.js";

export type FactorId =
	| "volume_surge"
	| "with_market"
	| "relative_strength"
	| "news_agrees"
	| "news_conflicts"
	| "dividend_soon";

export interface FactorDef {
	id: FactorId;
	label: string;
	/** The yes/no reading, in plain words. */
	reading: string;
	/** What we expect, stated before looking at results. */
	hypothesis: string;
	/** Can be replayed over price history (news and dividends can't). */
	replayable: boolean;
	/** Markets it applies to. */
	markets: readonly Exchange[];
}

export const FACTORS: FactorDef[] = [
	{
		id: "volume_surge",
		label: "Heavy volume",
		reading: "Volume on the signal day was at least 1.5× its 20-day average.",
		hypothesis: "A move on heavy volume has more behind it, so it should follow through more often.",
		replayable: true,
		markets: ["NGX", "US", "CRYPTO"],
	},
	{
		id: "with_market",
		label: "With the market's trend",
		reading:
			"For a BUY: at least half the market's stocks were above their 50-day average. For a SELL: fewer than half were.",
		hypothesis: "Trading with the market's tide should beat trading against it.",
		replayable: true,
		markets: ["NGX", "US", "CRYPTO"],
	},
	{
		id: "relative_strength",
		label: "Leader (or laggard for a SELL)",
		reading:
			"For a BUY: the stock's 60-session return was at least the market's median. For a SELL: at most the median.",
		hypothesis: "Stocks already outperforming the market tend to keep doing so over weeks.",
		replayable: true,
		markets: ["NGX", "US", "CRYPTO"],
	},
	{
		id: "news_agrees",
		label: "Headlines agree",
		reading: `The last 7 days' stories (at least 2) lean the same way as the signal: positive for a BUY, negative for a SELL (average tone beyond ±${TONE_THRESHOLD}).`,
		hypothesis: "News pointing the same way as the price move should add to it.",
		replayable: false,
		markets: ["NGX", "US", "CRYPTO"],
	},
	{
		id: "news_conflicts",
		label: "Headlines disagree",
		reading: "The last 7 days' stories (at least 2) lean the opposite way to the signal.",
		hypothesis: "A breakout against the news flow may be fragile.",
		replayable: false,
		markets: ["NGX", "US", "CRYPTO"],
	},
	{
		id: "dividend_soon",
		label: "Dividend qualification soon",
		reading: "A dividend's qualification date falls within the next 20 days.",
		hypothesis: "Buying ahead of a payout draws income buyers.",
		replayable: false,
		markets: ["NGX"],
	},
];

export const factorDef = (id: string): FactorDef | undefined => FACTORS.find((f) => f.id === id);

/** A reading of one factor: true/false, or null when it couldn't be read (too little data). */
export type Flags = Partial<Record<FactorId, boolean | null>>;

/** Everything read when a signal fired, stored with it. */
export interface FactorReadings {
	flags: Flags;
	/** Raw numbers behind the flags, for display. */
	volumeRatio: number | null;
	/** Share of the market's stocks above their 50-day average (0–1). */
	uptrendShare: number | null;
	/** The stock's 60-session return, and the market's median, in %. */
	ret60: number | null;
	medianRet60: number | null;
	news: { count: number; score: number | null } | null;
	dividendDate: string | null;
}

export const VOLUME_SURGE = 1.5;
const BREADTH_MA = 50;
const RET_SESSIONS = 60;
/** Fewer securities than this on a date make the market's trend and median meaningless. */
const MIN_BREADTH_SYMBOLS = 10;

/** Per-date market readings: how broad the uptrend is and what a typical 60-session return was. */
export interface MarketFacts {
	byDate: Map<string, { uptrendShare: number; medianRet60: number | null; symbols: number }>;
}

const median = (values: number[]): number | null => {
	if (values.length === 0) return null;
	const v = [...values].sort((a, b) => a - b);
	const mid = Math.floor(v.length / 2);
	return v.length % 2 ? (v[mid] as number) : ((v[mid - 1] as number) + (v[mid] as number)) / 2;
};

/** Market-wide readings for every date, from the securities' histories. */
export function buildMarketFacts(histories: PriceBar[][]): MarketFacts {
	const above = new Map<string, { up: number; total: number; rets: number[] }>();
	for (const bars of histories) {
		const closes = bars.map((b) => b.close);
		const avg = sma(closes, BREADTH_MA);
		bars.forEach((b, i) => {
			const a = avg[i];
			const slot = above.get(b.date) ?? { up: 0, total: 0, rets: [] };
			if (a !== undefined && !Number.isNaN(a)) {
				slot.total++;
				if (b.close > a) slot.up++;
			}
			const back = closes[i - RET_SESSIONS];
			if (back !== undefined && back > 0) slot.rets.push((b.close / back - 1) * 100);
			above.set(b.date, slot);
		});
	}
	const byDate: MarketFacts["byDate"] = new Map();
	for (const [date, s] of above) {
		if (s.total < MIN_BREADTH_SYMBOLS) continue;
		byDate.set(date, {
			uptrendShare: s.up / s.total,
			medianRet60: s.rets.length >= MIN_BREADTH_SYMBOLS ? median(s.rets) : null,
			symbols: s.total,
		});
	}
	return { byDate };
}

/** Volume on bar `i` against the average of the 20 sessions before it. Null without volume data. */
export function volumeRatio(bars: PriceBar[], i: number): number | null {
	const v = bars[i]?.volume;
	if (!v || i < 20) return null;
	const prior = bars.slice(i - 20, i).map((b) => b.volume ?? 0);
	const avg = prior.reduce((a, b) => a + b, 0) / 20;
	return avg > 0 ? v / avg : null;
}

/** The stock's 60-session return (%) at bar `i`. */
export function ret60(bars: PriceBar[], i: number): number | null {
	const back = bars[i - RET_SESSIONS]?.close;
	const now = bars[i]?.close;
	return back && now && back > 0 ? (now / back - 1) * 100 : null;
}

/** The price-based readings at bar `i` of one security, relative to the trade's side. */
export function priceReadings(
	side: Side,
	bars: PriceBar[],
	i: number,
	facts: MarketFacts,
): Pick<FactorReadings, "flags" | "volumeRatio" | "uptrendShare" | "ret60" | "medianRet60"> {
	const vr = volumeRatio(bars, i);
	const market = facts.byDate.get(bars[i]?.date ?? "");
	const r = ret60(bars, i);
	const flags: Flags = {
		volume_surge: vr === null ? null : vr >= VOLUME_SURGE,
		with_market: market ? (side === "BUY" ? market.uptrendShare >= 0.5 : market.uptrendShare < 0.5) : null,
		relative_strength:
			r === null || market?.medianRet60 == null
				? null
				: side === "BUY"
					? r >= market.medianRet60
					: r <= market.medianRet60,
	};
	return {
		flags,
		volumeRatio: vr === null ? null : round(vr, 2),
		uptrendShare: market ? round(market.uptrendShare, 3) : null,
		ret60: r === null ? null : round(r, 1),
		medianRet60: market?.medianRet60 == null ? null : round(market.medianRet60, 1),
	};
}

/** Whether news tone agrees or conflicts with a trade's side. Both false for mixed or thin coverage. */
export function newsFlags(side: Side, news: { count: number; score: number | null } | null, minStories: number) {
	if (!news || news.count < minStories || news.score === null) return { news_agrees: false, news_conflicts: false };
	const lean = news.score >= TONE_THRESHOLD ? "BUY" : news.score <= -TONE_THRESHOLD ? "SELL" : null;
	return { news_agrees: lean === side, news_conflicts: lean !== null && lean !== side };
}

// ---------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------

export interface Group {
	trades: number;
	wins: number;
	/** % that made money after costs. */
	winRate: number | null;
}

export type EvidenceStatus = "helps" | "hurts" | "no-clear-effect" | "collecting";

export interface FactorEvidence {
	id: FactorId;
	label: string;
	hypothesis: string;
	source: "live" | "replay";
	withFactor: Group;
	without: Group;
	/** Win rate with the factor minus without, in points. */
	liftPts: number | null;
	/** Two-proportion z-score of that gap. */
	z: number | null;
	status: EvidenceStatus;
}

/** Trades needed on each side of a factor before judging it. */
export const MIN_PER_GROUP = 30;
/**
 * |z| needed to call a gap real. 2.6 is about a 1% chance of seeing a gap this size by luck alone, stricter than the
 * usual 5% because several factors are tested at once.
 */
export const Z_BAR = 2.6;
/** An adjustment takes this share of the measured gap (a gap measured on few trades overstates the truth). */
export const ADJUSTMENT_SHARE = 0.5;
/** No single factor, and no combination, moves a displayed chance by more than this many points. */
export const MAX_FACTOR_POINTS = 6;
export const MAX_TOTAL_POINTS = 10;

const group = (rows: { win: boolean }[]): Group => {
	const wins = rows.filter((r) => r.win).length;
	return { trades: rows.length, wins, winRate: rows.length ? round((wins / rows.length) * 100, 1) : null };
};

/** Gap between two win rates and its z-score (pooled two-proportion test). */
export function compareGroups(a: Group, b: Group): { liftPts: number; z: number } | null {
	if (a.trades === 0 || b.trades === 0) return null;
	const pa = a.wins / a.trades;
	const pb = b.wins / b.trades;
	const pooled = (a.wins + b.wins) / (a.trades + b.trades);
	const se = Math.sqrt(pooled * (1 - pooled) * (1 / a.trades + 1 / b.trades));
	return { liftPts: round((pa - pb) * 100, 1), z: se > 0 ? round((pa - pb) / se, 2) : 0 };
}

export interface ScoredTrade {
	flags: Flags;
	/** Profit after costs. */
	win: boolean;
}

/** Split scored trades by each factor in `ids` and judge the gap. Trades where a factor couldn't be read are left out of it. */
export function factorEvidence(
	trades: ScoredTrade[],
	source: FactorEvidence["source"],
	ids: readonly FactorId[] = FACTORS.map((f) => f.id),
): FactorEvidence[] {
	const out: FactorEvidence[] = [];
	for (const id of ids) {
		const def = factorDef(id) as FactorDef;
		const known = trades.filter((t) => typeof t.flags[id] === "boolean");
		const withFactor = group(known.filter((t) => t.flags[id] === true));
		const without = group(known.filter((t) => t.flags[id] === false));
		const gap = compareGroups(withFactor, without);
		const enough = withFactor.trades >= MIN_PER_GROUP && without.trades >= MIN_PER_GROUP;
		const status: EvidenceStatus =
			!enough || !gap ? "collecting" : gap.z >= Z_BAR ? "helps" : gap.z <= -Z_BAR ? "hurts" : "no-clear-effect";
		out.push({
			id,
			label: def.label,
			hypothesis: def.hypothesis,
			source,
			withFactor,
			without,
			liftPts: gap?.liftPts ?? null,
			z: gap?.z ?? null,
			status,
		});
	}
	return out;
}

/** Percentage points to add to a signal's chance of profit given its flags and the live evidence. */
export function adjustmentFor(
	flags: Flags,
	live: FactorEvidence[],
): { points: number; applied: { id: FactorId; label: string; points: number }[] } {
	const applied: { id: FactorId; label: string; points: number }[] = [];
	for (const e of live) {
		if (flags[e.id] !== true || e.liftPts === null) continue;
		if (e.status !== "helps" && e.status !== "hurts") continue;
		const points = Math.max(-MAX_FACTOR_POINTS, Math.min(MAX_FACTOR_POINTS, round(e.liftPts * ADJUSTMENT_SHARE, 1)));
		applied.push({ id: e.id, label: e.label, points });
	}
	const total = applied.reduce((s, a) => s + a.points, 0);
	return { points: Math.max(-MAX_TOTAL_POINTS, Math.min(MAX_TOTAL_POINTS, round(total, 1))), applied };
}

/** `confidence` with the proven context factors applied (unchanged when none apply). */
export function adjustConfidence(c: Confidence, flags: Flags, live: FactorEvidence[]): Confidence {
	const { points, applied } = adjustmentFor(flags, live);
	return applied.length ? applyAdjustment(c, points, applied) : c;
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

/**
 * Every signal the rules would have fired in these histories, scored after costs, with the price-based factors read
 * at the signal date. `histories` should be one market's securities.
 */
export async function replayTrades(
	histories: PriceBar[][],
	/** Runs the market's rule over one security's history and returns every trade it would have made. */
	analyze: (bars: PriceBar[]) => Promise<BacktestTrade[]>,
	minBars = 60,
): Promise<ScoredTrade[]> {
	const usable = histories.filter((h) => h.length >= minBars);
	const facts = buildMarketFacts(usable);
	const out: ScoredTrade[] = [];
	for (const bars of usable) {
		const index = new Map(bars.map((b, i) => [b.date, i]));
		for (const t of await analyze(bars)) {
			const i = index.get(t.signalDate);
			if (i === undefined || t.exitReason === "open") continue;
			out.push({ flags: priceReadings(t.side, bars, i, facts).flags, win: t.netReturnPct > 0 });
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// What a signal's readings say, in words
// ---------------------------------------------------------------------------

export interface OutlookNote {
	id: FactorId;
	label: string;
	/** Which way it leans for this trade. */
	lean: "supports" | "cautions" | "info";
	text: string;
	/** What live results have shown about this factor so far; null while still collecting or unclear. */
	proven: "helps" | "hurts" | null;
}

const pct0 = (v: number) => `${Math.round(v * 100)}%`;

/** Plain-language notes for the readings taken with a signal. Only factors that could be read appear. */
export function outlookNotes(side: Side, r: FactorReadings, live: FactorEvidence[]): OutlookNote[] {
	const proven = (id: FactorId): OutlookNote["proven"] => {
		const e = live.find((x) => x.id === id);
		return e?.status === "helps" || e?.status === "hurts" ? e.status : null;
	};
	const notes: OutlookNote[] = [];
	const add = (id: FactorId, lean: OutlookNote["lean"], text: string) =>
		notes.push({ id, label: factorDef(id)?.label ?? id, lean, text, proven: proven(id) });
	const f = r.flags;
	if (f.volume_surge === true) add("volume_surge", "supports", `Volume was ${r.volumeRatio}× its 20-day average.`);
	if (f.with_market !== undefined && f.with_market !== null && r.uptrendShare !== null) {
		const share = `${pct0(r.uptrendShare)} of stocks are above their 50-day average`;
		add(
			"with_market",
			f.with_market ? "supports" : "cautions",
			f.with_market
				? `${side === "BUY" ? "With" : "Against a rising"} the market: ${share}.`
				: `${side === "BUY" ? "Against the market's trend" : "Against a weak market"}: ${share}.`,
		);
	}
	if (f.relative_strength !== undefined && f.relative_strength !== null && r.ret60 !== null && r.medianRet60 !== null) {
		const word =
			side === "BUY" ? (f.relative_strength ? "ahead of" : "behind") : f.relative_strength ? "behind" : "ahead of";
		add(
			"relative_strength",
			f.relative_strength ? "supports" : "cautions",
			`${r.ret60 < 0 ? "Down" : "Up"} ${Math.abs(r.ret60)}% over 60 sessions, ${word} the market's median of ${r.medianRet60 > 0 ? "+" : ""}${r.medianRet60}%.`,
		);
	}
	if (r.news && r.news.count > 0 && r.news.score !== null) {
		const tone = `${r.news.count} ${r.news.count === 1 ? "story" : "stories"} this week, average tone ${r.news.score > 0 ? "+" : ""}${r.news.score}`;
		if (f.news_agrees) add("news_agrees", "supports", `Headlines lean the same way: ${tone}.`);
		else if (f.news_conflicts) add("news_conflicts", "cautions", `Headlines lean the other way: ${tone}.`);
		else add("news_agrees", "info", `Headlines are mixed or too few to lean either way: ${tone}.`);
	}
	if (f.dividend_soon === true && r.dividendDate) {
		add("dividend_soon", "info", `A dividend's qualification date is ${r.dividendDate}.`);
	}
	return notes;
}

export interface FactorReport {
	exchange: Exchange;
	rule: string;
	minPerGroup: number;
	zBar: number;
	live: { trades: number; factors: FactorEvidence[] };
	replay: { trades: number; factors: FactorEvidence[] };
	/** The factors' definitions, so a page can state each one's reading and hypothesis. */
	definitions: Pick<FactorDef, "id" | "label" | "reading" | "hypothesis" | "replayable">[];
}
