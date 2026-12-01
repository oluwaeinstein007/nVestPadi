/**
 * The edge check: does a market's signal rule still beat a random entry?
 *
 * A rule starts with the long-run evidence it was chosen on (`rules.ts`). The app then keeps testing it on the
 * history it holds and on the live record of signals it has logged and scored. The status follows the evidence:
 *
 * - proven: the long-run research showed an edge, and nothing recent contradicts it;
 * - promising: the full record falls short, but the most recent years of it show a clear edge — said plainly, and
 *   not presented as backed;
 * - fading: recent results are below a random entry (but not yet clearly so) — shown as a warning;
 * - suspended: recent or live results are clearly worse than a random entry — calls are still logged (so the rule
 *   can earn its way back) but no longer presented as backed;
 * - unproven: the research never found an edge for this rule and side.
 *
 * "Clearly" means a month-clustered t-statistic: trades are compared with random entries made in the same month,
 * the gaps are averaged per month, and the months (not the trades) are the independent observations. Thirty stocks
 * breaking out in the same rally are one piece of evidence, not thirty.
 *
 * Nothing here re-tunes the rule. Fitting thresholds to a couple of years of data finds patterns in noise; the
 * research showed a selector that switched rules on recent results did no better than chance. What adapts is how
 * much the app claims.
 */
import { round } from "../lib/util.js";
import { EDGE_T, type Evidence } from "./rules.js";
import type { BacktestTrade, Side } from "./signals.js";

export interface EdgeStat {
	trades: number;
	/** Calendar months with at least one trade (the independent observations). */
	months: number;
	/** % of trades that made money after costs. */
	winRate: number;
	/** % of random entries in the same months that did. */
	baseRate: number;
	/** Average return per trade above the random entries of the same month, in points. */
	excessPct: number;
	/** Month-clustered t-statistic of that excess (null with under 3 months). */
	t: number | null;
}

export type EdgeStatus = "proven" | "fading" | "promising" | "suspended" | "unproven";

export interface EdgeCheck {
	side: Side;
	status: EdgeStatus;
	/** Plain-language reason for the status. */
	note: string;
	evidence: Evidence | null;
	/** The rule replayed on the history the app holds. */
	recent: EdgeStat | null;
	/** Logged signals that have played out. */
	live: { wins: number; trades: number; baseRate: number | null } | null;
}

type Trade = Pick<BacktestTrade, "entryDate" | "netReturnPct" | "exitReason">;

/** Below this many live outcomes, the live record can't overrule the backtest. */
export const MIN_LIVE = 20;
/** At or below this clustered t, recent results count as clearly worse than random. */
const SUSPEND_T = -2;
/** At or below this, they count as fading. */
const FADE_T = -1;

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Pool closed trades and same-exit random entries (any number of securities) into a month-clustered comparison. */
export function clusteredEdge(trades: Trade[], random: Trade[]): EdgeStat | null {
	const closed = trades.filter((t) => t.exitReason !== "open");
	const base = new Map<string, number[]>();
	for (const t of random) {
		if (t.exitReason === "open") continue;
		const m = t.entryDate.slice(0, 7);
		base.set(m, [...(base.get(m) ?? []), t.netReturnPct]);
	}
	const byMonth = new Map<string, number[]>();
	let wins = 0;
	let baseWins = 0;
	let n = 0;
	for (const t of closed) {
		const b = base.get(t.entryDate.slice(0, 7));
		if (!b?.length) continue;
		n++;
		if (t.netReturnPct > 0) wins++;
		baseWins += b.filter((x) => x > 0).length / b.length;
		const m = t.entryDate.slice(0, 7);
		byMonth.set(m, [...(byMonth.get(m) ?? []), t.netReturnPct - mean(b)]);
	}
	if (n === 0) return null;
	const ex = [...byMonth.values()].map(mean);
	const mu = mean(ex);
	const sd = ex.length > 1 ? Math.sqrt(ex.reduce((a, x) => a + (x - mu) ** 2, 0) / (ex.length - 1)) : 0;
	return {
		trades: n,
		months: ex.length,
		winRate: round((wins / n) * 100, 1),
		baseRate: round((baseWins / n) * 100, 1),
		excessPct: round(mu, 2),
		t: ex.length >= 3 && sd > 0 ? round(mu / (sd / Math.sqrt(ex.length)), 1) : null,
	};
}

