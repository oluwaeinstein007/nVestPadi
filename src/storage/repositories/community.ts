import type { Exchange } from "../../markets/types.js";
import type { Database, Param, Row } from "../database.js";
import { timestamp } from "../driver.js";
import { str } from "../rows.js";

export type Stance = "bullish" | "bearish" | "neutral";
export const STANCES: readonly Stance[] = ["bullish", "bearish", "neutral"];
export type ReportKind = "post" | "comment";

/** A post as stored, with its author's account name (the service turns that into a public display name). */
export interface PostRow {
	id: number;
	userId: number;
	authorName: string;
	exchange: Exchange;
	symbol: string;
	stance: Stance;
	body: string;
	createdAt: string;
	/** Set while a post is hidden pending review. */
	hiddenAt: string | null;
	likes: number;
	comments: number;
	/** The viewer has liked it. */
	liked: boolean;
}

export interface CommentRow {
	id: number;
	postId: number;
	userId: number;
	authorName: string;
	body: string;
	createdAt: string;
	hiddenAt: string | null;
}

export interface PostFilter {
	exchange?: Exchange;
	symbol?: string;
	userId?: number;
	/** `recent`: newest first. `top`: most liked and discussed in the last 7 days. */
	sort?: "recent" | "top";
	/** Only posts older than this id (recent only), for paging. */
	before?: number;
	limit?: number;
	/** Include posts hidden pending review (admins). */
	includeHidden?: boolean;
}

export interface Mood {
	bullish: number;
	bearish: number;
	neutral: number;
}

export interface TrendingSymbol {
	exchange: Exchange;
	symbol: string;
	name: string | null;
	posts: number;
	comments: number;
	bullish: number;
	bearish: number;
}

export interface ReportedItem {
	kind: ReportKind;
	id: number;
	postId: number;
	authorName: string;
	body: string;
	createdAt: string;
	hidden: boolean;
	reports: number;
	reasons: string[];
	exchange: Exchange;
	symbol: string;
}

const WEEK_MS = 7 * 86_400_000;
// Written out wherever they're needed: PostgreSQL doesn't allow a select alias inside an ORDER BY expression.
const LIKES = "(SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id)";
const COMMENTS = "(SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id AND c.hidden_at IS NULL)";
const REPORT_TABLES = { post: "posts", comment: "comments" } as const;

/** Posts, comments, likes and reports. */
export class CommunityRepository {
	constructor(private readonly db: Database) {}

	async createPost(p: {
		userId: number;
		exchange: Exchange;
		symbol: string;
		stance: Stance;
		body: string;
	}): Promise<number> {
		const row = await this.db.get(
			"INSERT INTO posts (user_id, exchange, symbol, stance, body, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
			[p.userId, p.exchange, p.symbol, p.stance, p.body, timestamp()],
		);
		return Number(row?.id);
	}

	async createComment(c: { postId: number; userId: number; body: string }): Promise<number> {
		const row = await this.db.get(
			"INSERT INTO comments (post_id, user_id, body, created_at) VALUES (?, ?, ?, ?) RETURNING id",
			[c.postId, c.userId, c.body, timestamp()],
		);
		return Number(row?.id);
	}

	private select(viewerId: number) {
		return {
			sql: `SELECT p.*, u.name AS author_name,
					${LIKES} AS likes,
					${COMMENTS} AS comments,
					(SELECT COUNT(*) FROM post_likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked
				FROM posts p JOIN users u ON u.id = p.user_id`,
			params: [viewerId] as Param[],
		};
	}

	async post(id: number, viewerId: number): Promise<PostRow | null> {
		const q = this.select(viewerId);
		const row = await this.db.get(`${q.sql} WHERE p.id = ?`, [...q.params, id]);
		return row ? toPost(row) : null;
	}

