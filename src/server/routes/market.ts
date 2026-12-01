/** Market data, screener, security detail, watchlist and alerts. */
import { z } from "zod";
import { costsFor, roundTripPct } from "../../analysis/costs.js";
import { dividendCalendar, dividendSummary, settlementDays } from "../../analysis/dividends.js";
import {
	SCAN_SORTS,
	WINDOW_LABELS,
	hindsightScan,
	hindsightWindows,
	hindsightWindowsFor,
	rangeVersusTrade,
	vsIdeal,
	windowCovered,
	windowSessions,
} from "../../analysis/hindsight.js";
import { callOutlook, factorReport, signalIdeas, signalSummaries, signalSummary } from "../../analysis/ideas.js";
import { SCREEN_SORTS, marketOverview, screen } from "../../analysis/market.js";
import { type SignalRule, ruleById, ruleFor, rulesFor } from "../../analysis/rules.js";
import { MIN_TRADES } from "../../analysis/signals.js";
import type { App } from "../../app.js";
import { brokerLinksFor } from "../../lib/brokers.js";
import { NotFoundError, ValidationError } from "../../lib/errors.js";
import { rateLimiter } from "../../lib/rateLimit.js";
import { EXCHANGES, type Exchange } from "../../markets/types.js";
import { ALERT_CONDITIONS } from "../../services/alertService.js";
import type { Router } from "../router.js";
import { exchangeSchema, optionalNumber, queryObject } from "./shared.js";

const SNAPSHOT_TTL_MS = 5 * 60_000;

