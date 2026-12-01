/**
 * The community: members post a thought on a stock (tagged bullish, bearish or neutral), comment on each other's
 * posts and like the good ones. Opinions only: nothing here is advice, and the UI says so.
 *
 * Safeguards, because the app is open to anyone who signs up in cloud mode:
 * - an account must have a confirmed email before posting (cloud mode; a self-hosted server is a closed group);
 * - length limits, at most two links, no repeating the same text, and a daily allowance of posts plus comments;
 * - any member can report an item; a few different reports hide it until an admin has looked;
 * - members see each other as "First L." only, never an email address.
 */
import type { AppMode } from "../config.js";
import { ConflictError, ForbiddenError, NotFoundError, RateLimitError, ValidationError } from "../lib/errors.js";
import type { Exchange } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import { timestamp } from "../storage/driver.js";
import {
	type CommentRow,
	type Mood,
	type PostFilter,
	type PostRow,
	type ReportKind,
	STANCES,
	type Stance,
	type TrendingSymbol,
} from "../storage/repositories/community.js";
import type { User } from "../storage/repositories/users.js";

export const POST_MAX = 1000;
export const COMMENT_MAX = 500;
/** Posts plus comments one member may write per rolling 24 hours. */
export const DAILY_ALLOWANCE = 40;
/** Different members reporting an item before it's hidden pending review. */
export const HIDE_AT_REPORTS = 3;
const MAX_LINKS = 2;
const DAY_MS = 86_400_000;

export interface PublicPost {
	id: number;
	exchange: Exchange;
	symbol: string;
	stance: Stance;
	body: string;
	author: string;
	createdAt: string;
	likes: number;
	comments: number;
	liked: boolean;
	mine: boolean;
	/** Only ever true for admins looking at the review queue. */
	hidden: boolean;
}

export interface PublicComment {
	id: number;
	postId: number;
	body: string;
	author: string;
	createdAt: string;
	mine: boolean;
	hidden: boolean;
}

export interface Discussion {
	posts: PublicPost[];
	mood: Mood & { total: number; bullishPct: number | null };
	/** Id to pass as `before` for the next page, when there may be more. */
	next: number | null;
}

/** "Lanre Sanni" → "Lanre S."; a single name stays as it is. Never reveals more than that. */
export function publicName(name: string): string {
	const parts = name.trim().split(/\s+/).filter(Boolean);
	if (parts.length === 0) return "Member";
	const first = (parts[0] as string).slice(0, 24);
	const last = parts.length > 1 ? (parts.at(-1) as string) : "";
	return last ? `${first} ${[...last][0]?.toUpperCase()}.` : first;
}