	async posts(filter: PostFilter, viewerId: number): Promise<PostRow[]> {
		const q = this.select(viewerId);
		const where: string[] = [];
		const params: Param[] = [...q.params];
		if (!filter.includeHidden) where.push("p.hidden_at IS NULL");
		if (filter.exchange) {
			where.push("p.exchange = ?");
			params.push(filter.exchange);
		}
		if (filter.symbol) {
			where.push("p.symbol = ?");
			params.push(filter.symbol);
		}
		if (filter.userId !== undefined) {
			where.push("p.user_id = ?");
			params.push(filter.userId);
		}
		const top = filter.sort === "top";
		if (top) {
			where.push("p.created_at >= ?");
			params.push(timestamp(new Date(Date.now() - WEEK_MS)));
		} else if (filter.before !== undefined) {
			where.push("p.id < ?");
			params.push(filter.before);
		}
		const order = top ? `(${LIKES} + 2 * ${COMMENTS}) DESC, p.id DESC` : "p.id DESC";
		params.push(Math.min(100, Math.max(1, filter.limit ?? 20)));
		const rows = await this.db.all(
			`${q.sql} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ?`,
			params,
		);
		return rows.map(toPost);
	}

	async comments(postId: number, options: { includeHidden?: boolean } = {}): Promise<CommentRow[]> {
		const rows = await this.db.all(
			`SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.user_id
			 WHERE c.post_id = ? ${options.includeHidden ? "" : "AND c.hidden_at IS NULL"} ORDER BY c.id`,
			[postId],
		);
		return rows.map(toComment);
	}

	async comment(id: number): Promise<CommentRow | null> {
		const row = await this.db.get(
			"SELECT c.*, u.name AS author_name FROM comments c JOIN users u ON u.id = c.user_id WHERE c.id = ?",
			[id],
		);
		return row ? toComment(row) : null;
	}

	/** Like or unlike. Idempotent either way. */
	async setLike(postId: number, userId: number, liked: boolean): Promise<void> {
		if (liked) {
			await this.db.run(
				"INSERT INTO post_likes (post_id, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT (post_id, user_id) DO NOTHING",
				[postId, userId, timestamp()],
			);
		} else {
			await this.db.run("DELETE FROM post_likes WHERE post_id = ? AND user_id = ?", [postId, userId]);
		}
	}

	async deletePost(id: number): Promise<boolean> {
		await this.db.run("DELETE FROM reports WHERE kind = 'post' AND target_id = ?", [id]);
		await this.db.run(
			"DELETE FROM reports WHERE kind = 'comment' AND target_id IN (SELECT id FROM comments WHERE post_id = ?)",
			[id],
		);
		return (await this.db.run("DELETE FROM posts WHERE id = ?", [id])).changes > 0;
	}

	async deleteComment(id: number): Promise<boolean> {
		await this.db.run("DELETE FROM reports WHERE kind = 'comment' AND target_id = ?", [id]);
		return (await this.db.run("DELETE FROM comments WHERE id = ?", [id])).changes > 0;
	}

	/** Record a report (once per member and item). Returns how many different members have an open report on it. */
	async report(kind: ReportKind, targetId: number, userId: number, reason: string | null): Promise<number> {
		await this.db.run(
			`INSERT INTO reports (kind, target_id, user_id, reason, created_at) VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (kind, target_id, user_id) DO NOTHING`,
			[kind, targetId, userId, reason, timestamp()],
		);
		return this.db.count("SELECT COUNT(*) AS n FROM reports WHERE kind = ? AND target_id = ? AND resolved_at IS NULL", [
			kind,
			targetId,
		]);
	}

	/** Hide an item pending review. */
	async hide(kind: ReportKind, id: number): Promise<void> {
		await this.db.run(`UPDATE ${REPORT_TABLES[kind]} SET hidden_at = ? WHERE id = ? AND hidden_at IS NULL`, [
			timestamp(),
			id,
		]);
	}

