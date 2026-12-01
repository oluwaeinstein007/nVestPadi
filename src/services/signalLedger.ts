import { netReturnPct } from "../analysis/costs.js";
import { type Capture, capture } from "../analysis/hindsight.js";
/**
 * The live track record: every signal the app shows is logged the first time it's seen, then scored as it plays
 * out, with the same exits as the backtest (`findExit`) and the same trading costs. Unlike the backtest, nothing here
 * can be fitted after the fact:
 *
 * - the stop, target and estimated chance of profit are stored as they were shown;
 * - the trade enters at the open of the session *after* the one it was seen in, so a signal noticed late (or
 *   mid-session, before the close confirmed it) is scored from when users could actually have acted on it;
 * - signals that later disappear (an intraday breakout that faded by the close) stay in the record;
 * - closed rows are never changed again.
 *
 * Scoring also checks the confidence estimates: a well-calibrated "60%" should come true about 60% of the time.
 */
import { signalIdeas, verdict } from "../analysis/ideas.js";
import { ruleById, ruleFor, rulesFor } from "../analysis/rules.js";
import { type Side, findExit, movePct } from "../analysis/signals.js";
import { isoDate, round } from "../lib/util.js";
import { isMarketOpen } from "../markets/hours.js";
import { EXCHANGES, type Exchange, type PriceBar } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import { firstBreakAfter } from "../storage/repositories/market.js";
import type { LoggedSignal, SignalProgress } from "../storage/repositories/signalLog.js";

export interface LedgerUpdate {
	exchange: Exchange;
	logged: number;
	closed: number;
}

export interface LiveRecord {
	side: Side;
	/** Logged signals, including ones not yet entered or closed. */
	signals: number;
	open: number;
	/** Closed (scored) signals. */
	trades: number;
	/** Profitable after costs. */
	wins: number;
	winRate: number | null;
	avgNetReturnPct: number | null;
	grossWinRate: number | null;
	avgReturnPct: number | null;
	/** Average chance of profit a random entry had when these signals were logged (after costs). */
	baseRate: number | null;
	verdict: "better" | "worse" | "unclear";
	/**
	 * Share of the best available move these trades took, pooled: what they made after costs ÷ what the best single
	 * buy-then-sell in the same stretch would have made. Hindsight, so a ceiling to compare against, not a target.
	 */
	capturePct: number | null;
	/** Closed trades behind `capturePct` (those whose stretch had a profitable move to capture). */
	captureTrades: number;
}

export type ScoredSignal = LoggedSignal & { capture: Capture | null };

export interface CalibrationBucket {
	label: string;
	/** Closed signals whose estimate fell in this range. */
	trades: number;
	/** Average estimated chance (%) at the time. */
	predicted: number | null;
	/** Share that actually made money after costs (%). */
	actual: number | null;
}

export interface TrackRecordReport {
	/** Each market's current rules, main rule first (a rule change starts a fresh record). */
	rules: Record<string, { id: string; name: string }[]>;
	since: string | null;
	/** One entry per market and current rule that has logged signals, in the market's priority order. */
	exchanges: { exchange: Exchange; rule: { id: string; name: string }; BUY: LiveRecord; SELL: LiveRecord }[];
	calibration: {
		buckets: CalibrationBucket[];
		/** Mean squared error of the estimates (0 = perfect, 0.25 = always saying 50%). */
		brier: number | null;
		/** Same score for always predicting the random-entry rate; the estimates should beat it. */
		baselineBrier: number | null;
	};
	recent: ScoredSignal[];
}

const BUCKETS: [number, number, string][] = [
	[0, 45, "under 45%"],
	[45, 55, "45–55%"],
	[55, 65, "55–65%"],
	[65, 101, "65% and up"],
];

export class SignalLedger {
	constructor(private readonly db: Database) {}

	/** After a sync: score what can be scored, then log any signal not seen before. */
	async update(exchange: Exchange, now = new Date()): Promise<LedgerUpdate> {
		const closed = await this.resolve(exchange, now);
		const logged = await this.record(exchange);
		return { exchange, logged, closed };
	}