/** One-sided z of a live win count against the random-entry rate (%). */
function liveZ(wins: number, trades: number, baseRatePct: number): number {
	const p0 = Math.min(0.99, Math.max(0.01, baseRatePct / 100));
	return (wins / trades - p0) / Math.sqrt((p0 * (1 - p0)) / trades);
}

const signed = (x: number) => `${x >= 0 ? "+" : ""}${x}%`;
const record = (e: Pick<Evidence, "winRate" | "baseRate" | "excessPct">) =>
	`${e.winRate}% vs ${e.baseRate}% made money after costs, ${signed(e.excessPct)} a trade`;

export function checkEdge(
	side: Side,
	evidence: Evidence | null,
	recent: EdgeStat | null,
	live: EdgeCheck["live"],
): EdgeCheck {
	const base = { side, evidence, recent, live };
	const random = `a random ${side === "BUY" ? "entry" : "exit"}`;
	const proven = evidence !== null && evidence.t >= EDGE_T;
	const promising = !proven && evidence !== null && evidence.excessPct > 0 && (evidence.recent?.t ?? 0) >= EDGE_T;
	if (!evidence || (!proven && !promising)) {
		return {
			...base,
			status: "unproven",
			note:
				evidence && evidence.t <= -EDGE_T
					? `In our tests these ${side} signals did worse than ${random} (${evidence.sample}: ${record(evidence)}). Treat them as information, not an edge.`
					: `No ${side} rule has beaten ${random} in this market in our tests, so treat these signals as information, not an edge.`,
		};
	}
	const liveBad =
		live !== null &&
		live.trades >= MIN_LIVE &&
		live.baseRate !== null &&
		liveZ(live.wins, live.trades, live.baseRate) <= -1.645;
	if (liveBad || (recent?.t ?? 0) <= SUSPEND_T) {
		return {
			...base,
			status: "suspended",
			note: liveBad
				? `Live results have been clearly worse than ${random} (${live?.wins} of ${live?.trades} made money vs ${live?.baseRate}% expected by chance), so these signals are no longer presented as backed until they recover.`
				: `Over the recent history this rule has done clearly worse than ${random} (${recent?.excessPct}% a trade), so its signals are no longer presented as backed until it recovers.`,
		};
	}
	if (promising) {
		const r = evidence.recent as NonNullable<Evidence["recent"]>;
		return {
			...base,
			status: "promising",
			note: `Beat ${random} over ${r.sample} (${record(r)}), but not clearly over the full record (${evidence.sample}), so it isn't proven yet.`,
		};
	}
	if (recent && recent.excessPct < 0 && (recent.t ?? 0) <= FADE_T) {
		return {
			...base,
			status: "fading",
			note: `The long-run edge holds, but recently this rule has trailed ${random} (${recent.excessPct}% a trade over ${recent.months} months). Watch it.`,
		};
	}
	return {
		...base,
		status: "proven",
		note: `Beat ${random} over ${evidence.sample} (${record(evidence)}), and recent results don't contradict it.`,
	};
}

const LABELS: Record<EdgeStatus, string> = {
	proven: "Proven edge",
	fading: "Edge fading",
	promising: "Promising, not proven",
	suspended: "Edge suspended",
	unproven: "No proven edge",
};

/** "Proven edge: beat a random entry over …" — the status and its reason, for text channels. */
export function describeEdge(e: EdgeCheck): string {
	return `${LABELS[e.status]}: ${e.note}`;
}