	/** Reviewed and fine: show it again and close its reports. */
	async restore(kind: ReportKind, id: number): Promise<void> {
		await this.db.run(`UPDATE ${REPORT_TABLES[kind]} SET hidden_at = NULL WHERE id = ?`, [id]);
		await this.db.run("UPDATE reports SET resolved_at = ? WHERE kind = ? AND target_id = ? AND resolved_at IS NULL", [
			timestamp(),
			kind,
			id,
		]);
	}

	/** Items with open reports or hidden pending review, most reported first. */
	async reportQueue(limit = 50): Promise<ReportedItem[]> {
		const open = await this.db.all(
			`SELECT kind, target_id, COUNT(*) AS n FROM reports WHERE resolved_at IS NULL
			 GROUP BY kind, target_id ORDER BY n DESC, MAX(id) DESC LIMIT ?`,
			[limit],
		);
		const out: ReportedItem[] = [];
		for (const o of open) {
			const kind = o.kind as ReportKind;
			const id = Number(o.target_id);
			const reasons = (
				await this.db.all(
					"SELECT reason FROM reports WHERE kind = ? AND target_id = ? AND resolved_at IS NULL AND reason IS NOT NULL ORDER BY id",
					[kind, id],
				)
			).map((r) => String(r.reason));
			if (kind === "post") {
				const row = await this.db.get(
					"SELECT p.*, u.name AS author_name FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ?",
					[id],
				);
				if (!row) continue;
				out.push({
					kind,
					id,
					postId: id,
					authorName: String(row.author_name),
					body: String(row.body),
					createdAt: String(row.created_at),
					hidden: row.hidden_at !== null,
					reports: Number(o.n),
					reasons,
					exchange: row.exchange as Exchange,
					symbol: String(row.symbol),
				});
			} else {
				const row = await this.db.get(
					`SELECT c.*, u.name AS author_name, p.exchange, p.symbol FROM comments c
					 JOIN users u ON u.id = c.user_id JOIN posts p ON p.id = c.post_id WHERE c.id = ?`,
					[id],
				);
				if (!row) continue;
				out.push({
					kind,
					id,
					postId: Number(row.post_id),
					authorName: String(row.author_name),
					body: String(row.body),
					createdAt: String(row.created_at),
					hidden: row.hidden_at !== null,
					reports: Number(o.n),
					reasons,
					exchange: row.exchange as Exchange,
					symbol: String(row.symbol),
				});
			}
		}
		return out;
	}

	/** Posts and comments a member wrote since `since`, for the daily allowance. */
	async activitySince(userId: number, since: string): Promise<number> {
		const [posts, comments] = await Promise.all([
			this.db.count("SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND created_at >= ?", [userId, since]),
			this.db.count("SELECT COUNT(*) AS n FROM comments WHERE user_id = ? AND created_at >= ?", [userId, since]),
		]);
		return posts + comments;
	}

	/** Whether the member already posted exactly this text on this stock since `since`. */
	async hasPosted(userId: number, exchange: Exchange, symbol: string, body: string, since: string): Promise<boolean> {
		return (
			(await this.db.count(
				"SELECT COUNT(*) AS n FROM posts WHERE user_id = ? AND exchange = ? AND symbol = ? AND body = ? AND created_at >= ?",
				[userId, exchange, symbol, body, since],
			)) > 0
		);
	}

	async hasCommented(userId: number, postId: number, body: string, since: string): Promise<boolean> {
		return (
			(await this.db.count(
				"SELECT COUNT(*) AS n FROM comments WHERE user_id = ? AND post_id = ? AND body = ? AND created_at >= ?",
				[userId, postId, body, since],
			)) > 0
		);
	}

	/** How members have called one security over the last `days` days (hidden posts excluded). */
	async mood(exchange: Exchange, symbol: string, days = 30): Promise<Mood> {
		const rows = await this.db.all(
			`SELECT stance, COUNT(*) AS n FROM posts
			 WHERE exchange = ? AND symbol = ? AND hidden_at IS NULL AND created_at >= ? GROUP BY stance`,
			[exchange, symbol, timestamp(new Date(Date.now() - days * 86_400_000))],
		);
		const mood: Mood = { bullish: 0, bearish: 0, neutral: 0 };
		for (const r of rows) mood[r.stance as Stance] = Number(r.n);
		return mood;
	}

