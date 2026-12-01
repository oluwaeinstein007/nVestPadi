import type { Exchange } from "../../markets/types.js";
import type { Database, Param } from "../database.js";
import { slices, valuesList } from "../driver.js";
import { str } from "../rows.js";

/** Kinds of non-price data stored per security and day. */
export type EventKind = "funding" | "insider_buy" | "fx" | "inflation" | "tbill";

export interface MarketEvent {
	exchange: Exchange;
	symbol: string;
	kind: EventKind;
	date: string;
	/** Distinguishes several events of one kind on one day; "" when there's only ever one. */
	detail?: string;
	value: number;
}

/** Data beyond prices: crypto futures funding, insider purchases, and Nigerian FX, inflation and T-bill rates. */
export class EventRepository {
	constructor(private readonly db: Database) {}

	/** Insert or update; with the same key given twice, the last one wins. */
	async upsert(events: MarketEvent[]): Promise<void> {
		// PostgreSQL refuses to update one row twice in a single statement (SQLite allows it), so collapse duplicates
		// first: the same insider purchase often arrives from two sources.
		const unique = [
			...new Map(events.map((e) => [`${e.exchange}|${e.symbol}|${e.kind}|${e.date}|${e.detail ?? ""}`, e])).values(),
		];
		if (!unique.length) return;
		await this.db.transaction(async () => {
			for (const batch of slices(unique, 100)) {
				await this.db.run(
					`INSERT INTO market_events (exchange, symbol, kind, date, detail, value) VALUES ${valuesList(batch.length, 6)}
					 ON CONFLICT (exchange, symbol, kind, date, detail) DO UPDATE SET value = excluded.value`,
					batch.flatMap((e): Param[] => [e.exchange, e.symbol, e.kind, e.date, e.detail ?? "", e.value]),
				);
			}
		});
	}

	/** One security's events of a kind, oldest first, optionally from `since` (ISO date) on. */
	async series(exchange: Exchange, symbol: string, kind: EventKind, since = ""): Promise<MarketEvent[]> {
		const rows = await this.db.all(
			`SELECT date, detail, value FROM market_events
			 WHERE exchange = ? AND symbol = ? AND kind = ? AND date >= ? ORDER BY date, detail`,
			[exchange, symbol, kind, since],
		);
		return rows.map((r) => ({
			exchange,
			symbol,
			kind,
			date: String(r.date),
			detail: String(r.detail ?? ""),
			value: Number(r.value),
		}));
	}

	/** The latest date stored for each symbol of a market and kind. */
	async latestDates(exchange: Exchange, kind: EventKind): Promise<Map<string, string>> {
		const rows = await this.db.all(
			"SELECT symbol, MAX(date) AS d FROM market_events WHERE exchange = ? AND kind = ? GROUP BY symbol",
			[exchange, kind],
		);
		return new Map(rows.map((r) => [String(r.symbol), str(r.d) ?? ""]));
	}
}
