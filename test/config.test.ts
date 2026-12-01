import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, DEFAULT_US_SYMBOLS, describeDatabase, parseConfig } from "../src/config.js";
import { brokerLinksFor, parseBrokerLinks } from "../src/lib/brokers.js";

describe("config", () => {
	it("limits news to the feeds named in NEWS_SOURCES and warns about unknown ones", () => {
		const all = ["nairametrics", "businessday", "punch-business", "premiumtimes-business", "cointelegraph", "coindesk"];
		assert.deepEqual(parseConfig({}).newsSources, [...all, "yahoo"]);
		// Yahoo's terms bar commercial reuse, so a hosted deployment is opt-in.
		assert.deepEqual(parseConfig({ APP_MODE: "cloud" }).newsSources, all);
		assert.deepEqual(parseConfig({ APP_MODE: "cloud", NEWS_SOURCES: "nairametrics,yahoo" }).newsSources, [
			"nairametrics",
			"yahoo",
		]);
		const c = parseConfig({ NEWS_SOURCES: "Nairametrics, coindesk,nope" });
		assert.deepEqual(c.newsSources, ["nairametrics", "coindesk", "nope"]);
		assert.ok(c.warnings.some((w) => /unknown feeds \(nope\)/.test(w)));
		assert.equal(parseConfig({ NEWS: "false" }).news, false);
	});

	it("works with an empty environment", () => {
		const c = parseConfig({});
		assert.equal(c.ai, null);
		assert.equal(c.qdrant, null);
		assert.equal(c.server.host, "127.0.0.1");
		assert.equal(c.server.port, 3000);
		assert.deepEqual(c.markets.usSymbols, DEFAULT_US_SYMBOLS);
		assert.equal(c.mode, "self-hosted");
		assert.equal(c.appUrl, "http://localhost:3000");
		assert.equal(c.email, null);
		assert.equal(c.billing, null);
		assert.equal(c.auth.secureCookies, false);
	});

	it("derives secure cookies from an https APP_URL and strips trailing slashes", () => {
		const c = parseConfig({ APP_MODE: "cloud", APP_URL: "https://nvestpadi.com/" });
		assert.equal(c.mode, "cloud");
		assert.equal(c.appUrl, "https://nvestpadi.com");
		assert.equal(c.auth.secureCookies, true);
	});

	it("warns about variables that are no longer read", () => {
		const c = parseConfig({ API_KEY: "old" });
		assert.equal(c.warnings.length, 1);
		assert.match(c.warnings[0] ?? "", /API_KEY is no longer used/);
	});

	it("configures server-wide bots and broadcast channels", () => {
		const c = parseConfig({
			TELEGRAM_BOT_TOKEN: "123:abc",
			TELEGRAM_CHAT_ID: "-100123",
			DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x",
			DISCORD_APPLICATION_ID: "123",
			DISCORD_PUBLIC_KEY: "a".repeat(64),
		});
		assert.deepEqual(c.telegram, { botToken: "123:abc", broadcastChatId: "-100123", webhookSecret: null });
		assert.equal(c.discord.app?.applicationId, "123");
		assert.equal(c.digests, true);
		assert.throws(() => parseConfig({ TELEGRAM_CHAT_ID: "-100123" }), ConfigError);
		assert.throws(() => parseConfig({ DISCORD_APPLICATION_ID: "123" }), ConfigError);
	});

	it("treats blank values as unset", () => {
		const c = parseConfig({ AI_PROVIDER: "", QDRANT_URL: "  ", PORT: "" });
		assert.equal(c.ai, null);
		assert.equal(c.qdrant, null);
		assert.equal(c.server.port, 3000);
	});

	it("applies per-provider model defaults", () => {
		const c = parseConfig({ AI_PROVIDER: "gemini", AI_API_KEY: "k" });
		assert.equal(c.ai?.embeddingModel, "gemini-embedding-001");
		assert.ok(c.ai?.chatModel.startsWith("gemini"));
	});

	it("rejects inconsistent settings with readable errors", () => {
		assert.throws(
			() => parseConfig({ AI_PROVIDER: "openai" }),
			(e: ConfigError) => e.issues[0]?.startsWith("AI_API_KEY") ?? false,
		);
		assert.throws(() => parseConfig({ PAYSTACK_SECRET_KEY: "sk_test" }), ConfigError);
		assert.throws(() => parseConfig({ RESEND_API_KEY: "re_x" }), ConfigError);
		assert.throws(() => parseConfig({ APP_MODE: "cloud", NODE_ENV: "production" }), ConfigError);
		assert.throws(() => parseConfig({ ALLOW_SIGNUP: "maybe" }), ConfigError);
		assert.throws(() => parseConfig({ AI_PROVIDER: "claude", AI_API_KEY: "k" }), ConfigError);
		assert.throws(() => parseConfig({ QDRANT_URL: "not a url" }), ConfigError);
	});

	it("parses US_SYMBOLS", () => {
		assert.deepEqual(parseConfig({ US_SYMBOLS: "aapl, msft,,tsla " }).markets.usSymbols, ["AAPL", "MSFT", "TSLA"]);
	});

	it("keeps :memory: database paths as-is", () => {
		assert.deepEqual(parseConfig({ DATABASE_PATH: ":memory:" }).database, { kind: "sqlite", path: ":memory:" });
	});

	it("warns when APP_URL is a placeholder .invalid host", () => {
		assert.match(parseConfig({ APP_URL: "https://nvestpadi-staging.invalid" }).warnings[0] ?? "", /placeholder host/);
		assert.equal(parseConfig({ APP_URL: "https://app.example.com" }).warnings.length, 0);
	});

	it("selects PostgreSQL from DATABASE_URL and never leaks the password", () => {
		const c = parseConfig({ DATABASE_URL: "postgres://app:s3cret@db.example.com:5432/nvp?sslmode=require" });
		assert.equal(c.database.kind, "postgres");
		assert.equal(describeDatabase(c.database), "PostgreSQL app@db.example.com:5432/nvp");
		assert.throws(() => parseConfig({ DATABASE_URL: "mysql://x/y" }), ConfigError);
	});

	it("honours a PostgreSQL URL mistakenly put in DATABASE_PATH, with a warning", () => {
		const c = parseConfig({ DATABASE_PATH: "postgres://app:pw@db.example.com/nvp" });
		assert.equal(c.database.kind, "postgres");
		assert.match(c.warnings[0] ?? "", /move it to DATABASE_URL/);
	});
});

