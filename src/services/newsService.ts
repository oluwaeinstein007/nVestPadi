import { NewsMatcher, looksFinancial, subjectsOf } from "../analysis/newsMatch.js";
/**
 * Keeps market news up to date and answers "what's being said about this stock?".
 *
 * Each sync reads the publisher feeds (`markets/news.ts`), links every story to the securities it names, scores its
 * tone from the wording and stores headline, snippet and link. Per-ticker Yahoo feeds then top up the stocks people
 * actually follow (watchlists, portfolios, community posts) that the general feeds say little about, a bounded number
 * per run, least recently fetched first.
 */
import { scoreText, toneOf } from "../analysis/sentiment.js";
import { errorMessage, logger } from "../lib/logger.js";
import { mapLimit } from "../lib/util.js";
import { NEWS_FEEDS, type NewsArticle, type NewsFeed, fetchFeed, fetchYahooNews, urlHash } from "../markets/news.js";
import type { Exchange } from "../markets/types.js";
import type { Database } from "../storage/database.js";
import { timestamp } from "../storage/driver.js";
import type { NewsItem, NewsTone } from "../storage/repositories/news.js";
import type { User } from "../storage/repositories/users.js";

export interface NewsFetchers {
	feed(feed: NewsFeed): Promise<NewsArticle[]>;
	/** Yahoo Finance headlines for a ticker such as `AAPL` or `BTC-USD`. */
	yahoo(ticker: string): Promise<NewsArticle[]>;
}

const NETWORK: NewsFetchers = { feed: fetchFeed, yahoo: fetchYahooNews };

export interface NewsSyncResult {
	feeds: { ok: number; failed: number };
	/** Stories stored for the first time. */
	stories: number;
	/** Of those, stories about at least one listed security. */
	linked: number;
	/** Tickers topped up from Yahoo. */
	tickers: number;
}

/** Stories older than this aren't stored (feeds mostly carry the last few days anyway). */
const MAX_AGE_DAYS = 14;
/** Stories are kept this long: tone is later compared with what the price did, which needs history. */
const KEEP_DAYS = 400;
/** Per-ticker feeds read per sync, and how long a ticker rests between reads. */
const TICKERS_PER_SYNC = 20;
const TICKER_REST_MS = 55 * 60_000;
const SYNC_KEY = "news:last-sync";
const tickerKey = (exchange: Exchange, symbol: string) => `news:ticker:${exchange}:${symbol}`;

/** What the recent news about one security adds up to. */
export interface NewsContext {
	/** Stories in the window. */
	count: number;
	/** Average tone, -1 to +1; null with no stories. */
	score: number | null;
	/** `none`: no stories. `thin`: one story, too few to call a tone. */
	tone: "positive" | "negative" | "neutral" | "thin" | "none";
	days: number;
}

export const NEWS_WINDOW_DAYS = 7;
/** Stories needed before the average counts as a tone. */
export const MIN_STORIES = 2;

export function describeTone(count: number, average: number | null, days = NEWS_WINDOW_DAYS): NewsContext {
	if (count === 0 || average === null) return { count: 0, score: null, tone: "none", days };
	const score = Math.round(average * 100) / 100;
	if (count < MIN_STORIES) return { count, score, tone: "thin", days };
	return { count, score, tone: toneOf(score), days };
}

export class NewsService {
	constructor(
		private readonly db: Database,
		private readonly fetch: NewsFetchers = NETWORK,
		/** Which feeds to read; an operator can drop any publisher with `NEWS_SOURCES`. */
		private readonly feeds: NewsFeed[] = NEWS_FEEDS,
		/** Also read Yahoo Finance's per-ticker feeds. */
		private readonly yahoo = true,
	) {}

