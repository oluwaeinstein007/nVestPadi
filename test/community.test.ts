import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ForbiddenError, NotFoundError, RateLimitError, ValidationError } from "../src/lib/errors.js";
import {
	COMMENT_MAX,
	CommunityService,
	DAILY_ALLOWANCE,
	HIDE_AT_REPORTS,
	POST_MAX,
	cleanText,
	publicName,
} from "../src/services/communityService.js";
import type { Database } from "../src/storage/database.js";
import { dropTestDatabases, memoryDb, security, seed, user } from "./helpers.js";

describe("community text rules", () => {
	it("shows members as first name and last initial only", () => {
		assert.equal(publicName("Lanre Sanni"), "Lanre S.");
		assert.equal(publicName("  ada  obi  eze "), "ada E.");
		assert.equal(publicName("Madonna"), "Madonna");
		assert.equal(publicName("   "), "Member");
	});

	it("tidies whitespace but keeps paragraphs", () => {
		assert.equal(cleanText("a  \r\n\r\n\r\n\r\nb\u0000 "), "a\n\nb");
	});
});

describe("community", () => {
	let db: Database;
	let svc: CommunityService;
	let ada: Awaited<ReturnType<typeof user>>;
	let bayo: Awaited<ReturnType<typeof user>>;
	let admin: Awaited<ReturnType<typeof user>>;

	before(async () => {
		db = await memoryDb();
		svc = new CommunityService(db, "cloud");
		await seed(db, [
			{ s: security("GTCO", "Guaranty Trust Holding", "Financial Services"), closes: [10, 11, 12] },
			{ s: security("ZENITHBANK", "Zenith Bank Plc", "Financial Services"), closes: [10, 11, 12] },
		]);
		ada = await user(db);
		bayo = await user(db);
		admin = await user(db, { role: "admin" });
	});
	after(async () => {
		await db.close();
		await dropTestDatabases();
	});

	it("posts a thought, lists it with its stance and counts reactions", async () => {
		const { post } = await svc.post(ada, {
			exchange: "NGX",
			symbol: "gtco",
			stance: "bullish",
			body: "Dividend season is close.",
		});
		assert.equal(post.symbol, "GTCO");
		assert.equal(post.author, "Test U.");
		assert.equal(post.mine, true);

		const liked = await svc.like(bayo, post.id, true);
		assert.deepEqual(liked, { likes: 1, liked: true });
		// Liking twice is the same as once; unliking takes it back.
		assert.equal((await svc.like(bayo, post.id, true)).likes, 1);
		assert.equal((await svc.like(bayo, post.id, false)).likes, 0);
		await svc.like(bayo, post.id, true);

		const c = await svc.comment(bayo, post.id, "Agreed, the payout is usually generous.");
		assert.equal(c.mine, true);

		const feed = await svc.discussion(bayo, { exchange: "NGX", symbol: "GTCO" });
		assert.equal(feed.posts.length, 1);
		assert.equal(feed.posts[0]?.likes, 1);
		assert.equal(feed.posts[0]?.liked, true);
		assert.equal(feed.posts[0]?.comments, 1);
		assert.equal(feed.posts[0]?.mine, false);
		assert.deepEqual(
			{ b: feed.mood.bullish, total: feed.mood.total, pct: feed.mood.bullishPct },
			{ b: 1, total: 1, pct: 100 },
		);
	});

	it("rejects empty, oversized, link-heavy, duplicate and unknown-stock posts", async () => {
		await assert.rejects(svc.post(ada, { exchange: "NGX", symbol: "GTCO", body: " " }), ValidationError);
		await assert.rejects(
			svc.post(ada, { exchange: "NGX", symbol: "GTCO", body: "x".repeat(POST_MAX + 1) }),
			ValidationError,
		);
		await assert.rejects(
			svc.post(ada, { exchange: "NGX", symbol: "GTCO", body: "see https://a.io https://b.io https://c.io" }),
			ValidationError,
		);
		await assert.rejects(svc.post(ada, { exchange: "NGX", symbol: "NOPE", body: "hello there" }), NotFoundError);
		await assert.rejects(
			svc.post(ada, { exchange: "NGX", symbol: "GTCO", stance: "moon", body: "hello there" }),
			ValidationError,
		);
		await svc.post(ada, { exchange: "NGX", symbol: "ZENITHBANK", body: "Same words twice" });
		await assert.rejects(
			svc.post(ada, { exchange: "NGX", symbol: "ZENITHBANK", body: "Same words twice" }),
			/already posted/,
		);
		const { post } = await svc.post(ada, { exchange: "NGX", symbol: "ZENITHBANK", body: "Another take" });
		await assert.rejects(svc.comment(ada, post.id, "y".repeat(COMMENT_MAX + 1)), ValidationError);
	});

	it("needs a confirmed email in cloud mode but not on a self-hosted server", async () => {
		const unverified = await db.users.create({ email: "new@example.com", name: "New Person", passwordHash: "x" });
		await assert.rejects(
			svc.post(unverified, { exchange: "NGX", symbol: "GTCO", body: "first!" }),
			(e: unknown) => e instanceof ForbiddenError,
		);
		const closed = new CommunityService(db, "self-hosted");
		const { post } = await closed.post(unverified, { exchange: "NGX", symbol: "GTCO", body: "hello from the club" });
		assert.equal(post.author, "New P.");
	});

	it("caps how much one member can write in a day", async () => {
		const chatty = await user(db);
		for (let i = 0; i < DAILY_ALLOWANCE; i++) {
			await svc.post(chatty, { exchange: "NGX", symbol: "GTCO", body: `Thought number ${i}` });
		}
		await assert.rejects(
			svc.post(chatty, { exchange: "NGX", symbol: "GTCO", body: "one more" }),
			(e: unknown) => e instanceof RateLimitError,
		);
	});

	it("lets authors and admins delete, and nobody else", async () => {
		const { post } = await svc.post(bayo, { exchange: "NGX", symbol: "GTCO", body: "Delete me later" });
		await assert.rejects(svc.remove(ada, "post", post.id), ForbiddenError);
		const c = await svc.comment(ada, post.id, "A comment");
		await svc.remove(admin, "comment", c.id);
		assert.equal((await svc.get(bayo, post.id)).comments.length, 0);
		await svc.remove(bayo, "post", post.id);
		await assert.rejects(svc.get(bayo, post.id), NotFoundError);
	});

	it("hides a post once enough different members report it, until an admin keeps or removes it", async () => {
		const author = await user(db);
		const { post } = await svc.post(author, { exchange: "NGX", symbol: "GTCO", body: "Buy my course, DM me now" });
		const reporters = [];
		for (let i = 0; i < HIDE_AT_REPORTS; i++) reporters.push(await user(db));
		await assert.rejects(svc.report(author, "post", post.id), ValidationError);
		for (const [i, reporter] of reporters.entries()) {
			const r = await svc.report(reporter, "post", post.id, "spam");
			assert.equal(r.hidden, i === reporters.length - 1);
			// One member reporting twice doesn't count twice.
			if (i === 0) assert.equal((await svc.report(reporter, "post", post.id)).hidden, false);
		}
		const feed = await svc.discussion(ada, { exchange: "NGX", symbol: "GTCO", limit: 50 });
		assert.ok(!feed.posts.some((p) => p.id === post.id));
		await assert.rejects(svc.like(ada, post.id, true), NotFoundError);

		const queue = await svc.reviewQueue();
		assert.equal(queue.find((q) => q.id === post.id)?.reports, HIDE_AT_REPORTS);

		await svc.review("post", post.id, "keep");
		assert.ok(
			(await svc.discussion(ada, { exchange: "NGX", symbol: "GTCO", limit: 50 })).posts.some((p) => p.id === post.id),
		);
		// Reviewed reports don't hide it again.
		const late = await user(db);
		assert.equal((await svc.report(late, "post", post.id)).hidden, false);

		await svc.review("post", post.id, "remove");
		await assert.rejects(svc.get(ada, post.id), NotFoundError);
	});

	it("ranks trending stocks by posts and comments, and pages through the feed", async () => {
		const trend = await svc.trending({ exchange: "NGX" });
		assert.equal(trend[0]?.symbol, "GTCO");
		assert.ok(trend[0] && trend[0].posts >= 1);
		assert.equal(trend[0]?.name, "Guaranty Trust Holding");

		const first = await svc.discussion(ada, { limit: 2 });
		assert.equal(first.posts.length, 2);
		assert.ok(first.next);
		const second = await svc.discussion(ada, { limit: 2, before: first.next as number });
		assert.ok(second.posts.every((p) => p.id < (first.next as number)));
		const top = await svc.discussion(ada, { sort: "top", limit: 3 });
		assert.ok(top.posts[0] && top.posts[0].likes + 2 * top.posts[0].comments >= (top.posts[1]?.likes ?? 0));
	});
});
