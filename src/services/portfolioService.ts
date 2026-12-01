/**
 * Portfolio tracking: positions with average cost, valued at the latest close.
 * Totals are per currency — NGN and USD positions are never summed together.
 */
import { costsFor } from "../analysis/costs.js";
import { type Drawdown, type VsIdeal, maxDrawdown, vsIdeal, windowSessions } from "../analysis/hindsight.js";
import { analyzeStored } from "../analysis/signalContext.js";
import type { AppMode } from "../config.js";
import { NotFoundError, PlanLimitError, ValidationError } from "../lib/errors.js";
import { isoDate, round } from "../lib/util.js";
import { FX_SYMBOL } from "../markets/ngMacro.js";
import type { Exchange, PriceBar } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import type { Holding } from "../storage/repositories/holdings.js";
import type { User } from "../storage/repositories/users.js";
import { MIN_HISTORY, type MarketService } from "./marketService.js";
import { limitsFor } from "./plans.js";

export interface Position extends Holding {
	name: string;
	currency: string;
	price: number | null;
	priceDate: string | null;
	changePct: number | null;
	cost: number;
	value: number | null;
	pnl: number | null;
	pnlPct: number | null;
	/** Today's gain/loss from the latest session's move. */
	dayPnl: number | null;
	/** Share of the portfolio's value in this currency, in %. */
	weightPct: number | null;
	/** The current BUY/SELL call on this holding, if any (a SELL = consider selling or trimming). */
	signal: PositionSignal | null;
	/** The last year of prices set against what this position paid: null without enough history. */
	hindsight: PositionHindsight | null;
}

export interface PositionHindsight {
	/** The position's cost and today's price against the best buy-then-sell of the last year. */
	vsIdeal: VsIdeal;
	drawdown: Drawdown;
}

/** A year of bars: 252 sessions, or 365 days for crypto. */
const yearBars = (exchange: Exchange) => windowSessions(exchange, "1Y") as number;

export interface PositionSignal {
	side: "BUY" | "SELL";
	strength: "strong" | "moderate";
	date: string;
	reason: string;
	stop: number | null;
	target: number | null;
	winRate: number | null;
	trades: number;
}

export interface PortfolioTotals {
	currency: string;
	value: number;
	cost: number;
	pnl: number;
	pnlPct: number | null;
	dayPnl: number;
	positions: number;
	/**
	 * Fall from the portfolio's best day to its worst since, over the last year, valuing today's holdings at each
	 * day's closes (what these positions would have done, not the user's own history). Null with under a month of data.
	 */
	drawdown: Drawdown | null;
	/** The value in the other currency (naira ↔ dollars) at the latest USD/NGN rate, when one is stored. */
	converted: { currency: string; value: number; rate: number; date: string } | null;
}

export interface Portfolio {
	positions: Position[];
	totals: PortfolioTotals[];
}

function validate(quantity: number, avgCost: number) {
	if (!Number.isFinite(quantity) || quantity <= 0) throw new ValidationError("Quantity must be greater than 0.");
	if (!Number.isFinite(avgCost) || avgCost < 0) throw new ValidationError("Cost per unit can't be negative.");
}

export class PortfolioService {
	constructor(
		private readonly db: Database,
		private readonly market: MarketService,
		private readonly mode: AppMode,
	) {}

	async get(user: User): Promise<Portfolio> {
		const holdings = await this.db.holdings.list(user.id);
		const histories = new Map<number, PriceBar[]>();
		const positions: Position[] = await Promise.all(
			holdings.map(async (h) => {
				const bars = await this.db.market.history(h.exchange, h.symbol, 730);
				histories.set(h.id, bars);
				const quote = await this.db.market.latestQuote(h.exchange, h.symbol);
				const security = quote ?? (await this.db.market.getSecurity(h.exchange, h.symbol));
				const cost = round(h.quantity * h.avgCost, 2);
				const value = quote ? round(h.quantity * quote.close, 2) : null;
				const pnl = value === null ? null : round(value - cost, 2);
				return {
					...h,
					name: security?.name ?? h.symbol,
					currency: security?.currency ?? "",
					price: quote?.close ?? null,
					priceDate: quote?.date ?? null,
					changePct: quote?.changePct ?? null,
					cost,
					value,
					pnl,
					pnlPct: pnl !== null && cost > 0 ? round((pnl / cost) * 100, 2) : null,
					dayPnl: quote?.change != null ? round(h.quantity * quote.change, 2) : null,
					weightPct: null,
					signal: await this.signal(h.exchange, bars),
					hindsight: hindsightFor(h.exchange, bars, h.avgCost, quote?.close ?? null),
				};
			}),
		);

		const totals = new Map<string, PortfolioTotals>();
		for (const p of positions) {
			const t = totals.get(p.currency) ?? {
				currency: p.currency,
				value: 0,
				cost: 0,
				pnl: 0,
				pnlPct: null,
				dayPnl: 0,
				positions: 0,
				drawdown: null,
				converted: null,
			};
			t.value += p.value ?? p.cost;
			t.cost += p.cost;
			t.pnl += p.pnl ?? 0;
			t.dayPnl += p.dayPnl ?? 0;
			t.positions++;
			totals.set(p.currency, t);
		}
		for (const t of totals.values()) {
			t.value = round(t.value, 2);
			t.cost = round(t.cost, 2);
			t.pnl = round(t.pnl, 2);
			t.dayPnl = round(t.dayPnl, 2);
			t.pnlPct = t.cost > 0 ? round((t.pnl / t.cost) * 100, 2) : null;
		}
		// The latest USD/NGN rate from the last fortnight (see MacroService); older is too stale to quote.
		const fx = (
			await this.db.events.series("NGX", FX_SYMBOL, "fx", isoDate(new Date(Date.now() - 14 * 86_400_000)))
		).at(-1);
		for (const t of totals.values()) {
			t.converted =
				fx && (t.currency === "NGN" || t.currency === "USD")
					? {
							currency: t.currency === "NGN" ? "USD" : "NGN",
							value: round(t.currency === "NGN" ? t.value / fx.value : t.value * fx.value, 2),
							rate: fx.value,
							date: fx.date,
						}
					: null;
			t.drawdown = portfolioDrawdown(
				positions
					.filter((p) => p.currency === t.currency)
					.map((p) => ({ quantity: p.quantity, bars: (histories.get(p.id) ?? []).slice(-yearBars(p.exchange)) })),
			);
		}
		for (const p of positions) {
			const total = totals.get(p.currency)?.value ?? 0;
			p.weightPct = total > 0 ? round(((p.value ?? p.cost) / total) * 100, 1) : null;
		}
		positions.sort((a, b) => (b.value ?? b.cost) - (a.value ?? a.cost));
		return { positions, totals: [...totals.values()] };
	}

