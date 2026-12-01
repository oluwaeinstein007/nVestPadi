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
import type { Exchange, Quote } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import { type Confidence, type WinCount, estimateConfidence } from "./confidence.js";
import { type EdgeCheck, type EdgeStatus, checkEdge, clusteredEdge } from "./edge.js";
import { type SignalRule, ruleById, ruleFor, rulesFor } from "./rules.js";
import { analyzeEach } from "./signalContext.js";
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
	/** Estimated chance of profit after costs, from this security's record, the market's and live results. */
	confidence: Confidence;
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
type Sides = { BUY: MarketTrack; SELL: MarketTrack };
type Scan = {
	key: string;
	ideas: SignalIdea[];
	/** Per rule id, in the market's priority order. */
	summaries: Map<string, Sides>;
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
	const rules = rulesFor(exchange);
	const live = new Map(
		await Promise.all(rules.map(async (r) => [r.id, await db.signals.outcomes(exchange, r.id)] as const)),
	);
	const events = await db.events.latestDates(exchange, "insider_buy");
	const key = `${date}|${JSON.stringify([...live])}|${JSON.stringify([...events])}|${current.map((q) => `${q.symbol}:${q.close}`).join(",")}`;
	const hit = cache.get(exchange);
	if (hit?.key === key) return hit;

	type Pool = { tracks: TrackRecord[]; trades: BacktestTrade[]; random: BacktestTrade[] };
	const pools = new Map(
		rules.map((r) => [
			r.id,
			{
				BUY: { tracks: [], trades: [], random: [] } as Pool,
				SELL: { tracks: [], trades: [], random: [] } as Pool,
			},
		]),
	);
	const calls: { q: Quote; call: SignalCall }[] = [];
	for (const q of current) {
		const bars = await db.market.history(q.exchange, q.symbol, 730);
		if (bars.length < MIN_BARS) continue;
		const each = await analyzeEach(db, exchange, bars, { maxTrades: Number.POSITIVE_INFINITY });
		for (const { rule, analysis: a } of each) {
			const pool = pools.get(rule.id);
			if (!pool) continue;
			for (const side of ["BUY", "SELL"] as Side[]) {
				pool[side].tracks.push(a.track[side]);
				pool[side].trades.push(...a.trades.filter((t) => t.side === side));
				pool[side].random.push(...a.baseline[side]);
			}
		}
		// One call per security: the first rule (strongest evidence) that has one.
		const call = each.find((e) => e.analysis.call)?.analysis.call;
		if (call) calls.push({ q, call });
	}

	const summaries = new Map<string, Sides>();
	for (const rule of rules) {
		const pool = pools.get(rule.id) as Record<Side, Pool>;
		const outcomes = live.get(rule.id) ?? { BUY: { wins: 0, trades: 0 }, SELL: { wins: 0, trades: 0 } };
		const side = (s: Side): MarketTrack => {
			const m = combine(s, pool[s].tracks);
			const recent = clusteredEdge(pool[s].trades, pool[s].random);
			const edge = checkEdge(s, rule.evidence[s], recent, { ...outcomes[s], baseRate: m.baseRate });
			const t = recent?.t ?? 0;
			const verdict = t >= 1.645 && (recent?.excessPct ?? 0) > 0 ? "better" : t <= -1.645 ? "worse" : "unclear";
			return { ...m, verdict, edge, rule: { id: rule.id, name: rule.name, summary: rule.summary } };
		};
		summaries.set(rule.id, { BUY: side("BUY"), SELL: side("SELL") });
	}
	const main = summaries.get((rules[0] as SignalRule).id) as Sides;
	const result: Scan = {
		key,
		ideas: calls
			.map(({ q, call }) => {
				const rule = ruleById(call.rule ?? "") ?? (rules[0] as SignalRule);
				const market = (summaries.get(rule.id) ?? main)[call.side];
				const outcomes = live.get(rule.id) ?? { BUY: { wins: 0, trades: 0 }, SELL: { wins: 0, trades: 0 } };
				return toIdea(q, call, rule, market, outcomes[call.side]);
			})
			.sort(rank),
		summaries,
	};
	cache.set(exchange, result);
	return result;
}

