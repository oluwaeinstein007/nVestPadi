import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NewsMatcher, looksFinancial, nameAliases, subjectsOf } from "../src/analysis/newsMatch.js";
import { scoreText, toneOf } from "../src/analysis/sentiment.js";
import { NEWS_FEEDS, type NewsFeed, canonicalUrl, parseFeed, urlHash } from "../src/markets/news.js";
import { NewsService, describeTone } from "../src/services/newsService.js";
import type { Database } from "../src/storage/database.js";
import { dropTestDatabases, memoryDb, security, seed } from "./helpers.js";

const NOW = new Date("2026-12-01T12:00:00Z");

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
<item>
  <title><![CDATA[Zenith Bank profit jumps 24% as dividend rises]]></title>
  <link>https://nairametrics.com/2026/11/30/zenith-profit/?utm_source=rss&amp;utm_medium=feed</link>
  <pubDate>Mon, 30 Nov 2026 18:45:53 +0000</pubDate>
  <description><![CDATA[<p>Zenith Bank Plc reported <b>higher</b> earnings&hellip; for the nine months.</p>]]></description>
</item>
<item>
  <title>Naira steadies at the official window</title>
  <link>https://nairametrics.com/2026/11/30/naira/</link>
  <pubDate>Mon, 30 Nov 2026 10:00:00 +0000</pubDate>
  <description>No listed company is named here.</description>
</item>
<item>
  <title>No date, so dropped</title>
  <link>https://nairametrics.com/2026/11/30/undated/</link>
</item>
<item>
  <title>Future dated story</title>
  <link>https://nairametrics.com/2026/12/25/future/</link>
  <pubDate>Fri, 25 Dec 2026 10:00:00 +0000</pubDate>
</item>
</channel></rss>`;

const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
  <title>Atom story</title><link rel="alternate" href="https://example.com/a"/>
  <published>2026-11-29T08:00:00Z</published><summary>Short summary</summary>
</entry></feed>`;

describe("news feeds", () => {
	it("parses RSS items: CDATA titles, plain-text snippets, and drops undated ones", () => {
		const items = parseFeed(RSS, NOW);
		assert.deepEqual(
			items.map((i) => i.title),
			["Zenith Bank profit jumps 24% as dividend rises", "Naira steadies at the official window", "Future dated story"],
		);
		assert.equal(items[0]?.snippet, "Zenith Bank Plc reported higher earnings… for the nine months.");
		assert.equal(items[0]?.publishedAt, "2026-11-30T18:45:53.000Z");
		// A date in the future is a feed bug: treated as just published.
		assert.equal(items[2]?.publishedAt, NOW.toISOString());
	});

	it("parses Atom entries too", () => {
		const [e] = parseFeed(ATOM, NOW);
		assert.deepEqual(e, {
			title: "Atom story",
			url: "https://example.com/a",
			snippet: "Short summary",
			publishedAt: "2026-11-29T08:00:00.000Z",
		});
	});

	it("tolerates junk ahead of the XML and returns nothing for non-feeds", () => {
		assert.equal(parseFeed(`\u0000\u0000${ATOM}`, NOW).length, 1);
		assert.deepEqual(parseFeed("<html><body>Blocked</body></html>", NOW), []);
	});

	it("treats tracking parameters and trailing slashes as the same story", () => {
		const a = "https://Nairametrics.com/2026/11/30/zenith-profit/?utm_source=rss&utm_medium=feed#top";
		const b = "https://nairametrics.com/2026/11/30/zenith-profit";
		assert.equal(canonicalUrl(a), b);
		assert.equal(urlHash(a), urlHash(b));
		assert.equal(
			canonicalUrl("https://finance.yahoo.com/news/x.html?.tsrc=rss&id=3"),
			"https://finance.yahoo.com/news/x.html?id=3",
		);
	});
});

describe("headline tone", () => {
	const score = (t: string) => scoreText(t);
	it("reads good and bad wording", () => {
		assert.ok(score("Zenith Bank profit jumps 24% as dividend rises") >= 0.6);
		assert.ok(score("Oando shares plunge after fraud probe") <= -0.6);
		assert.equal(toneOf(score("Naira steadies at the official window")), "neutral");
	});

	it("lets phrases and negation override single words", () => {
		// "dividend" is good news on its own; "cut" flips the phrase.
		assert.ok(score("Bank announces dividend cut") < 0);
		assert.ok(score("Company issues profit warning") < 0);
		assert.ok(score("Stock hits record high") > 0);
		assert.ok(score("Stock hits record low") < 0);
		assert.ok(score("Revenue fails to rise") < 0);
		assert.ok(score("Firm swings to loss") < 0);
	});

	it("keeps scores inside -1..1 and weighs the headline over the snippet", () => {
		const wild = "surge soar jump rally boom breakthrough upgrade bullish windfall record high";
		assert.ok(score(wild) <= 1 && score(wild) > 0.9);
		assert.ok(scoreText("Quarterly results out", "profits plunge, losses widen") < 0);
		assert.ok(scoreText("Profit jumps", "but losses elsewhere") > 0);
	});
});

