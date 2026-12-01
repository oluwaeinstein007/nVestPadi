/** Market news: the market-wide feed and the stories about one security. */
import { z } from "zod";
import type { App } from "../../app.js";
import type { Router } from "../router.js";
import { exchangeSchema, queryObject } from "./shared.js";

export function newsRoutes(r: Router, app: App) {
	r.get("/api/news", async (ctx) => {
		const q = z
			.object({
				market: exchangeSchema.optional(),
				scope: z.enum(["all", "mine"]).default("all"),
				before: z.string().max(40).optional(),
				limit: z.coerce.number().int().min(1).max(100).default(30),
			})
			.parse(queryObject(ctx.query));
		const items = await app.news.feed(ctx.user, q);
		return { items, next: items.length === q.limit ? (items.at(-1)?.publishedAt ?? null) : null };
	});

	r.get("/api/securities/:exchange/:symbol/news", async (ctx) => {
		const exchange = exchangeSchema.parse(ctx.params.exchange);
		const symbol = (ctx.params.symbol as string).toUpperCase();
		const [items, context] = await Promise.all([
			app.news.forSecurity(exchange, symbol, Math.min(30, Number(ctx.query.get("limit")) || 12)),
			app.news.context(exchange, symbol),
		]);
		return { items, context };
	});
}
