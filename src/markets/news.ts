/**
 * Market news from publishers' own RSS feeds.
 *
 * Only the headline, a short snippet and the link are kept: the story itself stays on the publisher's site, and
 * every item links back to it. Nigerian business feeds cover NGX; crypto feeds cover coins; Yahoo Finance's
 * per-ticker feed covers US stocks and the larger coins. Which stocks a story is about is decided by
 * `analysis/newsMatch.ts` (feeds) or by the ticker asked for (Yahoo).
 *
 * Google News RSS is deliberately not used: its feeds are licensed for personal feed readers only.
 */
import * as cheerio from "cheerio";
import { getText } from "../lib/http.js";
import { sha256 } from "../lib/util.js";
import type { Exchange } from "./types.js";

export interface NewsFeed {
	id: string;
	name: string;
	url: string;
	/** The market this feed is about, and the only one its stories are matched against. */
	market: Exchange;
	/** Also carries general news: keep only stories that are about a listed company or look financial. */
	broad?: boolean;
}

export const NEWS_FEEDS: NewsFeed[] = [
	{ id: "nairametrics", name: "Nairametrics", url: "https://nairametrics.com/feed/", market: "NGX", broad: true },
	{ id: "businessday", name: "BusinessDay", url: "https://businessday.ng/feed/", market: "NGX", broad: true },
	{ id: "punch-business", name: "Punch", url: "https://punchng.com/topics/business/feed/", market: "NGX", broad: true },
	{
		id: "premiumtimes-business",
		name: "Premium Times",
		url: "https://www.premiumtimesng.com/category/business/feed",
		market: "NGX",
		broad: true,
	},
	{ id: "cointelegraph", name: "Cointelegraph", url: "https://cointelegraph.com/rss", market: "CRYPTO" },
	{ id: "coindesk", name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/", market: "CRYPTO" },
];

/**
 * Id of the Yahoo Finance per-ticker feeds in `NEWS_SOURCES`. Yahoo's terms allow its RSS feeds only with the content
 * unmodified, attributed and linked back, forbid reuse of its services "for any commercial purpose" without permission,
 * and let Yahoo withdraw a feed at any time. So a hosted (cloud) deployment leaves it off unless the operator opts in.
 */
export const YAHOO_SOURCE = "yahoo";

export interface NewsArticle {
	title: string;
	url: string;
	/** Short plain-text lead, at most `SNIPPET_CHARS`. */
	snippet: string;
	/** ISO 8601. */
	publishedAt: string;
}

export const SNIPPET_CHARS = 300;

/** Tracking parameters that make one story look like many. */
const TRACKING = /^(utm_|fbclid|gclid|mc_|ref$|\.tsrc|guccounter|guce_)/i;

/** The same story's URL however it was shared: no tracking parameters, fragment or trailing slash. */
export function canonicalUrl(raw: string): string {
	try {
		const u = new URL(raw.trim());
		u.hash = "";
		u.hostname = u.hostname.toLowerCase();
		for (const key of [...u.searchParams.keys()]) if (TRACKING.test(key)) u.searchParams.delete(key);
		u.searchParams.sort();
		const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
		return `${u.protocol}//${u.host}${path}${u.search}`;
	} catch {
		return raw.trim();
	}
}

export const urlHash = (url: string): string => sha256(canonicalUrl(url));

function plain(html: string): string {
	const text = cheerio.load(`<div>${html}</div>`).text();
	return text.replace(/\s+/g, " ").trim();
}

function shorten(text: string): string {
	if (text.length <= SNIPPET_CHARS) return text;
	const cut = text.slice(0, SNIPPET_CHARS);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), SNIPPET_CHARS - 40))}…`;
}

function isoOrNull(value: string | undefined): string | null {
	if (!value) return null;
	const ms = Date.parse(value.trim());
	return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Parse an RSS 2.0 or Atom feed into articles. Items without a title, link or date are dropped. */
export function parseFeed(xml: string, now = new Date()): NewsArticle[] {
	// Some servers pad or prefix the document; start at the first tag.
	const start = xml.indexOf("<");
	const $ = cheerio.load(start > 0 ? xml.slice(start) : xml, { xmlMode: true });
	const out: NewsArticle[] = [];
	const push = (title: string, link: string, summary: string, date: string | null) => {
		const t = plain(title);
		const url = link.trim();
		if (!t || !/^https?:\/\//i.test(url) || !date) return;
		// A date in the future is a feed bug; treat the story as just published.
		const published = Date.parse(date) > now.getTime() ? now.toISOString() : date;
		out.push({ title: t, url, snippet: shorten(plain(summary)), publishedAt: published });
	};
	$("item").each((_, el) => {
		const item = $(el);
		push(
			item.children("title").text(),
			item.children("link").text() || item.children("guid").text(),
			item.children("description").text() || item.children("content\\:encoded").text(),
			isoOrNull(item.children("pubDate").text() || item.children("dc\\:date").text()),
		);
	});
	$("entry").each((_, el) => {
		const entry = $(el);
		const link = entry.children("link[rel='alternate']").attr("href") ?? entry.children("link").attr("href") ?? "";
		push(
			entry.children("title").text(),
			link,
			entry.children("summary").text() || entry.children("content").text(),
			isoOrNull(entry.children("published").text() || entry.children("updated").text()),
		);
	});
	return out;
}

export async function fetchFeed(feed: NewsFeed): Promise<NewsArticle[]> {
	return parseFeed(await getText(feed.url, { retries: 1, timeoutMs: 15_000 }));
}

/** Yahoo Finance's headline feed for one ticker (US symbols as-is, coins as `BTC-USD`). */
export function yahooNewsUrl(yahooSymbol: string): string {
	return `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(yahooSymbol)}&region=US&lang=en-US`;
}

export async function fetchYahooNews(yahooSymbol: string): Promise<NewsArticle[]> {
	return parseFeed(await getText(yahooNewsUrl(yahooSymbol), { retries: 1, timeoutMs: 15_000 }));
}