describe("matching stories to stocks", () => {
	const matcher = new NewsMatcher([
		security("ZENITHBANK", "Zenith Bank Plc", "Financial Services"),
		security("ACCESSCORP", "Access Holdings Plc"),
		security("GTCO", "Guaranty Trust Holding"),
		security("TRANSCORP", "Transcorp Nigeria"),
		security("TRANSPOWER", "Transcorp Power"),
		security("TOTAL", "Total Nigeria"),
		security("CAP", "CAP Plc"),
		security("UBA", "United Bank for Africa"),
		security("SEPLAT", "Seplat Petroleum Development Co."),
		security("FIDELITYBK", "FIDELITYBK [MRF]"),
		security("BTC", "Bitcoin", null, "CRYPTO"),
	]);
	const symbols = (title: string, snippet = "", market: "NGX" | "CRYPTO" = "NGX") =>
		matcher
			.match(market, title, snippet)
			.map((m) => `${m.symbol}${m.where === "snippet" ? "~" : ""}`)
			.sort();

	it("derives sensible aliases from listed names", () => {
		assert.deepEqual(nameAliases("Guaranty Trust Holding"), ["Guaranty Trust Holding", "Guaranty Trust"]);
		assert.deepEqual(nameAliases("Zenith Bank Plc"), ["Zenith Bank"]);
		assert.deepEqual(nameAliases("Access Holdings Plc"), ["Access Holdings"]);
		assert.deepEqual(nameAliases("FIDELITYBK [MRF]"), []);
	});

	it("links by company name, known nickname and capitalised ticker", () => {
		assert.deepEqual(symbols("Zenith Bank posts record profit"), ["ZENITHBANK"]);
		assert.deepEqual(symbols("GTBank and UBA raise lending rates"), ["GTCO", "UBA"]);
		assert.deepEqual(symbols("Why SEPLAT shares rallied"), ["SEPLAT"]);
		assert.deepEqual(symbols("Access Holdings completes share offer"), ["ACCESSCORP"]);
	});

	it("marks a snippet-only mention as weaker", () => {
		assert.deepEqual(symbols("Banks lift lending rates", "Zenith Bank was among them."), ["ZENITHBANK~"]);
	});

	it("doesn't link everyday words or look-alike names", () => {
		assert.deepEqual(symbols("Total output rose as access to credit widened"), []);
		assert.deepEqual(symbols("The cap on interest rates stays"), []);
		assert.deepEqual(symbols("Zenith of the season for banks, uba is a village"), []);
		// The exchange-prefixed form is unambiguous.
		assert.deepEqual(symbols("Shares of (NGX: CAP) rose"), ["CAP"]);
	});

	it("treats a market recap that lists tickers in its body as being about the market", () => {
		const all = matcher.match("NGX", "NGX opens week bullish", "Gainers: Zenith Bank, Seplat and Access Holdings led.");
		assert.equal(all.length, 3);
		assert.deepEqual(subjectsOf(all), []);
		const named = matcher.match("NGX", "Zenith Bank profit jumps", "Seplat also reported.");
		assert.deepEqual(
			subjectsOf(named).map((m) => m.symbol),
			["ZENITHBANK"],
		);
		assert.equal(subjectsOf(matcher.match("NGX", "Banks lift rates", "Only Zenith Bank was named.")).length, 1);
	});

	it("tells money news from general news", () => {
		assert.equal(looksFinancial("CBN holds interest rate at 27.5%"), true);
		assert.equal(looksFinancial("Kaduna recovers 500,000 hectares of farmland"), false);
		assert.equal(looksFinancial("Don’t ignore persistent headaches, researchers tell pregnant women"), false);
	});

	it("prefers the longer company name", () => {
		assert.deepEqual(symbols("Transcorp Power signs new deal"), ["TRANSPOWER"]);
		assert.deepEqual(symbols("Transcorp posts results"), ["TRANSCORP"]);
	});

	it("only matches securities of the feed's own market", () => {
		assert.deepEqual(symbols("Bitcoin tops $100k", "", "NGX"), []);
		assert.deepEqual(symbols("Bitcoin tops $100k", "", "CRYPTO"), ["BTC"]);
	});
});