	async sync(now = new Date()): Promise<NewsSyncResult> {
		const securities = await this.db.market.allSymbols();
		const matcher = new NewsMatcher(securities);
		const result: NewsSyncResult = { feeds: { ok: 0, failed: 0 }, stories: 0, linked: 0, tickers: 0 };
		const oldest = now.getTime() - MAX_AGE_DAYS * 86_400_000;

		const store = async (articles: NewsArticle[], source: string, market: Exchange, broad = false) => {
			for (const a of articles) {
				const published = Date.parse(a.publishedAt);
				if (Number.isNaN(published) || published < oldest) continue;
				// Even the per-ticker Yahoo feeds are matched on the text: they carry plenty of loosely related stories.
				const links = subjectsOf(matcher.match(market, a.title, a.snippet)).map(({ exchange, symbol }) => ({
					exchange,
					symbol,
				}));
				if (broad && links.length === 0 && !looksFinancial(`${a.title} ${a.snippet}`)) continue;
				const saved = await this.db.news.save(
					{
						urlHash: urlHash(a.url),
						url: a.url,
						title: a.title,
						source,
						market,
						snippet: a.snippet || null,
						publishedAt: timestamp(new Date(published)),
						sentiment: scoreText(a.title, a.snippet),
					},
					links,
				);
				if (saved.isNew) {
					result.stories++;
					if (links.length) result.linked++;
				}
			}
		};

		await mapLimit(this.feeds, 3, async (feed) => {
			try {
				await store(await this.fetch.feed(feed), feed.name, feed.market, feed.broad);
				result.feeds.ok++;
			} catch (err) {
				result.feeds.failed++;
				logger.warn("news feed failed", { feed: feed.id, error: errorMessage(err) });
			}
		});

		for (const t of this.yahoo ? await this.tickersDue(now) : []) {
			try {
				const yahoo = t.exchange === "CRYPTO" ? `${t.symbol}-USD` : t.symbol;
				await store(await this.fetch.yahoo(yahoo), "Yahoo Finance", t.exchange);
				result.tickers++;
			} catch (err) {
				logger.debug("ticker news failed", { ticker: t.symbol, error: errorMessage(err) });
			}
			// Rest the ticker even on failure, so a coin Yahoo doesn't carry isn't retried every sync.
			await this.db.jobs.set(tickerKey(t.exchange, t.symbol), now.toISOString());
		}

		await this.db.news.purge(timestamp(new Date(now.getTime() - KEEP_DAYS * 86_400_000)));
		await this.db.jobs.set(SYNC_KEY, now.toISOString());
		return result;
	}

	/** US stocks and coins to read from Yahoo: those people follow first, then the rest, least recently read first. */
	private async tickersDue(now: Date): Promise<{ exchange: Exchange; symbol: string }[]> {
		const eligible = (t: { exchange: Exchange }) => t.exchange === "US" || t.exchange === "CRYPTO";
		const wanted = new Map<string, { exchange: Exchange; symbol: string }>();
		const add = (list: { exchange: Exchange; symbol: string }[]) => {
			for (const t of list) if (eligible(t)) wanted.set(`${t.exchange}:${t.symbol}`, t);
		};
		add(await this.db.news.watched(60));
		add(await this.db.community.activeSymbols(14, 20));
		// Everything in the US list is a big-name stock worth covering; of the coins, the first (largest) few.
		add(await this.db.news.largest("US", 40));
		add(await this.db.news.largest("CRYPTO", 10));
		const due: { t: { exchange: Exchange; symbol: string }; last: number; order: number }[] = [];
		let order = 0;
		for (const t of wanted.values()) {
			const last = Date.parse((await this.db.jobs.get(tickerKey(t.exchange, t.symbol))) ?? "") || 0;
			if (now.getTime() - last >= TICKER_REST_MS) due.push({ t, last, order: order++ });
		}
		// Never read first (0), then oldest; ties keep the "followed first" order they were added in.
		return due
			.sort((a, b) => a.last - b.last || a.order - b.order)
			.slice(0, TICKERS_PER_SYNC)
			.map((d) => d.t);
	}

	/** Recent stories about one security. */
	forSecurity(exchange: Exchange, symbol: string, limit = 15): Promise<NewsItem[]> {
		return this.db.news.list({ exchange, symbol, limit });
	}

	/** The market's stories, or just those about the member's watchlist and portfolio. */
	async feed(
		user: User,
		options: { market?: Exchange; scope?: "all" | "mine"; before?: string; limit?: number },
	): Promise<NewsItem[]> {
		const only = options.scope === "mine" ? await this.db.news.heldBy(user.id) : undefined;
		return this.db.news.list({ market: options.market, only, before: options.before, limit: options.limit });
	}

	/** What the last `days` days of news add up to for one security. */
	async context(exchange: Exchange, symbol: string, days = NEWS_WINDOW_DAYS, now = new Date()): Promise<NewsContext> {
		const since = timestamp(new Date(now.getTime() - days * 86_400_000));
		const tone = (await this.db.news.toneSince(exchange, since)).get(symbol);
		return describeTone(tone?.count ?? 0, tone?.average ?? null, days);
	}

	async status(): Promise<{ lastSync: string | null; stories: number; linked: number; since: string | null }> {
		return { lastSync: await this.db.jobs.get(SYNC_KEY), ...(await this.db.news.stats()) };
	}
}

export type { NewsTone };