	private async signal(exchange: Exchange, bars: PriceBar[]): Promise<PositionSignal | null> {
		if (bars.length < MIN_HISTORY) return null;
		const { call } = await analyzeStored(this.db, exchange, bars);
		if (!call) return null;
		return {
			side: call.side,
			strength: call.strength,
			date: call.date,
			reason: call.reason,
			stop: call.plan?.stop ?? null,
			target: call.plan?.target ?? null,
			winRate: call.track.winRate,
			trades: call.track.trades,
		};
	}

	/** Record a buy. Buying more of a held security averages the cost. */
	async add(
		user: User,
		input: { symbol: string; exchange?: Exchange; quantity: number; avgCost: number; note?: string },
	): Promise<Holding> {
		validate(input.quantity, input.avgCost);
		const target = await this.market.track(input.symbol, input.exchange);
		const existing = await this.db.holdings.find(user.id, target.exchange, target.symbol);
		if (existing) {
			const quantity = existing.quantity + input.quantity;
			const avgCost = (existing.quantity * existing.avgCost + input.quantity * input.avgCost) / quantity;
			return (await this.db.holdings.update(user.id, existing.id, {
				quantity: round(quantity, 8),
				avgCost: round(avgCost, 6),
				note: input.note,
			})) as Holding;
		}
		const { holdings } = limitsFor(user, this.mode);
		if ((await this.db.holdings.count(user.id)) >= holdings) {
			throw new PlanLimitError(`Your plan tracks up to ${holdings} positions. Remove one or upgrade to Pro.`);
		}
		return this.db.holdings.insert(user.id, {
			...target,
			quantity: input.quantity,
			avgCost: input.avgCost,
			note: input.note,
		});
	}

	async update(
		user: User,
		id: number,
		input: { quantity: number; avgCost: number; note?: string | null },
	): Promise<Holding> {
		validate(input.quantity, input.avgCost);
		const updated = await this.db.holdings.update(user.id, id, input);
		if (!updated) throw new NotFoundError("Position not found");
		return updated;
	}

	async remove(user: User, id: number): Promise<void> {
		if (!(await this.db.holdings.delete(user.id, id))) throw new NotFoundError("Position not found");
	}
}

function hindsightFor(
	exchange: Exchange,
	allBars: PriceBar[],
	avgCost: number,
	price: number | null,
): PositionHindsight | null {
	const bars = allBars.slice(-yearBars(exchange));
	if (bars.length < 30 || price === null) return null;
	const ideal = vsIdeal(bars, avgCost, price, costsFor(exchange));
	return ideal ? { vsIdeal: ideal, drawdown: maxDrawdown(bars) } : null;
}

/**
 * Today's holdings valued at each past day's closes, then the worst fall from a high. A position with no price yet on
 * a day is carried at its earliest known close, and one that has stopped trading at its last close.
 */
export function portfolioDrawdown(legs: { quantity: number; bars: PriceBar[] }[]): Drawdown | null {
	const held = legs.filter((l) => l.bars.length);
	if (!held.length) return null;
	const dates = [...new Set(held.flatMap((l) => l.bars.map((b) => b.date)))].sort();
	if (dates.length < 20) return null;
	const cursors = held.map(() => 0);
	const series = dates.map((date) => {
		let value = 0;
		for (const [i, leg] of held.entries()) {
			let at = cursors[i] as number;
			while (at + 1 < leg.bars.length && (leg.bars[at + 1] as PriceBar).date <= date) at++;
			cursors[i] = at;
			value += leg.quantity * (leg.bars[at] as PriceBar).close;
		}
		return { date, close: value };
	});
	return maxDrawdown(series);
}