describe("news service", () => {
	let db: Database;
	before(async () => {
		db = await memoryDb();
		await seed(db, [
			{ s: security("ZENITHBANK", "Zenith Bank Plc"), closes: [10, 11] },
			{ s: security("GTCO", "Guaranty Trust Holding"), closes: [10, 11] },
			{ s: security("AAPL", "Apple Inc.", null, "US"), closes: [10, 11] },
		]);
	});
	after(async () => {
		await db.close();
		await dropTestDatabases();
	});

	const fetchers = {
		async feed(feed: NewsFeed) {
			if (feed.id === "businessday") throw new Error("blocked");
			return feed.market === "NGX" ? parseFeed(RSS, NOW) : [];
		},
		async yahoo(_ticker: string) {
			return parseFeed(
				"<rss><channel><item><title>Apple shares slump on weak iPhone demand</title><link>https://finance.yahoo.com/news/apple-1.html?.tsrc=rss</link><pubDate>Mon, 30 Nov 2026 12:00:00 +0000</pubDate></item></channel></rss>",
				NOW,
			);
		},
	};

	it("stores stories once, links them, scores them and survives a failing feed", async () => {
		const svc = new NewsService(db, fetchers);
		const first = await svc.sync(NOW);
		assert.deepEqual(first.feeds, { ok: 5, failed: 1 });
		// The working NGX feeds carry the same URLs, stored once. "Future dated story" is general news, so it's dropped;
		// the Zenith and naira stories stay. Plus Apple from Yahoo.
		assert.equal(first.stories, 2 + 1);
		assert.equal(first.linked, 1 + 1);
		assert.equal(first.tickers, 1);

		const again = await svc.sync(NOW);
		assert.equal(again.stories, 0);
		assert.equal(again.tickers, 0, "tickers rest between reads");

		const zenith = await svc.forSecurity("NGX", "ZENITHBANK");
		assert.equal(zenith.length, 1);
		assert.ok(zenith[0] && zenith[0].sentiment > 0.5);
		assert.equal(zenith[0]?.publishedAt, "2026-11-30 18:45:53");

		const apple = await svc.forSecurity("US", "AAPL");
		assert.equal(apple.length, 1);
		assert.ok(apple[0] && apple[0].sentiment < 0);
		assert.equal(apple[0]?.source, "Yahoo Finance");
	});

	it("reads only the feeds an operator allows", async () => {
		const read: string[] = [];
		const only = NEWS_FEEDS.filter((f) => f.id === "nairametrics");
		const svc = new NewsService(
			db,
			{
				async feed(feed: NewsFeed) {
					read.push(feed.id);
					return [];
				},
				async yahoo() {
					return [];
				},
			},
			only,
		);
		const r = await svc.sync(NOW);
		assert.deepEqual(read, ["nairametrics"]);
		assert.equal(r.feeds.ok, 1);
	});

	it("skips Yahoo per-ticker feeds when they're switched off", async () => {
		const asked: string[] = [];
		const svc = new NewsService(
			db,
			{
				async feed() {
					return [];
				},
				async yahoo(t: string) {
					asked.push(t);
					return [];
				},
			},
			[],
			false,
		);
		const r = await svc.sync(NOW);
		assert.deepEqual(asked, []);
		assert.equal(r.tickers, 0);
	});

	it("summarises recent tone with a minimum number of stories", async () => {
		const svc = new NewsService(db, fetchers);
		assert.deepEqual(await svc.context("NGX", "GTCO", 7, NOW), { count: 0, score: null, tone: "none", days: 7 });
		assert.equal((await svc.context("NGX", "ZENITHBANK", 7, NOW)).tone, "thin");
		assert.equal(describeTone(3, 0.4).tone, "positive");
		assert.equal(describeTone(3, -0.4).tone, "negative");
		assert.equal(describeTone(5, 0.05).tone, "neutral");
		// Old stories fall out of the window.
		assert.equal((await svc.context("NGX", "ZENITHBANK", 7, new Date("2027-01-15T00:00:00Z"))).tone, "none");
	});

	it("lists a market's stories newest first, pages and filters to chosen stocks", async () => {
		const items = await db.news.list({ market: "NGX", limit: 10 });
		assert.equal(items.length, 2);
		assert.ok(items.every((_, n) => n === 0 || (items[n - 1]?.publishedAt ?? "") >= (items[n]?.publishedAt ?? "")));
		const mine = await db.news.list({ only: [{ exchange: "NGX", symbol: "ZENITHBANK" }] });
		assert.equal(mine.length, 1);
		assert.deepEqual(await db.news.list({ only: [] }), []);
		const older = await db.news.list({ market: "NGX", before: "2026-11-30 12:00:00" });
		assert.ok(older.length > 0 && older.every((i) => i.publishedAt < "2026-11-30 12:00:00"));
	});
});