describe("broker links", () => {
	it("reads operator-set links per market and fills in the ticker", () => {
		const links = parseBrokerLinks(
			"Bamboo|US,NGX|https://example.com/stocks/{symbol}; Trove | us | https://trove.example/s/{symbol}?ref=nvest",
		);
		assert.deepEqual(
			links.map((l) => [l.name, l.exchanges]),
			[
				["Bamboo", ["US", "NGX"]],
				["Trove", ["US"]],
			],
		);
		assert.deepEqual(brokerLinksFor(links, "NGX", "GTCO"), [
			{ name: "Bamboo", url: "https://example.com/stocks/GTCO" },
		]);
		assert.equal(brokerLinksFor(links, "US", "BRK.B")[1]?.url, "https://trove.example/s/BRK.B?ref=nvest");
		assert.deepEqual(parseBrokerLinks(undefined), [], "none by default");
	});

	it("rejects links it can't use, with the reason", () => {
		assert.throws(() => parseBrokerLinks("Bamboo|US|http://example.com/{symbol}"), /https/);
		assert.throws(() => parseBrokerLinks("Bamboo|LSE|https://example.com/{symbol}"), /unknown markets \(LSE\)/);
		assert.throws(() => parseBrokerLinks("Bamboo|US|https://example.com/stocks"), /\{symbol\}/);
		assert.throws(() => parseBrokerLinks("Bamboo|https://example.com/{symbol}"), /wrong shape/);
		assert.throws(() => parseConfig({ BROKER_LINKS: "x|US|javascript:alert(1){symbol}" }), /BROKER_LINKS/);
	});
});
