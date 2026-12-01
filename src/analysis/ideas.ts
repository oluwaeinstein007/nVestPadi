/**
 * "What should I look at buying or selling?" — every security in the latest
 * session with an actionable signal, its trade plan and its own track record,
 * ranked so the best-evidenced ideas come first; plus how the same rules have
 * done across the whole market, next to a random entry.
 *
 * Scanning a market replays a few hundred histories, so results are cached
 * until the session's prices change (i.e. until the next sync) or a logged
 * signal is scored (which moves the confidence estimates).
 */
import { isoDate, round } from "../lib/util.js";
import type { Exchange, PriceBar, Quote } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import { type Confidence, type WinCount, estimateConfidence } from "./confidence.js";
import { type EdgeCheck, type EdgeStatus, checkEdge, clusteredEdge } from "./edge.js";
import {
	FACTORS,
	type FactorEvidence,
	type FactorReadings,
	type FactorReport,
	MIN_PER_GROUP,
	type MarketFacts,
	type OutlookNote,
	Z_BAR,
	adjustConfidence,
	buildMarketFacts,
	factorEvidence,
	newsFlags,
	outlookNotes,
	priceReadings,
	replayTrades,
} from "./factors.js";
import { ruleFor } from "./rules.js";
import { analyzeStored } from "./signalContext.js";
import { type BacktestTrade, MIN_TRADES, type Side, type SignalCall, type TrackRecord } from "./signals.js";

export interface SignalIdea {
	exchange: Exchange;
	symbol: string;
	name: string;
	sector: string | null;
	currency: string;
	close: number;
	changePct: number | null;
	date: string;
	call: SignalCall;
	/** Win rate minus the base rate (the market's when the history is short), in points; null without a record. */
	edge: number | null;
	/**
	 * backed: the market's rule has a proven edge for this side, and this security has enough past signals that beat
	 * a random entry. thin: too few past signals to judge. weak: no proven edge, or no better than random here.
	 */
	evidence: "backed" | "thin" | "weak";
	/** Whether the rule behind the call still beats a random entry across the market (see `edge.ts`). */
	marketEdge: EdgeStatus;
	/**
	 * Estimated chance of profit after costs, from this security's record, the market's and live results, plus any
	 * context factor live results have proven to matter (see `adjustment`).
	 */
	confidence: Confidence;
	/** What was read about news, market trend and volume when this signal was looked at. */
	factors: FactorReadings;
	/** Those readings in words, for display. */
	outlook: OutlookNote[];
}

/** The signal rules' record across every security in a market. */
export interface MarketTrack {
	side: Side;
	symbols: number;
	trades: number;
	wins: number;
	/** Profitable after costs. */
	winRate: number | null;
	avgReturnPct: number | null;
	grossWinRate: number | null;
	grossAvgReturnPct: number | null;
	costPct: number | null;
	/** Share of random entries (any session) that moved the signal's way by more than costs. */
	baseRate: number | null;
	baseAvgPct: number | null;
	/**
	 * Whether the rule's trades beat random entries with the same exits by more than chance would explain, with
	 * trades grouped by month (one-sided, 95%): "better", "worse" or "unclear".
	 */
	verdict: "better" | "worse" | "unclear";
	/** The rule's standing: long-run evidence, re-checked on recent history and live results. */
	edge: EdgeCheck;
	rule: { id: string; name: string; summary: string };
}

/** Histories shorter than this give too few past signals to say anything. */
const MIN_BARS = 60;
type PriceFactors = Pick<FactorReadings, "flags" | "volumeRatio" | "uptrendShare" | "ret60" | "medianRet60">;
type BaseIdea = Omit<SignalIdea, "factors" | "outlook">;
type Scan = {
	key: string;
	/** Ideas before context (news, dividends) and live factor evidence are applied. */
	ideas: BaseIdea[];
	summary: { BUY: MarketTrack; SELL: MarketTrack };
	facts: MarketFacts;
	price: Map<string, PriceFactors>;
	/** Which factors live results have shown to matter. */
	evidence: FactorEvidence[];
};
/** Per database, so separate apps (and tests) never share results. */
const caches = new WeakMap<Database, Map<Exchange, Scan>>();