	/** Log every current call that isn't in the ledger yet. Returns how many were new. */
	async record(exchange: Exchange): Promise<number> {
		const ideas = await signalIdeas(this.db, exchange, { limit: 1000 });
		let added = 0;
		for (const i of ideas) {
			const plan = i.call.plan;
			if (!plan) continue;
			const t = i.call.track;
			const isNew = await this.db.signals.insert({
				exchange,
				symbol: i.symbol,
				side: i.call.side,
				rule: i.call.rule ?? ruleFor(exchange).id,
				strength: i.call.strength,
				reason: i.call.reason,
				evidence: i.evidence,
				signalDate: i.call.date,
				seenDate: i.date,
				refPrice: plan.entry,
				stop: plan.stop,
				target: plan.target,
				horizon: plan.horizon,
				costPct: t.costPct,
				probability: i.confidence.probability,
				probLow: i.confidence.low,
				probHigh: i.confidence.high,
				confidence: i.confidence.level,
				baseRate: i.confidence.baseRate,
				pastTrades: t.trades,
				pastWinRate: t.winRate,
				factors: i.factors,
			});
			if (isNew) added++;
		}
		return added;
	}

	/**
	 * Bring every unscored signal up to date with the latest prices. Returns how many closed. While the market is open,
	 * today's bar is still forming, so only finished sessions are scored (a closed row can't be corrected later).
	 */
	async resolve(exchange: Exchange, now = new Date()): Promise<number> {
		let closed = 0;
		const today = isoDate(now);
		const open = isMarketOpen(exchange, now);
		for (const s of await this.db.signals.unresolved(exchange)) {
			// As stored: a logged entry must never move. After a price break (missed split) the stop and target are on the
			// old basis, so a signal seen before it is only scored on the bars before it.
			const raw = await this.db.market.history(exchange, s.symbol, 730, { raw: true });
			const brk = firstBreakAfter(raw, s.seenDate);
			const history = brk > 0 ? raw.slice(0, brk) : raw;
			const bars = open && history.at(-1)?.date === today ? history.slice(0, -1) : history;
			const p = score(s, bars);
			if (!p) continue;
			await this.db.signals.progress(s.id, p);
			if (p.status === "closed") closed++;
		}
		return closed;
	}

	async report(options: { exchange?: Exchange; recent?: number } = {}): Promise<TrackRecordReport> {
		const all = (await this.db.signals.list({ exchange: options.exchange })).filter((s) =>
			rulesFor(s.exchange).some((r) => r.id === s.rule),
		);
		const exchanges = [...new Set(all.map((s) => s.exchange))].sort();
		const closed = all.filter((s) => s.status === "closed" && s.netReturnPct !== null);
		const captures = await this.captures(closed);
		const scored = (list: LoggedSignal[]): ScoredSignal[] =>
			list.map((s) => ({ ...s, capture: captures.get(s.id) ?? null }));
		return {
			rules: Object.fromEntries(EXCHANGES.map((e) => [e, rulesFor(e).map((r) => ({ id: r.id, name: r.name }))])),
			since: all.reduce<string | null>((min, s) => (min === null || s.loggedAt < min ? s.loggedAt : min), null),
			exchanges: exchanges.flatMap((exchange) =>
				rulesFor(exchange)
					.map((rule) => ({ rule, mine: all.filter((s) => s.exchange === exchange && s.rule === rule.id) }))
					.filter(({ mine }) => mine.length > 0)
					.map(({ rule, mine }) => ({
						exchange,
						rule: { id: rule.id, name: rule.name },
						BUY: live("BUY", mine, captures),
						SELL: live("SELL", mine, captures),
					})),
			),
			calibration: calibrate(closed),
			recent: scored(all.slice(0, options.recent ?? 50)),
		};
	}

	/** For each closed signal, how much of the best move over the stretch it was open the trade took. */
	private async captures(closed: LoggedSignal[]): Promise<Map<number, Capture>> {
		const out = new Map<number, Capture>();
		const histories = new Map<string, PriceBar[]>();
		for (const s of closed) {
			if (!s.entryDate || !s.exitDate || s.returnPct === null) continue;
			const key = `${s.exchange}:${s.symbol}`;
			let bars = histories.get(key);
			if (!bars) {
				bars = await this.db.market.history(s.exchange, s.symbol, 730, { raw: true });
				histories.set(key, bars);
			}
			const stretch = bars.filter((b) => b.date >= (s.entryDate as string) && b.date <= (s.exitDate as string));
			const c = capture(s.side, s.returnPct, stretch, { buyPct: s.costPct, sellPct: 0 });
			if (c) out.set(s.id, c);
		}
		return out;
	}
}

/**
 * Where a logged signal stands given the history now stored: still waiting for its entry session, open (marked to
 * the latest close) or closed. Null when nothing has changed that can be stored.
 */
