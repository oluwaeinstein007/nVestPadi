import type { Exchange } from "../../markets/types.js";
import type { Database, Param, Row } from "../database.js";
import { placeholders, timestamp } from "../driver.js";

export interface NewsItem {
	id: number;
	url: string;
	title: string;
	source: string;
	market: Exchange;
	snippet: string | null;
	publishedAt: string;
	/** -1 (bad news) to +1 (good news), from the wording. */
	sentiment: number;
	/** Securities the story is about. */
	symbols: { exchange: Exchange; symbol: string }[];
}

export type NewNewsItem = Omit<NewsItem, "id" | "symbols">;

export interface NewsTone {
	/** Stories in the window. */
	count: number;
	/** Their average sentiment, -1 to +1. */
	average: number;
}

export interface NewsFilter {
	market?: Exchange;
	/** Only stories about one of these securities. */
	only?: { exchange: Exchange; symbol: string }[];
	exchange?: Exchange;
	symbol?: string;
	/** Published before this time (paging). */
	before?: string;
	limit?: number;
}

/** News stories and the securities each is about. */
export class NewsRepository {
	constructor(private readonly db: Database) {}

	/**
	 * Store a story (once per URL) and link it to securities. Returns the story's id and whether it was new; links to
	 * further securities are added even for a story already stored.
	 */
	async save(
		item: NewNewsItem & { urlHash: string },
		links: { exchange: Exchange; symbol: string }[],
	): Promise<{ id: number; isNew: boolean }> {
		return this.db.transaction(async () => {
			const inserted = await this.db.get(
				`INSERT INTO news_items (url_hash, url, title, source, market, snippet, published_at, fetched_at, sentiment)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (url_hash) DO NOTHING RETURNING id`,
				[
					item.urlHash,
					item.url,
					item.title,
					item.source,
					item.market,
					item.snippet,
					item.publishedAt,
					timestamp(),
					item.sentiment,
				],
			);
			const id = inserted
				? Number(inserted.id)
				: Number((await this.db.get("SELECT id FROM news_items WHERE url_hash = ?", [item.urlHash]))?.id);
			for (const l of links) {
				await this.db.run(
					`INSERT INTO news_links (news_id, exchange, symbol, published_at) VALUES (?, ?, ?, ?)
					 ON CONFLICT (news_id, exchange, symbol) DO NOTHING`,
					[id, l.exchange, l.symbol, item.publishedAt],
				);
			}
			return { id, isNew: Boolean(inserted) };
		});
	}

	/** Newest stories first. */
	async list(filter: NewsFilter = {}): Promise<NewsItem[]> {
		const where: string[] = [];
		const params: Param[] = [];
		if (filter.market) {
			where.push("n.market = ?");
			params.push(filter.market);
		}
		if (filter.before) {
			where.push("n.published_at < ?");
			params.push(filter.before);
		}
		const link = (clause: string, p: Param[]) => {
			where.push(`n.id IN (SELECT news_id FROM news_links WHERE ${clause})`);
			params.push(...p);
		};
		if (filter.exchange && filter.symbol) link("exchange = ? AND symbol = ?", [filter.exchange, filter.symbol]);
		if (filter.only) {
			if (filter.only.length === 0) return [];
			link(
				filter.only.map(() => "(exchange = ? AND symbol = ?)").join(" OR "),
				filter.only.flatMap((o) => [o.exchange, o.symbol]),
			);
		}
		params.push(Math.min(100, Math.max(1, filter.limit ?? 30)));
		const rows = await this.db.all(
			`SELECT n.* FROM news_items n ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
			 ORDER BY n.published_at DESC, n.id DESC LIMIT ?`,
			params,
		);
		return this.withSymbols(rows);
	}