async function scan(db: Database, exchange: Exchange): Promise<Scan> {
	const cache = caches.get(db) ?? new Map<Exchange, Scan>();
	caches.set(db, cache);
	const quotes = await db.market.latestQuotes(exchange);
	const date = quotes.reduce<string | null>((max, q) => (max === null || q.date > max ? q.date : max), null);
	// Mid-session the NGX board lists only stocks that have traded so far today, so take
	// everything quoted in the last week; a stock that hasn't traded can't have a fresh signal.
	const since = date ? isoDate(new Date(new Date(`${date}T00:00:00Z`).getTime() - 7 * 86_400_000)) : "";
	const current = quotes.filter((q) => q.date >= since);
	const rule = ruleFor(exchange);
	const live = await db.signals.outcomes(exchange, rule.id);
	const scored = await db.signals.scoredFactors(exchange, rule.id);
	const key = `${date}|${JSON.stringify(live)}|${current.map((q) => `${q.symbol}:${q.close}`).join(",")}`;
	const hit = cache.get(exchange);
	if (hit?.key === key) return hit;

	const calls: { q: Quote; call: SignalCall; bars: PriceBar[] }[] = [];
	const histories: PriceBar[][] = [];
	const tracks: Record<Side, TrackRecord[]> = { BUY: [], SELL: [] };
	const trades: Record<Side, BacktestTrade[]> = { BUY: [], SELL: [] };
	const random: Record<Side, BacktestTrade[]> = { BUY: [], SELL: [] };
	for (const q of current) {
		const bars = await db.market.history(q.exchange, q.symbol, 730);
		if (bars.length < MIN_BARS) continue;
		histories.push(bars);
		const a = await analyzeStored(db, exchange, bars, { maxTrades: Number.POSITIVE_INFINITY });
		for (const side of ["BUY", "SELL"] as Side[]) {
			tracks[side].push(a.track[side]);
			trades[side].push(...a.trades.filter((t) => t.side === side));
			random[side].push(...a.baseline[side]);
		}
		if (a.call) calls.push({ q, call: a.call, bars });
	}
	const summarySide = (side: Side): MarketTrack => {
		const m = combine(side, tracks[side]);
		const recent = clusteredEdge(trades[side], random[side]);
		const edge = checkEdge(side, rule.evidence[side], recent, { ...live[side], baseRate: m.baseRate });
		const t = recent?.t ?? 0;
		const verdict = t >= 1.645 && (recent?.excessPct ?? 0) > 0 ? "better" : t <= -1.645 ? "worse" : "unclear";
		return { ...m, verdict, edge, rule: { id: rule.id, name: rule.name, summary: rule.summary } };
	};
	const summary = { BUY: summarySide("BUY"), SELL: summarySide("SELL") };
	const facts = buildMarketFacts(histories);
	const price = new Map<string, PriceFactors>();
	for (const { q, call, bars } of calls) {
		const i = bars.findIndex((b) => b.date === call.date);
		price.set(q.symbol, priceReadings(call.side, bars, i < 0 ? bars.length - 1 : i, facts));
	}
	const result: Scan = {
		key,
		ideas: calls.map(({ q, call }) => toIdea(q, call, summary[call.side], live[call.side])).sort(rank),
		summary,
		facts,
		price,
		evidence: factorEvidence(scored, "live"),
	};
	cache.set(exchange, result);
	return result;
}

export async function signalIdeas(
	db: Database,
	exchange: Exchange,
	options: { side?: Side; limit?: number; minWinRate?: number } = {},
): Promise<SignalIdea[]> {
	const s = await scan(db, exchange);
	const wanted = s.ideas
		.filter((i) => !options.side || i.call.side === options.side)
		.filter((i) => options.minWinRate === undefined || (i.call.track.winRate ?? 0) >= options.minWinRate)
		.slice(0, options.limit ?? 50);
	const context = await liveContext(db, exchange);
	return wanted.map((idea) => {
		const readings = readFactors(idea.call.side, s.price.get(idea.symbol), idea.symbol, context);
		return {
			...idea,
			confidence: adjustConfidence(idea.confidence, readings.flags, s.evidence),
			factors: readings,
			outlook: outlookNotes(idea.call.side, readings, s.evidence),
		};
	});
}

/** The parts of the outlook that change between syncs: news tone and upcoming dividends. */
interface LiveContext {
	news: Map<string, { count: number; average: number }>;
	dividends: Map<string, string>;
}

const DIVIDEND_LOOKAHEAD_DAYS = 20;