export function marketRoutes(r: Router, app: App) {
	const resolveTarget = (symbol: string, exchange?: string) =>
		app.market.resolve(symbol, exchange ? exchangeSchema.parse(exchange) : undefined);

	// -- Public teaser for the landing page (cached, no per-user data) -------------
	const snapshots = new Map<Exchange, { at: number; data: unknown }>();
	r.get(
		"/api/public/snapshot",
		async (ctx) => {
			const exchange = exchangeSchema.parse(ctx.query.get("exchange") ?? "NGX");
			const cached = snapshots.get(exchange);
			if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) return cached.data;
			const o = await marketOverview(app.db, exchange, 5);
			const slim = (list: typeof o.gainers) =>
				list.map((q) => ({ symbol: q.symbol, name: q.name, close: q.close, changePct: q.changePct }));
			const data = {
				exchange,
				date: o.date,
				count: o.count,
				advancers: o.advancers,
				decliners: o.decliners,
				unchanged: o.unchanged,
				gainers: slim(o.gainers),
				losers: slim(o.losers),
			};
			snapshots.set(exchange, { at: Date.now(), data });
			return data;
		},
		{ access: "public", limit: rateLimiter(60, 60_000) },
	);

	// -- Public live track record: every logged signal and how it played out ---------------
	const records = new Map<string, { at: number; data: unknown }>();
	r.get(
		"/api/public/track-record",
		async (ctx) => {
			const ex = ctx.query.get("exchange");
			const exchange = ex ? exchangeSchema.parse(ex) : undefined;
			const key = exchange ?? "all";
			const cached = records.get(key);
			if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) return cached.data;
			const report = await app.ledger.report({ exchange, recent: 200 });
			const data = {
				...report,
				// Levels of signals still in play stay in the app; finished ones are shown in full.
				recent: report.recent.map((s) =>
					s.status === "closed" ? s : { ...s, stop: null, target: null, refPrice: null },
				),
				costs: Object.fromEntries(
					EXCHANGES.map((e) => [e, { ...costsFor(e), roundTripPct: Number(roundTripPct(costsFor(e)).toFixed(2)) }]),
				),
				rules: Object.fromEntries(
					EXCHANGES.map((e) => [e, rulesFor(e).map((r) => ({ ...ruleInfo(r), minTrades: MIN_TRADES }))]),
				),
			};
			records.set(key, { at: Date.now(), data });
			return data;
		},
		{ access: "public", limit: rateLimiter(60, 60_000) },
	);

	// -- Public: do news and market context improve the odds? (live and replayed evidence) ------------
	const factorCache = new Map<Exchange, { at: number; data: unknown }>();
	r.get(
		"/api/public/factors",
		async (ctx) => {
			const exchange = exchangeSchema.parse(ctx.query.get("exchange") ?? "NGX");
			const cached = factorCache.get(exchange);
			if (cached && Date.now() - cached.at < SNAPSHOT_TTL_MS) return cached.data;
			const data = await factorReport(app.db, exchange);
			factorCache.set(exchange, { at: Date.now(), data });
			return data;
		},
		{ access: "public", limit: rateLimiter(30, 60_000) },
	);

	// -- Market ----------------------------------------------------------------------
	r.get("/api/market", ({ query }) =>
		marketOverview(
			app.db,
			exchangeSchema.parse(query.get("exchange") ?? "NGX"),
			Math.min(50, Number(query.get("top")) || 8),
		),
	);

	r.get("/api/screen", ({ query }) => {
		const q = z
			.object({
				exchange: exchangeSchema.default("NGX"),
				sector: z.string().optional(),
				search: z.string().optional(),
				sort: z.enum(SCREEN_SORTS).default("gainers"),
				minPrice: optionalNumber,
				maxPrice: optionalNumber,
				rsiBelow: optionalNumber,
				rsiAbove: optionalNumber,
				limit: z.coerce.number().int().min(1).max(500).default(100),
			})
			.parse(queryObject(query));
		return screen(app.db, { ...q, query: q.search });
	});

	r.get("/api/securities", ({ query }) => {
		const ex = query.get("exchange");
		return app.db.market.searchSecurities(query.get("q") ?? "", ex ? exchangeSchema.parse(ex) : undefined, 12);
	});

	r.get("/api/securities/:exchange/:symbol", async (ctx) => {
		const exchange = exchangeSchema.parse(ctx.params.exchange);
		const report = await app.market.report(ctx.params.symbol as string, exchange);
		const [history, watched, summary, naira] = await Promise.all([
			app.db.market.history(exchange, report.security.symbol, 730),
			app.watchlists.has(ctx.user, exchange, report.security.symbol),
			signalSummary(app.db, exchange, report.call?.rule ?? undefined),
			app.macro.reality(exchange, report.security.symbol),
		]);
		const call = report.call ? await callOutlook(app.db, exchange, report.security.symbol, report.call, history) : null;
		const confidence = call?.confidence ?? null;
		// Whether the market's rule still beats a random entry, per side (see analysis/edge.ts).
		const rule = ruleById(report.call?.rule ?? "") ?? ruleFor(exchange);
		const edge = { BUY: summary.BUY.edge, SELL: summary.SELL.edge, rule: ruleInfo(rule) };
		const costs = costsFor(exchange);
		const hindsight = {
			windows: hindsightWindows(history, costs, hindsightWindowsFor(exchange)),
			range: rangeVersusTrade(history.slice(-(windowSessions(exchange, "1Y") as number))),
		};
		const brokers = brokerLinksFor(app.config.brokerLinks, exchange, report.security.symbol);
		return { report, history, watched, confidence, outlook: call?.outlook ?? [], hindsight, edge, naira, brokers };
	});

	// -- Hindsight: the best trade and worst fall in the past, and how a position compares ----------
	r.get("/api/hindsight/scan", ({ query }) => {
		const q = z
			.object({
				exchange: exchangeSchema.default("NGX"),
				window: z.enum(WINDOW_LABELS).default("6M"),
				sort: z.enum(SCAN_SORTS).default("best"),
				limit: z.coerce.number().int().min(1).max(200).default(50),
			})
			.parse(queryObject(query));
		const sessions = windowSessions(q.exchange, q.window) as number;
		return hindsightScan(app.db, q.exchange, { sessions, sort: q.sort, limit: q.limit }).then((scan) => ({
			...scan,
			label: q.window,
		}));
	});

	r.get("/api/securities/:exchange/:symbol/vs-ideal", async (ctx) => {
		const q = z
			.object({
				entry: z.coerce.number().positive("Enter the price you paid."),
				exit: z.coerce.number().positive("Sale price must be greater than 0.").optional(),
				window: z.enum(WINDOW_LABELS).default("1Y"),
			})
			.parse(queryObject(ctx.query));
		const exchange = exchangeSchema.parse(ctx.params.exchange);
		const symbol = (ctx.params.symbol as string).toUpperCase();
		const sessions = windowSessions(exchange, q.window) as number;
		const bars = (await app.db.market.history(exchange, symbol, sessions)).slice(-sessions);
		if (!windowCovered(bars.length, sessions))
			throw new ValidationError(`Only ${bars.length} sessions of history: not enough for a ${q.window} comparison.`);
		const exit = q.exit ?? bars.at(-1)?.close;
		const result = exit === undefined ? null : vsIdeal(bars, q.entry, exit, costsFor(exchange));
		if (!result) throw new NotFoundError("Not enough price history to compare against.");
		return { window: q.window, ...result };
	});

	// Latest price plus today's intraday candles where the source has them.
	r.get(
		"/api/securities/:exchange/:symbol/live",
		(ctx) => app.live.quote(exchangeSchema.parse(ctx.params.exchange), ctx.params.symbol as string),
		{ limit: rateLimiter(240, 60_000) },
	);

	// -- Signals: what to look at buying or selling now, with each idea's track record --
	r.get("/api/signals", async ({ query }) => {
		const q = z
			.object({
				exchange: exchangeSchema.default("NGX"),
				side: z.enum(["BUY", "SELL"]).optional(),
				minWinRate: optionalNumber,
				limit: z.coerce.number().int().min(1).max(200).default(50),
			})
			.parse(queryObject(query));
		return {
			ideas: await signalIdeas(app.db, q.exchange, q),
			market: await signalSummary(app.db, q.exchange),
			// Every rule of the market (main first), for markets with more than one.
			markets: await signalSummaries(app.db, q.exchange),
			rules: {
				...ruleInfo(ruleFor(q.exchange)),
				all: rulesFor(q.exchange).map(ruleInfo),
				minTrades: MIN_TRADES,
				costPct: Number(roundTripPct(costsFor(q.exchange)).toFixed(2)),
			},
		};
	});

	// -- Position sizing: how much to buy for the risk the user accepts -----------------
	r.get("/api/sizing", ({ query }) => {
		const q = z
			.object({
				symbol: z.string().min(1).max(24),
				exchange: exchangeSchema.optional(),
				capital: z.coerce.number().positive("Capital must be greater than 0."),
				riskPct: optionalNumber,
				maxPositionPct: optionalNumber,
				entry: optionalNumber,
				stop: optionalNumber,
				target: optionalNumber,
			})
			.parse(queryObject(query));
		return app.sizing.size(q);
	});

	// -- Dividends (NGX notices, US ex-dividend calendar), crypto staking yields, and NGX filings -------------------------
	r.get("/api/dividends", ({ query }) => {
		const exchange = exchangeSchema.parse(query.get("exchange") ?? "NGX");
		return dividendCalendar(app.db, exchange).then((events) => {
			// A new install (or an upgrade) has no US calendar until the next US sync: start one now rather than wait.
			// It's throttled to once every few hours, so asking again is cheap.
			if (exchange === "US" && !events.length) void app.payouts.sync().catch(() => undefined);
			return { events, settlementDays: settlementDays(exchange) };
		});
	});
	r.get("/api/staking", async () => ({ yields: await app.payouts.stakingYields() }));
	// Naira reality: the dollar rate, inflation and T-bill rates a naira saver has to beat.
	r.get("/api/macro/ng", () => app.macro.snapshot());
	r.get("/api/securities/:exchange/:symbol/dividends", async (ctx) => {
		const exchange = exchangeSchema.parse(ctx.params.exchange);
		const symbol = (ctx.params.symbol as string).toUpperCase();
		if (exchange === "US") await app.payouts.ensureHistory(symbol);
		return dividendSummary(app.db, exchange, symbol);
	});
	r.get("/api/securities/:exchange/:symbol/filings", (ctx) =>
		app.db.disclosures.forSymbol(
			exchangeSchema.parse(ctx.params.exchange),
			(ctx.params.symbol as string).toUpperCase(),
			Math.min(50, Number(ctx.query.get("limit")) || 15),
		),
	);
	r.post("/api/filings/:id/summary", (ctx) => app.disclosures.summarize(Number(ctx.params.id), ctx.user), {
		limit: rateLimiter(20, 60_000),
	});

	// -- Watchlist ---------------------------------------------------------------------
	r.get("/api/watchlist", (ctx) => app.watchlists.list(ctx.user));
	r.post("/api/watchlist", async (ctx) => {
		const b = z.object({ symbol: z.string().min(1).max(24), exchange: z.string().optional() }).parse(ctx.body);
		await app.watchlists.add(ctx.user, b.symbol, b.exchange ? exchangeSchema.parse(b.exchange) : undefined);
		return app.watchlists.list(ctx.user);
	});
	r.delete("/api/watchlist/:exchange/:symbol", async (ctx) => {
		await app.watchlists.remove(ctx.user, ctx.params.symbol as string, exchangeSchema.parse(ctx.params.exchange));
		return app.watchlists.list(ctx.user);
	});

	// -- Portfolio ---------------------------------------------------------------------
	const holdingSchema = z.object({
		quantity: z.coerce.number().positive("Quantity must be greater than 0."),
		avgCost: z.coerce.number().min(0, "Cost per unit can't be negative."),
		note: z.string().max(200).optional(),
	});
	r.get("/api/portfolio", (ctx) => app.portfolio.get(ctx.user));
	r.post("/api/portfolio", async (ctx) => {
		const b = holdingSchema
			.extend({ symbol: z.string().min(1).max(24), exchange: z.string().optional() })
			.parse(ctx.body);
		await app.portfolio.add(ctx.user, { ...b, exchange: b.exchange ? exchangeSchema.parse(b.exchange) : undefined });
		return app.portfolio.get(ctx.user);
	});
	r.put("/api/portfolio/:id", async (ctx) => {
		await app.portfolio.update(ctx.user, Number(ctx.params.id), holdingSchema.parse(ctx.body));
		return app.portfolio.get(ctx.user);
	});
	r.delete("/api/portfolio/:id", async (ctx) => {
		await app.portfolio.remove(ctx.user, Number(ctx.params.id));
		return app.portfolio.get(ctx.user);
	});

	// -- Alerts ------------------------------------------------------------------------
	r.get("/api/alerts", (ctx) => app.alerts.list(ctx.user));
	r.post("/api/alerts", async (ctx) => {
		const b = z
			.object({
				symbol: z.string().min(1).max(24),
				exchange: z.string().optional(),
				condition: z.enum(Object.keys(ALERT_CONDITIONS) as [keyof typeof ALERT_CONDITIONS]),
				threshold: z.coerce.number().finite(),
				note: z.string().max(200).optional(),
			})
			.parse(ctx.body);
		const t = await resolveTarget(b.symbol, b.exchange);
		return app.alerts.add(ctx.user, { ...t, condition: b.condition, threshold: b.threshold, note: b.note });
	});
	r.post("/api/alerts/:id/rearm", (ctx) => app.alerts.rearm(ctx.user, Number(ctx.params.id)));
	r.delete("/api/alerts/:id", async (ctx) => {
		if (!(await app.alerts.remove(ctx.user, Number(ctx.params.id)))) throw new NotFoundError("Alert not found");
		return { removed: Number(ctx.params.id) };
	});
}

/** What the UI shows about a signal rule. */
function ruleInfo(rule: SignalRule) {
	return { id: rule.id, name: rule.name, summary: rule.summary, ...rule.exits };
}