	/** The most talked-about securities over the last `days` days (posts plus comments). */
	async trending(options: { exchange?: Exchange; days?: number; limit?: number } = {}): Promise<TrendingSymbol[]> {
		const since = timestamp(new Date(Date.now() - (options.days ?? 7) * 86_400_000));
		const market = options.exchange ? "AND p.exchange = ?" : "";
		const params: Param[] = options.exchange ? [since, options.exchange] : [since];
		const [posts, comments] = await Promise.all([
			this.db.all(
				`SELECT p.exchange, p.symbol, COUNT(*) AS posts,
					SUM(CASE WHEN p.stance = 'bullish' THEN 1 ELSE 0 END) AS bullish,
					SUM(CASE WHEN p.stance = 'bearish' THEN 1 ELSE 0 END) AS bearish,
					MAX(p.id) AS latest
				 FROM posts p WHERE p.hidden_at IS NULL AND p.created_at >= ? ${market}
				 GROUP BY p.exchange, p.symbol`,
				params,
			),
			this.db.all(
				`SELECT p.exchange, p.symbol, COUNT(*) AS n FROM comments c JOIN posts p ON p.id = c.post_id
				 WHERE c.hidden_at IS NULL AND p.hidden_at IS NULL AND c.created_at >= ? ${market}
				 GROUP BY p.exchange, p.symbol`,
				params,
			),
		]);
		const commentCount = new Map(comments.map((r) => [`${r.exchange}:${r.symbol}`, Number(r.n)]));
		const ranked = posts
			.map((r) => ({
				exchange: r.exchange as Exchange,
				symbol: String(r.symbol),
				posts: Number(r.posts),
				comments: commentCount.get(`${r.exchange}:${r.symbol}`) ?? 0,
				bullish: Number(r.bullish ?? 0),
				bearish: Number(r.bearish ?? 0),
				latest: Number(r.latest),
			}))
			.sort((a, b) => b.posts + b.comments - (a.posts + a.comments) || b.latest - a.latest)
			.slice(0, Math.min(50, options.limit ?? 8));
		const out: TrendingSymbol[] = [];
		for (const { latest: _latest, ...t } of ranked) {
			out.push({ ...t, name: (await this.db.market.getSecurity(t.exchange, t.symbol))?.name ?? null });
		}
		return out;
	}

	/** Securities members have posted about, for the news fetcher to prioritise. */
	async activeSymbols(days: number, limit: number): Promise<{ exchange: Exchange; symbol: string }[]> {
		const rows = await this.db.all(
			`SELECT exchange, symbol FROM posts WHERE hidden_at IS NULL AND created_at >= ?
			 GROUP BY exchange, symbol ORDER BY COUNT(*) DESC LIMIT ?`,
			[timestamp(new Date(Date.now() - days * 86_400_000)), limit],
		);
		return rows.map((r) => ({ exchange: r.exchange as Exchange, symbol: String(r.symbol) }));
	}
}

function toPost(r: Row): PostRow {
	return {
		id: Number(r.id),
		userId: Number(r.user_id),
		authorName: String(r.author_name),
		exchange: r.exchange as Exchange,
		symbol: String(r.symbol),
		stance: r.stance as Stance,
		body: String(r.body),
		createdAt: String(r.created_at),
		hiddenAt: str(r.hidden_at),
		likes: Number(r.likes ?? 0),
		comments: Number(r.comments ?? 0),
		liked: Number(r.liked ?? 0) > 0,
	};
}

function toComment(r: Row): CommentRow {
	return {
		id: Number(r.id),
		postId: Number(r.post_id),
		userId: Number(r.user_id),
		authorName: String(r.author_name),
		body: String(r.body),
		createdAt: String(r.created_at),
		hiddenAt: str(r.hidden_at),
	};
}