async function liveContext(db: Database, exchange: Exchange, now = new Date()): Promise<LiveContext> {
	const since = new Date(now.getTime() - NEWS_DAYS * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
	const news = await db.news.toneSince(exchange, since);
	const dividends = new Map<string, string>();
	if (exchange === "NGX") {
		const today = isoDate(now);
		const until = isoDate(new Date(now.getTime() + DIVIDEND_LOOKAHEAD_DAYS * 86_400_000));
		for (const d of await db.disclosures.dividends({ exchange, qualifiedFrom: today, qualifiedTo: until }, 500)) {
			if (d.qualificationDate && !dividends.has(d.symbol)) dividends.set(d.symbol, d.qualificationDate);
		}
	}
	return { news, dividends };
}

const NEWS_DAYS = 7;
const MIN_STORIES = 2;

function readFactors(
	side: Side,
	price: PriceFactors | undefined,
	symbol: string,
	context: LiveContext,
): FactorReadings {
	const tone = context.news.get(symbol);
	const news = tone ? { count: tone.count, score: round(tone.average, 2) } : { count: 0, score: null };
	const dividendDate = context.dividends.get(symbol) ?? null;
	return {
		flags: {
			...(price?.flags ?? {}),
			...newsFlags(side, news, MIN_STORIES),
			dividend_soon: dividendDate !== null,
		},
		volumeRatio: price?.volumeRatio ?? null,
		uptrendShare: price?.uptrendShare ?? null,
		ret60: price?.ret60 ?? null,
		medianRet60: price?.medianRet60 ?? null,
		news,
		dividendDate,
	};
}

export async function signalSummary(
	db: Database,
	exchange: Exchange,
): Promise<{ BUY: MarketTrack; SELL: MarketTrack }> {
	return (await scan(db, exchange)).summary;
}

function toIdea(q: Quote, call: SignalCall, market: MarketTrack, live: WinCount): BaseIdea {
	const t = call.track;
	// A short history has no baseline of its own; judge it against the market's.
	const base = t.baseRate ?? market.baseRate;
	const edge = t.winRate !== null && base !== null ? round(t.winRate - base, 1) : null;
	const confidence = confidenceFor(t, market, live);
	return {
		exchange: q.exchange,
		symbol: q.symbol,
		name: q.name,
		sector: q.sector,
		currency: q.currency,
		close: q.close,
		changePct: q.changePct,
		date: q.date,
		call,
		edge,
		evidence: !backedEdge(market.edge.status)
			? "weak"
			: t.trades < MIN_TRADES
				? "thin"
				: (edge ?? 0) > 0
					? "backed"
					: "weak",
		marketEdge: market.edge.status,
		confidence,
	};
}

/** Statuses under which a rule's calls can be presented as backed by evidence. */
export const backedEdge = (status: EdgeStatus) => status === "proven" || status === "fading";

/** Confidence for one security's call, given its market's record and the live outcomes so far. */
export function confidenceFor(own: TrackRecord, market: MarketTrack, live: WinCount): Confidence {
	return estimateConfidence(
		{ wins: own.wins, trades: own.trades },
		{ wins: market.wins, trades: market.trades },
		live,
		own.baseRate ?? market.baseRate,
	);
}

/** The confidence and context readings for a security's current call (for the security page). */
export async function callOutlook(
	db: Database,
	exchange: Exchange,
	symbol: string,
	call: SignalCall,
	bars: PriceBar[],
): Promise<{ confidence: Confidence; factors: FactorReadings; outlook: OutlookNote[] }> {
	const s = await scan(db, exchange);
	const live = await db.signals.outcomes(exchange, ruleFor(exchange).id);
	const i = bars.findIndex((b) => b.date === call.date);
	const price = s.price.get(symbol) ?? priceReadings(call.side, bars, i < 0 ? bars.length - 1 : i, s.facts);
	const readings = readFactors(call.side, price, symbol, await liveContext(db, exchange));
	const base = confidenceFor(call.track, s.summary[call.side], live[call.side]);
	return {
		confidence: adjustConfidence(base, readings.flags, s.evidence),
		factors: readings,
		outlook: outlookNotes(call.side, readings, s.evidence),
	};
}

const replays = new WeakMap<
	Database,
	Map<Exchange, { key: string; trades: Awaited<ReturnType<typeof replayTrades>> }>
>();

/**
 * Which context factors matter: live results (the only ones that adjust anything) next to a replay of the same
 * rules over stored history (price-based factors only), with the bar a factor has to clear.
 */
export async function factorReport(db: Database, exchange: Exchange): Promise<FactorReport> {
	const s = await scan(db, exchange);
	const live = await db.signals.scoredFactors(exchange, ruleFor(exchange).id);
	const cache = replays.get(db) ?? new Map();
	replays.set(db, cache);
	let hit = cache.get(exchange);
	if (hit?.key !== s.key) {
		const quotes = await db.market.latestQuotes(exchange);
		const histories: PriceBar[][] = [];
		for (const q of quotes) histories.push(await db.market.history(exchange, q.symbol, 730));
		hit = {
			key: s.key,
			trades: await replayTrades(
				histories,
				async (bars) => (await analyzeStored(db, exchange, bars, { maxTrades: Number.POSITIVE_INFINITY })).trades,
				MIN_BARS,
			),
		};
		cache.set(exchange, hit);
	}
	const replayable = FACTORS.filter((f) => f.replayable).map((f) => f.id);
	return {
		exchange,
		rule: ruleFor(exchange).id,
		minPerGroup: MIN_PER_GROUP,
		zBar: Z_BAR,
		live: {
			trades: live.length,
			factors: factorEvidence(live, "live").filter((e) =>
				FACTORS.find((f) => f.id === e.id)?.markets.includes(exchange),
			),
		},
		replay: { trades: hit.trades.length, factors: factorEvidence(hit.trades, "replay", replayable) },
		definitions: FACTORS.filter((f) => f.markets.includes(exchange)).map(
			({ id, label, reading, hypothesis, replayable: r }) => ({
				id,
				label,
				reading,
				hypothesis,
				replayable: r,
			}),
		),
	};
}

/** Trade-weighted results; base rates averaged per security. */
function combine(side: Side, tracks: TrackRecord[]): Omit<MarketTrack, "edge" | "rule"> {
	const trades = tracks.reduce((s, t) => s + t.trades, 0);
	const wins = tracks.reduce((s, t) => s + t.wins, 0);
	const returns = tracks.reduce((s, t) => s + (t.avgReturnPct ?? 0) * t.trades, 0);
	const grossWins = tracks.reduce((s, t) => s + t.grossWins, 0);
	const grossReturns = tracks.reduce((s, t) => s + (t.grossAvgReturnPct ?? 0) * t.trades, 0);
	const base = tracks.filter((t) => t.baseRate !== null);
	const mean = (values: number[]) =>
		values.length ? round(values.reduce((a, b) => a + b, 0) / values.length, 1) : null;
	const baseRate = mean(base.map((t) => t.baseRate as number));
	return {
		side,
		symbols: tracks.length,
		trades,
		wins,
		winRate: trades ? round((wins / trades) * 100, 1) : null,
		avgReturnPct: trades ? round(returns / trades, 2) : null,
		grossWinRate: trades ? round((grossWins / trades) * 100, 1) : null,
		grossAvgReturnPct: trades ? round(grossReturns / trades, 2) : null,
		costPct: tracks[0]?.costPct ?? null,
		baseRate,
		baseAvgPct: mean(base.map((t) => t.baseAvgPct ?? 0)),
		verdict: verdict(wins, trades, baseRate),
	};
}

/** One-sided z-test of `wins / trades` against the random-entry rate (in %). */
export function verdict(wins: number, trades: number, baseRatePct: number | null): MarketTrack["verdict"] {
	if (!trades || baseRatePct === null) return "unclear";
	const p0 = Math.min(0.99, Math.max(0.01, baseRatePct / 100));
	const z = (wins / trades - p0) / Math.sqrt((p0 * (1 - p0)) / trades);
	return z >= 1.645 ? "better" : z <= -1.645 ? "worse" : "unclear";
}

/** Evidence first (enough past trades and better than chance), then strength, then estimated chance of profit. */
function rank(a: BaseIdea, b: BaseIdea): number {
	const tier = (i: BaseIdea) => (i.evidence === "backed" ? 2 : 0) + (i.call.strength === "strong" ? 1 : 0);
	return (
		tier(b) - tier(a) ||
		b.confidence.probability - a.confidence.probability ||
		(b.call.track.winRate ?? -1) - (a.call.track.winRate ?? -1) ||
		b.call.track.trades - a.call.track.trades
	);
}
