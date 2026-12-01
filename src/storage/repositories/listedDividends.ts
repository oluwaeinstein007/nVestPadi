import type { ListedDividend } from "../../markets/payouts.js";
import type { Exchange } from "../../markets/types.js";
import type { Database, Param, Row } from "../database.js";
import { slices, valuesList } from "../driver.js";
import { str } from "../rows.js";

export interface StoredDividend extends ListedDividend {
	exchange: Exchange;
}

/** Dividends with an ex-dividend date (US stocks), from Nasdaq's calendar and Yahoo's history. */
export class ListedDividendRepository {
	constructor(private readonly db: Database) {}

	/**
	 * Insert or refresh. Nasdaq's rows carry more (record and payment dates) than Yahoo's history, so a later row
	 * without a field never blanks one already stored.
	 */
	async upsert(exchange: Exchange, rows: ListedDividend[]): Promise<void> {
		// PostgreSQL refuses to update one row twice in a single statement, so collapse repeats first.
		const unique = [...new Map(rows.map((d) => [`${d.symbol}|${d.exDate}`, d])).values()];
		if (!unique.length) return;
		await this.db.transaction(async () => {
			for (const batch of slices(unique, 60)) {
				await this.db.run(
					`INSERT INTO listed_dividends (exchange, symbol, ex_date, amount, currency, kind, record_date, payment_date,
						declared_date, annual_amount)
					 VALUES ${valuesList(batch.length, 10)}
					 ON CONFLICT (exchange, symbol, ex_date) DO UPDATE SET
						amount = excluded.amount, currency = excluded.currency, kind = excluded.kind,
						record_date = COALESCE(excluded.record_date, listed_dividends.record_date),
						payment_date = COALESCE(excluded.payment_date, listed_dividends.payment_date),
						declared_date = COALESCE(excluded.declared_date, listed_dividends.declared_date),
						annual_amount = COALESCE(excluded.annual_amount, listed_dividends.annual_amount)`,
					batch.flatMap((d): Param[] => [
						exchange,
						d.symbol,
						d.exDate,
						d.amount,
						d.currency,
						d.kind,
						d.recordDate,
						d.paymentDate,
						d.declaredDate,
						d.annualAmount,
					]),
				);
			}
		});
	}

	/** Dividends going ex on or after `from` (all of them, or one symbol's), soonest first. */
	async from(exchange: Exchange, from: string, symbol?: string): Promise<StoredDividend[]> {
		const rows = await this.db.all(
			`SELECT * FROM listed_dividends WHERE exchange = ? AND ex_date >= ? ${symbol ? "AND symbol = ?" : ""}
			 ORDER BY ex_date, symbol`,
			symbol ? [exchange, from, symbol] : [exchange, from],
		);
		return rows.map(toStored);
	}

	/** One symbol's dividends, newest first. */
	async forSymbol(exchange: Exchange, symbol: string, limit = 40): Promise<StoredDividend[]> {
		const rows = await this.db.all(
			"SELECT * FROM listed_dividends WHERE exchange = ? AND symbol = ? ORDER BY ex_date DESC LIMIT ?",
			[exchange, symbol, limit],
		);
		return rows.map(toStored);
	}
}

function toStored(r: Row): StoredDividend {
	return {
		exchange: r.exchange as Exchange,
		symbol: String(r.symbol),
		exDate: String(r.ex_date),
		amount: Number(r.amount),
		currency: String(r.currency),
		kind: String(r.kind),
		recordDate: str(r.record_date),
		paymentDate: str(r.payment_date),
		declaredDate: str(r.declared_date),
		annualAmount: r.annual_amount === null || r.annual_amount === undefined ? null : Number(r.annual_amount),
	};
}