export function score(s: LoggedSignal, bars: PriceBar[]): SignalProgress | null {
	const entryIdx = bars.findIndex((b) => b.date > s.seenDate);
	if (entryIdx < 0) return null;
	const entryBar = bars[entryIdx] as PriceBar;
	const entryPrice = entryBar.open ?? entryBar.close;
	if (!(entryPrice > 0)) return null;

	// The same rule's opposite signals close the trade, exactly as in the backtest. Rules that need data beyond
	// prices only ever fire one way, so they have none.
	const rule = ruleById(s.rule);
	const opposite = new Set(
		(rule && !rule.needs ? rule.strategy(bars, {}) : [])
			.filter((g) => g.strength !== "weak" && g.signal !== "HOLD" && g.signal !== s.side)
			.map((g) => g.index),
	);
	const exit = findExit(s.side, bars, entryIdx, s, s.horizon, (j) => opposite.has(j));
	const at = exit ? exit.idx : bars.length - 1;
	const price = exit ? exit.price : (bars[at] as PriceBar).close;
	const gross = movePct(s.side, entryPrice, price);
	// Costs as a round trip, the way they were stated when the signal was logged.
	const net = netReturnPct(gross, { buyPct: s.costPct, sellPct: 0 });
	return {
		status: exit ? "closed" : "open",
		entryDate: entryBar.date,
		entryPrice: round(entryPrice, 6),
		exitDate: exit ? (bars[at] as PriceBar).date : null,
		exitPrice: exit ? round(price, 6) : null,
		exitReason: exit?.reason ?? null,
		lastDate: (bars[at] as PriceBar).date,
		lastPrice: round(price, 6),
		returnPct: round(gross, 2),
		netReturnPct: round(net, 2),
		sessions: at - entryIdx + 1,
	};
}

function live(side: Side, all: LoggedSignal[], captures: Map<number, Capture>): LiveRecord {
	const mine = all.filter((s) => s.side === side);
	const closed = mine.filter((s) => s.status === "closed" && s.netReturnPct !== null);
	const wins = closed.filter((s) => (s.netReturnPct as number) > 0).length;
	const grossWins = closed.filter((s) => (s.returnPct ?? 0) > 0).length;
	const mean = (values: number[], digits: number) =>
		values.length ? round(values.reduce((a, b) => a + b, 0) / values.length, digits) : null;
	const bases = closed.filter((s) => s.baseRate !== null).map((s) => s.baseRate as number);
	const baseRate = mean(bases, 1);
	const captured = closed.map((s) => captures.get(s.id)).filter((c): c is Capture => c !== undefined);
	const bestTotal = captured.reduce((a, c) => a + c.bestPct, 0);
	return {
		side,
		signals: mine.length,
		open: mine.filter((s) => s.status === "open").length,
		trades: closed.length,
		wins,
		winRate: closed.length ? round((wins / closed.length) * 100, 1) : null,
		avgNetReturnPct: mean(
			closed.map((s) => s.netReturnPct as number),
			2,
		),
		grossWinRate: closed.length ? round((grossWins / closed.length) * 100, 1) : null,
		avgReturnPct: mean(
			closed.map((s) => s.returnPct ?? 0),
			2,
		),
		baseRate,
		verdict: verdict(wins, closed.length, baseRate),
		capturePct: bestTotal > 0 ? round((captured.reduce((a, c) => a + c.madePct, 0) / bestTotal) * 100, 0) : null,
		captureTrades: captured.length,
	};
}

function calibrate(closed: LoggedSignal[]): TrackRecordReport["calibration"] {
	const rated = closed.filter((s) => s.probability !== null);
	const won = (s: LoggedSignal) => ((s.netReturnPct as number) > 0 ? 1 : 0);
	const buckets = BUCKETS.map(([lo, hi, label]) => {
		const inside = rated.filter((s) => (s.probability as number) >= lo && (s.probability as number) < hi);
		const n = inside.length;
		return {
			label,
			trades: n,
			predicted: n ? round(inside.reduce((a, s) => a + (s.probability as number), 0) / n, 1) : null,
			actual: n ? round((inside.reduce((a, s) => a + won(s), 0) / n) * 100, 1) : null,
		};
	});
	const brier = (pick: (s: LoggedSignal) => number | null) => {
		const scored = rated.filter((s) => pick(s) !== null);
		if (!scored.length) return null;
		const sum = scored.reduce((a, s) => a + ((pick(s) as number) / 100 - won(s)) ** 2, 0);
		return round(sum / scored.length, 3);
	};
	return {
		buckets,
		brier: brier((s) => s.probability),
		baselineBrier: brier((s) => s.baseRate),
	};
}