export async function signalIdeas(
	db: Database,
	exchange: Exchange,
	options: { side?: Side; limit?: number; minWinRate?: number } = {},
): Promise<SignalIdea[]> {
	return (await scan(db, exchange)).ideas
		.filter((i) => !options.side || i.call.side === options.side)
		.filter((i) => options.minWinRate === undefined || (i.call.track.winRate ?? 0) >= options.minWinRate)
		.slice(0, options.limit ?? 50);
}

/** How a market's rule has done across the market (its main rule unless `ruleId` names another of its rules). */
export async function signalSummary(db: Database, exchange: Exchange, ruleId?: string): Promise<Sides> {
	const { summaries } = await scan(db, exchange);
	return summaries.get(ruleId ?? ruleFor(exchange).id) ?? (summaries.get(ruleFor(exchange).id) as Sides);
}

/** Every rule of a market with its record, in priority order. */
export async function signalSummaries(db: Database, exchange: Exchange): Promise<Sides[]> {
	return [...(await scan(db, exchange)).summaries.values()];
}

function toIdea(q: Quote, call: SignalCall, rule: SignalRule, market: MarketTrack, live: WinCount): SignalIdea {
	const t = call.track;
	// A short history has no baseline of its own; judge it against the market's.
	const base = t.baseRate ?? market.baseRate;
	const edge = t.winRate !== null && base !== null ? round(t.winRate - base, 1) : null;
	const confidence = confidenceFor(t, rule, market, live);
	// A pooled rule fires too rarely on one security for its own record to count: the market's evidence decides.
	const evidence = !backedEdge(market.edge.status)
		? "weak"
		: rule.pooled
			? "backed"
			: t.trades < MIN_TRADES
				? "thin"
				: (edge ?? 0) > 0
					? "backed"
					: "weak";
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
		evidence,
		marketEdge: market.edge.status,
		confidence,
	};
}

/** Statuses under which a rule's calls can be presented as backed by evidence. */
export const backedEdge = (status: EdgeStatus) => status === "proven" || status === "fading";

/**
 * Confidence for one security's call, given its rule's record across the market and the live outcomes so far. For
 * a pooled rule the market's own record is short (it fires rarely), so the research record is the starting point.
 */
export function confidenceFor(own: TrackRecord, rule: SignalRule, market: MarketTrack, live: WinCount): Confidence {
	const research = rule.pooled ? rule.evidence[own.side] : null;
	const prior = research
		? { wins: Math.round((research.winRate / 100) * research.trades), trades: research.trades }
		: { wins: market.wins, trades: market.trades };
	return estimateConfidence(
		{ wins: own.wins, trades: own.trades },
		prior,
		live,
		own.baseRate ?? market.baseRate ?? research?.baseRate ?? null,
	);
}

/** The confidence for a security's current call (for the security page). */
export async function callConfidence(db: Database, exchange: Exchange, call: SignalCall): Promise<Confidence> {
	const rule = ruleById(call.rule ?? "") ?? ruleFor(exchange);
	const [summary, live] = await Promise.all([
		signalSummary(db, exchange, rule.id),
		db.signals.outcomes(exchange, rule.id),
	]);
	return confidenceFor(call.track, rule, summary[call.side], live[call.side]);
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
function rank(a: SignalIdea, b: SignalIdea): number {
	const tier = (i: SignalIdea) => (i.evidence === "backed" ? 2 : 0) + (i.call.strength === "strong" ? 1 : 0);
	return (
		tier(b) - tier(a) ||
		b.confidence.probability - a.confidence.probability ||
		(b.call.track.winRate ?? -1) - (a.call.track.winRate ?? -1) ||
		b.call.track.trades - a.call.track.trades
	);
}
