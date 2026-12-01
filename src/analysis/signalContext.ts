/**
 * Running a market's signal rule on stored data: picks the rule for the exchange, loads the extra data it needs
 * (crypto funding) and replays it. Every place that shows a signal goes through here, so they all agree.
 */
import type { Exchange, PriceBar } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import { type SignalContext, ruleFor } from "./rules.js";
import { type SignalAnalysis, type SignalOptions, analyzeSignals } from "./signals.js";

/** The extra data a market's rule needs for one security, from `since` (ISO date) on. */
export async function loadContext(
	db: Database,
	exchange: Exchange,
	symbol: string,
	since = "",
): Promise<SignalContext> {
	const rule = ruleFor(exchange);
	if (rule.needs === "funding") {
		const rows = await db.events.series(exchange, symbol, "funding", since);
		return { funding: new Map(rows.map((r) => [r.date, r.value])) };
	}
	return {};
}

/** The market's rule replayed on `bars` (one security's stored history). */
export async function analyzeStored(
	db: Database,
	exchange: Exchange,
	bars: PriceBar[],
	options: Omit<SignalOptions, "rule" | "context"> = {},
): Promise<SignalAnalysis> {
	const symbol = bars[0]?.symbol;
	const context = symbol ? await loadContext(db, exchange, symbol, offsetDays(bars[0]?.date, -200)) : {};
	return analyzeSignals(bars, { ...options, rule: ruleFor(exchange), context });
}

/** Funding before the first bar is needed to rank the first days (a 180-day window). */
function offsetDays(date: string | undefined, days: number): string {
	if (!date) return "";
	return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