/** Collapse runs of blank lines and trailing spaces; keep the writer's paragraphs. */
export function cleanText(text: string): string {
	const printable = [...text.replace(/\r\n?/g, "\n")]
		.filter((ch) => {
			const code = ch.codePointAt(0) ?? 0;
			return code === 9 || code === 10 || (code >= 32 && code !== 127);
		})
		.join("");
	return printable
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function checkText(raw: unknown, max: number, what: string): string {
	if (typeof raw !== "string") throw new ValidationError(`Write something to ${what}.`);
	const text = cleanText(raw);
	if (text.length < 2) throw new ValidationError(`Write something to ${what}.`);
	if ([...text].length > max) throw new ValidationError(`Keep it to ${max} characters or fewer.`);
	if ((text.match(/https?:\/\/|www\./gi) ?? []).length > MAX_LINKS) {
		throw new ValidationError(`Please include at most ${MAX_LINKS} links.`);
	}
	return text;
}

export class CommunityService {
	constructor(
		private readonly db: Database,
		private readonly mode: AppMode,
	) {}

	private toPost(p: PostRow, viewer: User): PublicPost {
		return {
			id: p.id,
			exchange: p.exchange,
			symbol: p.symbol,
			stance: p.stance,
			body: p.body,
			author: publicName(p.authorName),
			createdAt: p.createdAt,
			likes: p.likes,
			comments: p.comments,
			liked: p.liked,
			mine: p.userId === viewer.id,
			hidden: p.hiddenAt !== null,
		};
	}

	private toComment(c: CommentRow, viewer: User): PublicComment {
		return {
			id: c.id,
			postId: c.postId,
			body: c.body,
			author: publicName(c.authorName),
			createdAt: c.createdAt,
			mine: c.userId === viewer.id,
			hidden: c.hiddenAt !== null,
		};
	}

	/** Checks every member must pass before writing anything. */
	private async mayWrite(user: User, now = Date.now()): Promise<void> {
		if (this.mode === "cloud" && !user.emailVerifiedAt) {
			throw new ForbiddenError("Confirm your email address to join the discussion.");
		}
		const since = timestamp(new Date(now - DAY_MS));
		if ((await this.db.community.activitySince(user.id, since)) >= DAILY_ALLOWANCE) {
			throw new RateLimitError(
				`You've reached today's limit of ${DAILY_ALLOWANCE} posts and comments. Try again later.`,
			);
		}
	}

	async post(user: User, input: { exchange: Exchange; symbol: string; stance?: string; body: unknown }) {
		const symbol = input.symbol.trim().toUpperCase();
		if (!(await this.db.market.getSecurity(input.exchange, symbol))) {
			throw new NotFoundError(`${symbol} isn't listed on ${input.exchange} here. Check the ticker.`);
		}
		const stance = (input.stance ?? "neutral") as Stance;
		if (!STANCES.includes(stance)) throw new ValidationError("Choose bullish, bearish or neutral.");
		const body = checkText(input.body, POST_MAX, "post");
		await this.mayWrite(user);
		if (
			await this.db.community.hasPosted(user.id, input.exchange, symbol, body, timestamp(new Date(Date.now() - DAY_MS)))
		) {
			throw new ConflictError("You already posted that.");
		}
		const id = await this.db.community.createPost({ userId: user.id, exchange: input.exchange, symbol, stance, body });
		return this.get(user, id);
	}

	async comment(user: User, postId: number, body: unknown): Promise<PublicComment> {
		const post = await this.db.community.post(postId, user.id);
		if (!post || (post.hiddenAt && user.role !== "admin")) throw new NotFoundError("Post not found");
		const text = checkText(body, COMMENT_MAX, "comment");
		await this.mayWrite(user);
		if (await this.db.community.hasCommented(user.id, postId, text, timestamp(new Date(Date.now() - DAY_MS)))) {
			throw new ConflictError("You already said that.");
		}
		const id = await this.db.community.createComment({ postId, userId: user.id, body: text });
		return this.toComment((await this.db.community.comment(id)) as CommentRow, user);
	}

	/** One post with its comments. */
	async get(user: User, id: number): Promise<{ post: PublicPost; comments: PublicComment[] }> {
		const post = await this.db.community.post(id, user.id);
		if (!post || (post.hiddenAt && user.role !== "admin" && post.userId !== user.id)) {
			throw new NotFoundError("Post not found");
		}
		const admin = user.role === "admin";
		const comments = await this.db.community.comments(id, { includeHidden: admin });
		return { post: this.toPost(post, user), comments: comments.map((c) => this.toComment(c, user)) };
	}

	/** Posts for the feed or one stock, with how members have called it. */
	async discussion(
		user: User,
		filter: Omit<PostFilter, "includeHidden"> & { exchange?: Exchange },
	): Promise<Discussion> {
		const limit = Math.min(50, filter.limit ?? 20);
		const rows = await this.db.community.posts({ ...filter, limit: limit + 1 }, user.id);
		const page = rows.slice(0, limit);
		const mood =
			filter.exchange && filter.symbol
				? await this.db.community.mood(filter.exchange, filter.symbol)
				: { bullish: 0, bearish: 0, neutral: 0 };
		const total = mood.bullish + mood.bearish + mood.neutral;
		const called = mood.bullish + mood.bearish;
		return {
			posts: page.map((p) => this.toPost(p, user)),
			mood: { ...mood, total, bullishPct: called ? Math.round((mood.bullish / called) * 100) : null },
			next: rows.length > limit && filter.sort !== "top" ? (page.at(-1)?.id ?? null) : null,
		};
	}

	trending(options: { exchange?: Exchange } = {}): Promise<TrendingSymbol[]> {
		return this.db.community.trending({ exchange: options.exchange, days: 7, limit: 8 });
	}

	async like(user: User, postId: number, liked: boolean): Promise<{ likes: number; liked: boolean }> {
		const post = await this.db.community.post(postId, user.id);
		if (!post || post.hiddenAt) throw new NotFoundError("Post not found");
		await this.db.community.setLike(postId, user.id, liked);
		const fresh = (await this.db.community.post(postId, user.id)) as PostRow;
		return { likes: fresh.likes, liked: fresh.liked };
	}

	/** Authors can remove their own words; admins can remove anyone's. */
	async remove(user: User, kind: ReportKind, id: number): Promise<void> {
		const owner =
			kind === "post"
				? (await this.db.community.post(id, user.id))?.userId
				: (await this.db.community.comment(id))?.userId;
		if (owner === undefined) throw new NotFoundError(kind === "post" ? "Post not found" : "Comment not found");
		if (owner !== user.id && user.role !== "admin") throw new ForbiddenError("You can only delete your own words.");
		if (kind === "post") await this.db.community.deletePost(id);
		else await this.db.community.deleteComment(id);
	}

	/** Flag something for review. Enough different reporters hide it until an admin decides. */
	async report(user: User, kind: ReportKind, id: number, reason?: string): Promise<{ hidden: boolean }> {
		const target = kind === "post" ? await this.db.community.post(id, user.id) : await this.db.community.comment(id);
		if (!target) throw new NotFoundError(kind === "post" ? "Post not found" : "Comment not found");
		if (target.userId === user.id) throw new ValidationError("You can't report your own words. Delete them instead.");
		const text = reason ? cleanText(reason).slice(0, 200) : null;
		const reports = await this.db.community.report(kind, id, user.id, text || null);
		const hide = reports >= HIDE_AT_REPORTS;
		if (hide) await this.db.community.hide(kind, id);
		return { hidden: hide };
	}

	/** Admin review queue. */
	async reviewQueue() {
		return (await this.db.community.reportQueue()).map((i) => ({
			...i,
			authorName: publicName(i.authorName),
		}));
	}

	/** Admin decision: `keep` shows it again and closes the reports; `remove` deletes it. */
	async review(kind: ReportKind, id: number, decision: "keep" | "remove"): Promise<void> {
		const exists = kind === "post" ? await this.db.community.post(id, 0) : await this.db.community.comment(id);
		if (!exists) throw new NotFoundError("Nothing to review there.");
		if (decision === "keep") await this.db.community.restore(kind, id);
		else if (kind === "post") await this.db.community.deletePost(id);
		else await this.db.community.deleteComment(id);
	}
}
