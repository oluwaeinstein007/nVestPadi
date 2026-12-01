/** The community: per-stock discussion, trending, likes, reports and the admin review queue. */
import { z } from "zod";
import type { App } from "../../app.js";
import { rateLimiter } from "../../lib/rateLimit.js";
import { STANCES } from "../../storage/repositories/community.js";
import type { Router } from "../router.js";
import { exchangeSchema, queryObject } from "./shared.js";

const idParam = (v: string | undefined) => z.coerce.number().int().positive().parse(v);

export function communityRoutes(r: Router, app: App) {
	const writes = rateLimiter(12, 60_000, "You're posting very quickly — wait a moment.");
	const perUser = {
		limit: writes,
		limitKey: (ctx: { principal: { user: { id: number } } | null }) => `community:${ctx.principal?.user.id}`,
	};

	// -- Reading -------------------------------------------------------------------------
	r.get("/api/community/feed", (ctx) => {
		const q = z
			.object({
				exchange: exchangeSchema.optional(),
				symbol: z.string().min(1).max(24).optional(),
				sort: z.enum(["recent", "top"]).default("recent"),
				before: z.coerce.number().int().positive().optional(),
				limit: z.coerce.number().int().min(1).max(50).default(20),
			})
			.parse(queryObject(ctx.query));
		return app.community.discussion(ctx.user, { ...q, symbol: q.symbol?.toUpperCase() });
	});

	r.get("/api/community/trending", (ctx) => {
		const ex = ctx.query.get("exchange");
		return app.community.trending({ exchange: ex ? exchangeSchema.parse(ex) : undefined });
	});

	r.get("/api/community/posts/:id", (ctx) => app.community.get(ctx.user, idParam(ctx.params.id)));

	// -- Writing -------------------------------------------------------------------------
	r.post(
		"/api/community/posts",
		(ctx) => {
			const b = z
				.object({
					exchange: exchangeSchema,
					symbol: z.string().min(1).max(24),
					stance: z.enum(STANCES as unknown as [string, ...string[]]).default("neutral"),
					body: z.string(),
				})
				.parse(ctx.body);
			return app.community.post(ctx.user, b);
		},
		perUser,
	);

	r.post(
		"/api/community/posts/:id/comments",
		(ctx) => {
			const b = z.object({ body: z.string() }).parse(ctx.body);
			return app.community.comment(ctx.user, idParam(ctx.params.id), b.body);
		},
		perUser,
	);

	r.put("/api/community/posts/:id/like", (ctx) => app.community.like(ctx.user, idParam(ctx.params.id), true), perUser);
	r.delete(
		"/api/community/posts/:id/like",
		(ctx) => app.community.like(ctx.user, idParam(ctx.params.id), false),
		perUser,
	);

	r.delete("/api/community/posts/:id", async (ctx) => {
		await app.community.remove(ctx.user, "post", idParam(ctx.params.id));
		return { removed: idParam(ctx.params.id) };
	});
	r.delete("/api/community/comments/:id", async (ctx) => {
		await app.community.remove(ctx.user, "comment", idParam(ctx.params.id));
		return { removed: idParam(ctx.params.id) };
	});

	// -- Reports and review ----------------------------------------------------------------
	const reason = z.object({ reason: z.string().max(300).optional() });
	r.post(
		"/api/community/posts/:id/report",
		(ctx) => app.community.report(ctx.user, "post", idParam(ctx.params.id), reason.parse(ctx.body ?? {}).reason),
		{ limit: rateLimiter(10, 60_000), limitKey: (ctx) => `report:${ctx.principal?.user.id}` },
	);
	r.post(
		"/api/community/comments/:id/report",
		(ctx) => app.community.report(ctx.user, "comment", idParam(ctx.params.id), reason.parse(ctx.body ?? {}).reason),
		{ limit: rateLimiter(10, 60_000), limitKey: (ctx) => `report:${ctx.principal?.user.id}` },
	);

	r.get("/api/admin/community/reports", () => app.community.reviewQueue(), { access: "admin" });
	r.post(
		"/api/admin/community/:kind/:id/review",
		async (ctx) => {
			const kind = z.enum(["post", "comment"]).parse(ctx.params.kind);
			const b = z.object({ decision: z.enum(["keep", "remove"]) }).parse(ctx.body);
			await app.community.review(kind, idParam(ctx.params.id), b.decision);
			return { ok: true };
		},
		{ access: "admin" },
	);
}