	private async withSymbols(rows: Row[]): Promise<NewsItem[]> {
		if (rows.length === 0) return [];
		const ids = rows.map((r) => Number(r.id));
		const links = await this.db.all(
			`SELECT news_id, exchange, symbol FROM news_links WHERE news_id IN (${placeholders(ids.length)}) ORDER BY symbol`,
			ids,
		);
		const bySymbols = new Map<number, NewsItem["symbols"]>();
		for (const l of links) {
			const list = bySymbols.get(Number(l.news_id)) ?? [];
			list.push({ exchange: l.exchange as Exchange, symbol: String(l.symbol) });
			bySymbols.set(Number(l.news_id), list);
		}
		return rows.map((r) => ({
			id: Number(r.id),
			url: String(r.url),
			title: String(r.title),
			source: String(r.source),
			market: r.market as Exchange,
			snippet: r.snippet === null ? null : String(r.snippet),
			publishedAt: String(r.published_at),
			sentiment: Number(r.sentiment),
			symbols: bySymbols.get(Number(r.id)) ?? [],
		}));
	}

	/** Story count and average tone per security in a market since `since` (one query, for scoring many at once). */
	async toneSince(exchange: Exchange, since: string, until?: string): Promise<Map<string, NewsTone>> {
		const rows = await this.db.all(
			`SELECT l.symbol, COUNT(*) AS n, AVG(n.sentiment) AS avg
			 FROM news_links l JOIN news_items n ON n.id = l.news_id
			 WHERE l.exchange = ? AND l.published_at >= ? ${until ? "AND l.published_at < ?" : ""}
			 GROUP BY l.symbol`,
			until ? [exchange, since, until] : [exchange, since],
		);
		return new Map(rows.map((r) => [String(r.symbol), { count: Number(r.n), average: Number(r.avg) }]));
	}

	/** Securities on the most watchlists and portfolios, most popular first. */
	async watched(limit: number): Promise<{ exchange: Exchange; symbol: string }[]> {
		const rows = await this.db.all(
			`SELECT exchange, symbol, COUNT(*) AS n FROM
				(SELECT exchange, symbol FROM watchlist UNION ALL SELECT exchange, symbol FROM holdings) t
			 GROUP BY exchange, symbol ORDER BY n DESC, symbol LIMIT ?`,
			[limit],
		);
		return rows.map((r) => ({ exchange: r.exchange as Exchange, symbol: String(r.symbol) }));
	}

	/** The largest securities of a market by market cap (those with none last). */
	async largest(exchange: Exchange, limit: number): Promise<{ exchange: Exchange; symbol: string }[]> {
		const rows = await this.db.all(
			"SELECT symbol FROM securities WHERE exchange = ? ORDER BY COALESCE(market_cap, 0) DESC, symbol LIMIT ?",
			[exchange, limit],
		);
		return rows.map((r) => ({ exchange, symbol: String(r.symbol) }));
	}

	/** One member's watchlist and portfolio securities. */
	async heldBy(userId: number): Promise<{ exchange: Exchange; symbol: string }[]> {
		const rows = await this.db.all(
			`SELECT exchange, symbol FROM watchlist WHERE user_id = ?
			 UNION SELECT exchange, symbol FROM holdings WHERE user_id = ?`,
			[userId, userId],
		);
		return rows.map((r) => ({ exchange: r.exchange as Exchange, symbol: String(r.symbol) }));
	}

	/** The count of stories stored, and the earliest publication date. */
	async stats(): Promise<{ stories: number; linked: number; since: string | null }> {
		const [stories, linked, since] = await Promise.all([
			this.db.count("SELECT COUNT(*) AS n FROM news_items"),
			this.db.count("SELECT COUNT(DISTINCT news_id) AS n FROM news_links"),
			this.db.get("SELECT MIN(published_at) AS m FROM news_items"),
		]);
		return { stories, linked, since: since?.m ? String(since.m) : null };
	}

	/** Remove stories published before `cutoff`. */
	async purge(cutoff: string): Promise<number> {
		return (await this.db.run("DELETE FROM news_items WHERE published_at < ?", [cutoff])).changes;
	}
}
