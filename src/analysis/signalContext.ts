/**
 * Running a market's signal rules on stored data: loads the extra data they need (crypto funding, insider purchases)
 * and replays them. Every place that shows a signal goes through here, so they all agree.
 */
import type { Exchange, PriceBar } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import type { MarketEvent } from "../storage/repositories/events.js";
import { type InsiderBuy, type SignalContext, type SignalRule, rulesFor } from "./rules.js";
import { type SignalAnalysis, type SignalOptions, analyzeSignals } from "./signals.js";

/** Insider purchases are stored with `detail` = "insider|trade date|title" (one row per insider, trade and filing day). */
export function insiderDetail(b: { insider: string; traded: string; title: string }): string {
	return `${normalizeName(b.insider)}|${b.traded}|${b.title.replace(/\|/g, "/")}`;
}

/** "Smith, John A." and "SMITH JOHN A" are the same person (SEC and insider sites format names differently). */
export function normalizeName(name: string): string {
	return name
		.toUpperCase()
		.replace(/[^A-Z0-9 ]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function toInsiderBuy(e: MarketEvent): InsiderBuy {
	const [insider = "", , title = ""] = (e.detail ?? "").split("|");
	return { filed: e.date, insider, title, value: e.value };
}

/** The extra data a market's rules need for one security, from `since` (ISO date) on. */
export async function loadContext(
	db: Database,
	exchange: Exchange,
	symbol: string,
	since = "",
): Promise<SignalContext> {
	const needs = new Set(rulesFor(exchange).map((r) => r.needs));
	const context: SignalContext = {};
	if (needs.has("funding")) {
		const rows = await db.events.series(exchange, symbol, "funding", since);
		context.funding = new Map(rows.map((r) => [r.date, r.value]));
	}
	if (needs.has("insiderBuys")) {
		context.insiderBuys = (await db.events.series(exchange, symbol, "insider_buy", since)).map(toInsiderBuy);
	}
	return context;
}

/**
 * The market's rules replayed on `bars` (one security's stored history). With several rules, the first (strongest
 * evidence) that has a current call wins; with none, the main rule's analysis is returned for its track record.
 */
export async function analyzeStored(
	db: Database,
	exchange: Exchange,
	bars: PriceBar[],
	options: Omit<SignalOptions, "rule" | "context"> = {},
): Promise<SignalAnalysis> {
	const all = await analyzeEach(db, exchange, bars, options);
	return (all.find((a) => a.analysis.call) ?? all[0])?.analysis as SignalAnalysis;
}

/** Every rule of the market replayed on `bars`, in priority order. */
export async function analyzeEach(
	db: Database,
	exchange: Exchange,
	bars: PriceBar[],
	options: Omit<SignalOptions, "rule" | "context"> = {},
): Promise<{ rule: SignalRule; analysis: SignalAnalysis }[]> {
	const symbol = bars[0]?.symbol;
	const context = symbol ? await loadContext(db, exchange, symbol, offsetDays(bars[0]?.date, -200)) : {};
	return rulesFor(exchange).map((rule) => ({ rule, analysis: analyzeSignals(bars, { ...options, rule, context }) }));
}

/** Funding before the first bar is needed to rank the first days (a 180-day window). */
function offsetDays(date: string | undefined, days: number): string {
	if (!date) return "";
	return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
