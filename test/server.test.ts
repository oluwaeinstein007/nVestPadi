import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { type App, createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import { hmacSha512Hex } from "../src/lib/crypto.js";
import { createRequestHandler } from "../src/server/server.js";
import { TestMailer, dropTestDatabases, security, seed, testEnv } from "./helpers.js";

const PAYSTACK_SECRET = "sk_test_secret";

describe("HTTP API (cloud mode)", () => {
	const mailer = new TestMailer();
	let app: App;
	let server: Server;
	let base = "";

	interface CallOptions {
		method?: string;
		body?: unknown;
		cookie?: string;
		token?: string;
		/** Origin header; defaults to the server's own origin. Pass null to omit it. */
		origin?: string | null;
		headers?: Record<string, string>;
	}
	const call = (path: string, o: CallOptions = {}) =>
		fetch(`${base}${path}`, {
			method: o.method ?? (o.body === undefined ? "GET" : "POST"),
			redirect: "manual",
			headers: {
				...(o.body === undefined ? {} : { "Content-Type": "application/json" }),
				...(o.cookie ? { Cookie: o.cookie } : {}),
				...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
				...(o.origin === null ? {} : { Origin: o.origin ?? base }),
				...o.headers,
			},
			body: o.body === undefined ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body),
		});
	const json = async <T = Record<string, unknown>>(res: Response) => (await res.json()) as T;
	const cookieOf = (res: Response) => res.headers.get("set-cookie")?.split(";")[0] ?? "";

	let owner = "";
	let member = "";

	before(async () => {
		app = await createApp(
			parseConfig(
				await testEnv({
					APP_MODE: "cloud",
					PAYSTACK_SECRET_KEY: PAYSTACK_SECRET,
					PAYSTACK_PLAN_CODE: "PLN_pro",
				}),
			),
			{ mailer },
		);
		await seed(app.db, [
			{
				s: security("GTCO", "Guaranty Trust", "Financial Services"),
				closes: Array.from({ length: 70 }, (_, i) => 100 + i),
			},
			{
				s: security("ZENITHBANK", "Zenith Bank", "Financial Services"),
				closes: Array.from({ length: 70 }, (_, i) => 50 - i / 2),
			},
		]);
		server = createServer(createRequestHandler(app));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});
	after(async () => {
		server.close();
		await app.close();
		await dropTestDatabases();
	});

	it("keeps health public and everything else behind sign-in", async () => {
		assert.equal((await call("/api/health")).status, 200);
		const res = await call("/api/market");
		assert.equal(res.status, 401);
		assert.equal((await json(res)).code, "unauthorized");
		const session = await json<{ user: null; signup: { open: boolean; needsOwner: boolean }; plans: unknown[] }>(
			await call("/api/auth/session"),
		);
		assert.equal(session.user, null);
		assert.deepEqual(session.signup, { open: true, needsOwner: true });
		assert.equal(session.plans.length, 2);
	});

	it("serves public pages and guards app pages", async () => {
		const landing = await call("/");
		assert.equal(landing.status, 200);
		assert.match(await landing.text(), /Start free/);
		assert.match(landing.headers.get("content-security-policy") ?? "", /default-src 'self'/);
		assert.equal((await call("/terms")).status, 200);
		assert.equal((await call("/robots.txt")).status, 200);
		assert.equal((await call("/img/dashboard-dark.webp")).headers.get("content-type"), "image/webp");

		const appPage = await call("/app");
		assert.equal(appPage.status, 302);
		assert.equal(appPage.headers.get("location"), "/login?next=%2Fapp");
		assert.equal((await call("/login")).headers.get("location"), "/signup", "no accounts yet → create the owner");
		assert.equal((await call("/app.html")).status, 404, "HTML is only reachable through page routes");
		assert.equal((await call("/../package.json")).status, 404);
	});

	it("blocks cross-origin and origin-less form posts (CSRF)", async () => {
		const body = { name: "Mallory", email: "m@example.com", password: "s3cret-pass", acceptTerms: true };
		assert.equal((await call("/api/auth/signup", { body, origin: "https://evil.example" })).status, 403);
		assert.equal((await call("/api/auth/signup", { body, origin: null })).status, 403);
	});

	it("signs up the owner with an HttpOnly session cookie and requires accepting the terms", async () => {
		const noTerms = await call("/api/auth/signup", {
			body: { name: "Ada", email: "ada@example.com", password: "s3cret-pass" },
		});
		assert.equal(noTerms.status, 400);

		const res = await call("/api/auth/signup", {
			body: { name: "Ada Owner", email: "ada@example.com", password: "s3cret-pass", acceptTerms: true },
		});
		assert.equal(res.status, 200);
		const setCookie = res.headers.get("set-cookie") ?? "";
		assert.match(setCookie, /^nvp_session=/);
		assert.match(setCookie, /HttpOnly/);
		assert.match(setCookie, /SameSite=Lax/);
		owner = cookieOf(res);
		const { user } = await json<{ user: { role: string; emailVerified: boolean } }>(res);
		assert.equal(user.role, "admin");
		assert.equal(user.emailVerified, false);
		assert.match(mailer.sent.at(-1)?.subject ?? "", /Confirm your email/);
	});

	it("routes new users through onboarding before the dashboard", async () => {
		assert.equal((await call("/app", { cookie: owner })).headers.get("location"), "/welcome");
		assert.equal((await call("/login", { cookie: owner })).headers.get("location"), "/welcome");
		const done = await call("/api/account/onboarding", {
			cookie: owner,
			body: { defaultExchange: "NGX", symbols: ["GTCO", "NGX:ZENITHBANK"] },
		});
		assert.deepEqual((await json<{ added: string[] }>(done)).added, ["NGX:GTCO", "NGX:ZENITHBANK"]);
		assert.equal((await call("/app", { cookie: owner })).status, 200);
		assert.equal((await call("/app/settings", { cookie: owner })).status, 200);
	});

	it("serves market data and per-user watchlists", async () => {
		const market = await json<{ count: number; gainers: { symbol: string }[] }>(
			await call("/api/market?exchange=ngx", { cookie: owner }),
		);
		assert.equal(market.count, 2);
		assert.equal(market.gainers[0]?.symbol, "GTCO");
		const list = await json<{ symbol: string; spark: number[] }[]>(await call("/api/watchlist", { cookie: owner }));
		assert.deepEqual(
			list.map((w) => w.symbol),
			["GTCO", "ZENITHBANK"],
		);
		const detail = await json<{ watched: boolean }>(await call("/api/securities/NGX/GTCO", { cookie: owner }));
		assert.equal(detail.watched, true);
		const snapshot = await json<{ count: number; gainers: unknown[] }>(await call("/api/public/snapshot"));
		assert.equal(snapshot.count, 2);
		const record = await call("/api/public/track-record?exchange=NGX", { origin: null });
		assert.equal(record.status, 200);
		const body = await json<{ rules: Record<string, { id: string }[]>; costs: { NGX: { roundTripPct: number } } }>(
			record,
		);
		assert.equal(body.rules.NGX?.[0]?.id, "breakout-50/200");
		assert.deepEqual(
			body.rules.US?.map((r) => r.id),
			["insider-ceo-cfo-250k", "breakout-50/200"],
		);
		assert.ok(body.costs.NGX.roundTripPct > 3);
		assert.equal((await call("/track-record")).status, 200);
	});

	it("serves the community, news and factor evidence", async () => {
		// Everything except the public evidence page needs a session.
		assert.equal((await call("/api/community/feed")).status, 401);
		assert.equal((await call("/api/news")).status, 401);
		assert.equal((await call("/api/public/factors?exchange=NGX", { origin: null })).status, 200);

		const me = await app.db.users.byEmail("ada@example.com");
		await app.db.users.update(me?.id as number, { emailVerifiedAt: "2026-12-01 09:00:00" });
		const posted = await call("/api/community/posts", {
			cookie: owner,
			body: { exchange: "NGX", symbol: "gtco", stance: "bullish", body: "Looks strong <script>alert(1)</script>" },
		});
		assert.equal(posted.status, 200);
		const { post } = await json<{ post: { id: number; symbol: string; body: string; author: string } }>(posted);
		assert.equal(post.symbol, "GTCO");
		// Stored as typed: the page escapes it, the API doesn't pretend to sanitise.
		assert.match(post.body, /<script>/);
		assert.match(post.author, /^\S+( \S\.)?$/, "never an email address");

		const bad = await call("/api/community/posts", {
			cookie: owner,
			body: { exchange: "NGX", symbol: "GTCO", body: " " },
		});
		assert.equal(bad.status, 400);
		const cross = await call("/api/community/posts", {
			cookie: owner,
			origin: "https://evil.example",
			body: { exchange: "NGX", symbol: "GTCO", body: "csrf attempt" },
		});
		assert.equal(cross.status, 403);

		const like = await json<{ likes: number }>(
			await call(`/api/community/posts/${post.id}/like`, { cookie: owner, method: "PUT" }),
		);
		assert.equal(like.likes, 1);
		const feed = await json<{ posts: { id: number }[]; mood: { bullish: number } }>(
			await call("/api/community/feed?exchange=NGX&symbol=GTCO", { cookie: owner }),
		);
		assert.deepEqual(
			feed.posts.map((p) => p.id),
			[post.id],
		);
		assert.equal(feed.mood.bullish, 1);
		assert.equal((await call("/api/admin/community/reports", { cookie: owner })).status, 200);

		await app.db.news.save(
			{
				urlHash: "srv1",
				url: "https://example.com/gtco",
				title: "GTCO profit jumps",
				source: "Test",
				market: "NGX",
				snippet: null,
				publishedAt: "2026-11-30 10:00:00",
				sentiment: 0.7,
			},
			[{ exchange: "NGX", symbol: "GTCO" }],
		);
		const news = await json<{ items: { title: string }[] }>(await call("/api/news?market=NGX", { cookie: owner }));
		assert.equal(news.items[0]?.title, "GTCO profit jumps");
		const forStock = await json<{ items: unknown[]; context: { count: number } }>(
			await call("/api/securities/NGX/GTCO/news", { cookie: owner }),
		);
		assert.equal(forStock.items.length, 1);
	});

	it("serves signal ideas and NGX live quotes from stored data", async () => {
		const signals = await json<{ ideas: unknown[]; market: { BUY: { symbols: number } }; rules: { horizon: number } }>(
			await call("/api/signals?exchange=NGX&side=BUY", { cookie: owner }),
		);
		assert.ok(Array.isArray(signals.ideas));
		assert.equal(signals.market.BUY.symbols, 2);
		assert.equal(signals.rules.horizon, 20);
		const sized = await call("/api/sizing?symbol=GTCO&exchange=NGX&capital=1000000&stop=1", { cookie: owner });
		assert.equal(sized.status, 200);
		assert.ok((await json<{ sizing: { units: number } }>(sized)).sizing.units > 0);
		assert.equal((await call("/api/sizing?symbol=GTCO&capital=0", { cookie: owner })).status, 400);
		assert.equal((await call("/api/sizing?symbol=GTCO&capital=1000&stop=1")).status, 401);
		// NGX has no intraday feed: the live endpoint returns the stored board price, without candles.
		const live = await json<{ price: number; candles: unknown[]; freshness: string }>(
			await call("/api/securities/NGX/GTCO/live", { cookie: owner }),
		);
		assert.equal(live.price, 169);
		assert.deepEqual(live.candles, []);
		assert.ok(["delayed", "close"].includes(live.freshness));
		assert.equal((await call("/api/securities/NGX/NOPE/live", { cookie: owner })).status, 404);
	});

	it("serves hindsight figures: windows, scan and a position set against the best trade", async () => {
		const detail = await json<{ hindsight: { windows: { label: string; best: { returnPct: number } | null }[] } }>(
			await call("/api/securities/NGX/GTCO", { cookie: owner }),
		);
		// 70 sessions of history: only the 3M window (63) is covered well enough.
		assert.deepEqual(
			detail.hindsight.windows.map((w) => w.label),
			["3M"],
		);
		assert.ok((detail.hindsight.windows[0]?.best?.returnPct ?? 0) > 0);

		const scan = await json<{ rows: { symbol: string; bestTradePct: number | null }[]; label: string }>(
			await call("/api/hindsight/scan?exchange=NGX&window=3M&sort=best", { cookie: owner }),
		);
		assert.equal(scan.label, "3M");
		assert.equal(scan.rows[0]?.symbol, "GTCO", "the stock that rose ranks above the one that fell");
		assert.equal(scan.rows.find((r) => r.symbol === "ZENITHBANK")?.bestTradePct ?? null, null);

		const vs = await json<{ netPct: number; best: { returnPct: number }; entryAboveLowPct: number }>(
			await call("/api/securities/NGX/GTCO/vs-ideal?entry=150&window=3M", { cookie: owner }),
		);
		assert.ok(vs.entryAboveLowPct > 40 && vs.best.returnPct > 0);
		assert.equal((await call("/api/securities/NGX/GTCO/vs-ideal?window=3M", { cookie: owner })).status, 400);
		assert.equal(
			(await call("/api/securities/NGX/GTCO/vs-ideal?entry=150&exit=-1&window=3M", { cookie: owner })).status,
			400,
		);
		// 70 stored sessions are not enough to call a comparison "1Y".
		const short = await call("/api/securities/NGX/GTCO/vs-ideal?entry=150&window=1Y", { cookie: owner });
		assert.equal(short.status, 400);
		assert.match(JSON.stringify(await short.json()), /not enough for a 1Y comparison/);
		assert.equal((await call("/api/hindsight/scan?window=9Y", { cookie: owner })).status, 400);
		assert.equal((await call("/api/hindsight/scan")).status, 401);
	});

	it("validates input with 400s", async () => {
		assert.equal((await call("/api/market?exchange=LSE", { cookie: owner })).status, 400);
		const bad = await call("/api/alerts", { cookie: owner, body: { symbol: "GTCO", condition: "nope", threshold: 1 } });
		assert.equal(bad.status, 400);
		assert.equal((await call("/api/alerts", { cookie: owner, body: "{oops" })).status, 400);
		assert.equal((await call("/api/market", { cookie: owner, method: "DELETE" })).status, 405);
	});

	it("enforces Free plan limits with 402 plan_limit", async () => {
		for (let i = 0; i < 3; i++) {
			const res = await call("/api/alerts", {
				cookie: owner,
				body: { symbol: "gtco", condition: "above", threshold: 200 + i },
			});
			assert.equal(res.status, 200);
		}
		const over = await call("/api/alerts", {
			cookie: owner,
			body: { symbol: "gtco", condition: "above", threshold: 999 },
		});
		assert.equal(over.status, 402);
		assert.equal((await json(over)).code, "plan_limit");
		const account = await json<{ usage: { activeAlerts: number }; limits: { activeAlerts: number } }>(
			await call("/api/account", { cookie: owner }),
		);
		assert.deepEqual([account.usage.activeAlerts, account.limits.activeAlerts], [3, 3]);
	});

	it("refunds the AI quota when AI isn't configured (503)", async () => {
		const res = await call("/api/ask", { cookie: owner, body: { question: "How is GTCO doing?" } });
		assert.equal(res.status, 503);
		const account = await json<{ usage: { aiQuestionsToday: number } }>(await call("/api/account", { cookie: owner }));
		assert.equal(account.usage.aiQuestionsToday, 0);
	});

	it("accepts personal API tokens without an Origin header", async () => {
		const created = await json<{ token: string }>(
			await call("/api/account/tokens", { cookie: owner, body: { name: "script" } }),
		);
		const res = await call("/api/watchlist/NGX/ZENITHBANK", { token: created.token, method: "DELETE", origin: null });
		assert.equal(res.status, 200);
		assert.equal((await call("/api/account", { token: "nvp_wrong" })).status, 401);
	});

	it("keeps admin routes for admins and data private between users", async () => {
		const res = await call("/api/auth/signup", {
			body: { name: "Bo Member", email: "bo@example.com", password: "s3cret-pass", acceptTerms: true },
		});
		member = cookieOf(res);
		assert.equal((await call("/api/admin/sync", { cookie: member, body: {} })).status, 403);
		assert.equal((await call("/api/admin/overview", { cookie: owner })).status, 200);
		// Price-history backfill: admins only.
		assert.equal((await call("/api/admin/history?exchange=NGX", { cookie: member })).status, 403);
		assert.equal(
			(await call("/api/admin/history/backfill", { cookie: member, body: { exchange: "NGX" } })).status,
			403,
		);
		const history = await json<{ coverage: { total: number; thin: number }; job: { state: string } }>(
			await call("/api/admin/history?exchange=NGX", { cookie: owner }),
		);
		assert.ok(history.coverage.total >= 2);
		assert.equal(history.job.state, "idle");
		const theirs = await json<unknown[]>(await call("/api/alerts", { cookie: member }));
		assert.equal(theirs.length, 0);
		const ownerAlert = (await json<{ id: number }[]>(await call("/api/alerts", { cookie: owner })))[0];
		assert.equal((await call(`/api/alerts/${ownerAlert?.id}`, { cookie: member, method: "DELETE" })).status, 404);
	});

	it("upgrades a plan from a signed Paystack webhook only", async () => {
		const event = JSON.stringify({
			event: "subscription.create",
			data: {
				customer: { email: "bo@example.com", customer_code: "CUS_1" },
				plan: { plan_code: "PLN_pro" },
				subscription_code: "SUB_1",
				next_payment_date: "2099-01-01T00:00:00.000Z",
			},
		});
		const unsigned = await call("/api/billing/webhook", {
			body: event,
			origin: null,
			headers: { "x-paystack-signature": "bad" },
		});
		assert.equal(unsigned.status, 401);
		const signed = await call("/api/billing/webhook", {
			body: event,
			origin: null,
			headers: { "x-paystack-signature": hmacSha512Hex(PAYSTACK_SECRET, event) },
		});
		assert.equal(signed.status, 200);
		const account = await json<{ plan: { id: string; managed: boolean }; limits: { activeAlerts: number } }>(
			await call("/api/account", { cookie: member }),
		);
		assert.equal(account.plan.id, "pro");
		assert.equal(account.plan.managed, true);
		assert.equal(account.limits.activeAlerts, 50);

		const cancel = JSON.stringify({ event: "subscription.disable", data: { subscription_code: "SUB_1" } });
		await call("/api/billing/webhook", {
			body: cancel,
			origin: null,
			headers: { "x-paystack-signature": hmacSha512Hex(PAYSTACK_SECRET, cancel) },
		});
		assert.equal((await app.db.users.byEmail("bo@example.com"))?.plan, "free");
	});

	it("signs in and out", async () => {
		const wrong = await call("/api/auth/login", { body: { email: "bo@example.com", password: "nope-nope" } });
		assert.equal(wrong.status, 401);
		const ok = await call("/api/auth/login", { body: { email: "BO@example.com", password: "s3cret-pass" } });
		const cookie = cookieOf(ok);
		assert.equal((await call("/api/account", { cookie })).status, 200);
		const out = await call("/api/auth/logout", { cookie, body: {} });
		assert.match(out.headers.get("set-cookie") ?? "", /Max-Age=0/);
		assert.equal((await call("/api/account", { cookie })).status, 401);
	});
});
