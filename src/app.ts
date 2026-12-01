/**
 * Composition root: builds every service from config. Shared by the CLI and
 * the HTTP server so both behave identically.
 */
import { type AIProvider, createAIProvider } from "./ai/provider.js";
import { configureCosts } from "./analysis/costs.js";
import { type Config, describeDatabase } from "./config.js";
import { TelegramClient } from "./integrations/telegram.js";
import { errorMessage, logger } from "./lib/logger.js";
import { CoinGecko } from "./markets/coingecko.js";
import { NEWS_FEEDS, YAHOO_SOURCE } from "./markets/news.js";
import type { Exchange } from "./markets/types.js";
import { AccountService } from "./services/accountService.js";
import { AlertService, type TriggeredAlert } from "./services/alertService.js";
import { AuthService } from "./services/authService.js";
import { BackfillJob } from "./services/backfillJob.js";
import { BillingService } from "./services/billingService.js";
import { BotService } from "./services/botService.js";
import { CommunityService } from "./services/communityService.js";
import { DigestService } from "./services/digestService.js";
import { DisclosureService } from "./services/disclosureService.js";
import { FundingService } from "./services/fundingService.js";
import { InsiderService } from "./services/insiderService.js";
import { InsightService } from "./services/insightService.js";
import { KnowledgeBase } from "./services/knowledgeBase.js";
import { LiveService } from "./services/liveService.js";
import { MacroService } from "./services/macroService.js";
import { type Mailer, createMailer } from "./services/mailer.js";
import { MarketService, type SyncResult } from "./services/marketService.js";
import { NewsService } from "./services/newsService.js";
import { Notifier } from "./services/notifier.js";
import { PayoutService } from "./services/payoutService.js";
import { PortfolioService } from "./services/portfolioService.js";
import { type LedgerUpdate, SignalLedger } from "./services/signalLedger.js";
import { SizingService } from "./services/sizingService.js";
import { WatchlistService } from "./services/watchlistService.js";
import { Database } from "./storage/database.js";
import { VectorStore } from "./storage/vectorStore.js";

export interface App {
	config: Config;
	db: Database;
	ai: AIProvider | null;
	vectors: VectorStore | null;
	mailer: Mailer;
	kb: KnowledgeBase;
	market: MarketService;
	live: LiveService;
	insights: InsightService;
	notifier: Notifier;
	alerts: AlertService;
	watchlists: WatchlistService;
	auth: AuthService;
	accounts: AccountService;
	billing: BillingService;
	portfolio: PortfolioService;
	digests: DigestService;
	/** The live track record of every signal shown. */
	ledger: SignalLedger;
	/** "How much should I buy?" from the stop distance and the risk the user accepts. */
	sizing: SizingService;
	/** NGX filings and dividends. */
	disclosures: DisclosureService;
	/** Admin-triggered price-history backfill with progress. */
	backfill: BackfillJob;
	/** Per-stock discussion: posts, comments, likes. */
	community: CommunityService;
	/** Market news from publisher feeds, with a rough tone per story. */
	news: NewsService;
	funding: FundingService;
	insiders: InsiderService;
	/** US dividend calendar and crypto staking yields. */
	payouts: PayoutService;
	/** USD/NGN, Nigerian inflation and T-bill rates (naira reality). */
	macro: MacroService;
	bots: BotService;
	/** Server-wide Telegram bot, when TELEGRAM_BOT_TOKEN is set. */
	telegram: TelegramClient | null;
	/**
	 * Sync one or more exchanges, update the signal ledger, then evaluate alerts. Partial failures are reported, not
	 * thrown.
	 */
	syncAndAlert(
		exchanges: Exchange[],
		options?: { symbols?: string[]; index?: boolean },
	): Promise<{
		results: SyncResult[];
		errors: { exchange: Exchange; error: string }[];
		triggered: TriggeredAlert[];
		ledger: LedgerUpdate[];
	}>;
	doctor(): Promise<HealthCheck[]>;
	/** Resolves once background work started by a sync (insider purchases, US dividend calendar) has finished. */
	idle(): Promise<void>;
	close(): Promise<void>;
}

export interface HealthCheck {
	name: string;
	status: "ok" | "warn" | "off" | "error";
	detail: string;
}

export async function createApp(config: Config, overrides: { mailer?: Mailer } = {}): Promise<App> {
	configureCosts(config.costs);
	const db = await Database.open(config.database);
	const ai = createAIProvider(config.ai);
	const vectors = config.qdrant ? new VectorStore(config.qdrant) : null;
	const mailer = overrides.mailer ?? createMailer(config.email);
	const kb = new KnowledgeBase(db, ai, vectors);
	const coingecko = new CoinGecko(config.coingeckoApiKey);
	const market = new MarketService(db, kb, { usSymbols: config.markets.usSymbols, coingecko });
	const live = new LiveService(db, coingecko);
	const telegram = config.telegram ? new TelegramClient(config.telegram.botToken) : null;
	const insights = new InsightService(db, ai, kb, market);
	const notifier = new Notifier(mailer, telegram, config.mode, config.appUrl);
	const alerts = new AlertService(db, notifier, config.mode);
	const watchlists = new WatchlistService(db, market, config.mode);
	const auth = new AuthService(db, mailer, config);
	const accounts = new AccountService(db, auth, notifier, watchlists, config.mode);
	const billing = new BillingService(db, config.billing, config.appUrl, config.mode);
	const portfolio = new PortfolioService(db, market, config.mode);
	const digests = new DigestService(db, notifier, watchlists, portfolio, {
		telegram,
		telegramChatId: config.telegram?.broadcastChatId ?? null,
		discordWebhookUrl: config.discord.broadcastWebhookUrl,
		appUrl: config.appUrl,
	});

	const ledger = new SignalLedger(db);
	const sizing = new SizingService(db, market);
	const disclosures = new DisclosureService(db, ai, (user) => accounts.meterAiQuestion(user));
	const community = new CommunityService(db, config.mode);
	const news = new NewsService(
		db,
		undefined,
		NEWS_FEEDS.filter((f) => config.newsSources.includes(f.id)),
		config.newsSources.includes(YAHOO_SOURCE),
	);
	const funding = new FundingService(db);
	// Stocks discovered through CEO/CFO buying get two years of history, so the insider rule can judge them.
	const insiders = new InsiderService(db, config.secUserAgent, undefined, undefined, (symbol) =>
		market.loadHistory(symbol, { exchange: "US", range: "2y" }),
	);
	const payouts = new PayoutService(db);
	const macro = new MacroService(db);

	for (const warning of config.warnings) logger.warn(warning);

	// Work a sync starts but doesn't wait for. The server just lets it run; a one-shot CLI command waits for it
	// (`idle`) before closing the database, or the work would fail halfway with "database is not open".
	const pending = new Set<Promise<unknown>>();
	const inBackground = (label: string, task: () => Promise<unknown>) => {
		const run = task().catch((err) => logger.warn(`${label} failed`, { error: errorMessage(err) }));
		pending.add(run);
		void run.finally(() => pending.delete(run));
	};

	const app: App = {
		config,
		db,
		ai,
		vectors,
		mailer,
		kb,
		market,
		live,
		insights,
		notifier,
		alerts,
		watchlists,
		auth,
		accounts,
		billing,
		portfolio,
		digests,
		ledger,
		sizing,
		disclosures,
		backfill: new BackfillJob(market),
		community,
		news,
		funding,
		insiders,
		payouts,
		macro,
		telegram,
		// Assigned below: the bot needs the finished app.
		bots: undefined as unknown as BotService,

		async syncAndAlert(exchanges, options = {}) {
			const results: SyncResult[] = [];
			const errors: { exchange: Exchange; error: string }[] = [];
			for (const exchange of exchanges) {
				try {
					results.push(await market.sync(exchange, options));
				} catch (err) {
					logger.error(`${exchange} sync failed`, { error: errorMessage(err) });
					errors.push({ exchange, error: errorMessage(err) });
				}
			}
			// The crypto signal rule reads futures funding: fetch any finished days still missing (no request once
			// yesterday is stored). A failure only leaves crypto signals without fresh data.
			if (results.some((r) => r.exchange === "CRYPTO")) {
				await funding.sync().catch((err) => logger.warn("crypto funding sync failed", { error: errorMessage(err) }));
			}
			// The US insider rule reads insider purchases: refreshed at most every few hours, in the background (a first
			// run with SEC EDGAR reads hundreds of filings and takes minutes; the next scan picks the new data up).
			if (results.some((r) => r.exchange === "US")) {
				inBackground("insider purchases sync", () => insiders.sync());
				// The US dividend calendar is a few dozen small requests, refreshed at most every few hours.
				inBackground("US dividend calendar sync", () => payouts.sync());
			}
			// The naira's dollar rate, inflation and T-bill rates: a few small requests, at most every few hours.
			if (results.some((r) => r.exchange === "NGX")) inBackground("naira data sync", () => macro.sync());
			const updates: LedgerUpdate[] = [];
			for (const r of results) {
				try {
					updates.push(await ledger.update(r.exchange));
				} catch (err) {
					logger.error(`${r.exchange} signal ledger update failed`, { error: errorMessage(err) });
				}
			}
			const triggered = await alerts.check();
			await db.users.purgeExpired();
			return { results, errors, triggered, ledger: updates };
		},

		async doctor() {
			const checks: HealthCheck[] = [];
			const stats = await db.stats();
			checks.push({
				name: "Mode",
				status: "ok",
				detail: `${config.mode} · ${config.appUrl}`,
			});
			checks.push({
				name: "Database",
				status: "ok",
				detail: `${describeDatabase(config.database)} — schema v${await db.schemaVersion()}, ${stats.securities} securities, ${stats.prices} price rows${stats.lastPriceDate ? `, latest ${stats.lastPriceDate}` : ""}`,
			});

			const signup = await auth.signupStatus();
			checks.push({
				name: "Accounts",
				status: stats.users === 0 ? "warn" : "ok",
				detail:
					stats.users === 0
						? `No accounts yet — sign up at ${config.appUrl}/signup (the first account becomes the owner)`
						: `${stats.users} account${stats.users === 1 ? "" : "s"} · sign-up ${signup.open ? "open" : "closed"}`,
			});

			checks.push({
				name: "Email",
				status: mailer.delivers ? "ok" : config.mode === "cloud" ? "error" : "warn",
				detail: mailer.delivers
					? `Resend · from ${config.email?.from}`
					: "Not configured — verification/reset links are written to the server log. Set RESEND_API_KEY + EMAIL_FROM",
			});

			if (!ai) {
				checks.push({
					name: "AI provider",
					status: "off",
					detail: "Set AI_PROVIDER and AI_API_KEY to enable ask/search/ingest",
				});
			} else {
				try {
					const [v] = await ai.embed(["health check"], "query");
					checks.push({
						name: "AI provider",
						status: "ok",
						detail: `${ai.name} · chat ${ai.chatModel} · embeddings ${ai.embeddingModel} (${v?.length} dims)`,
					});
				} catch (err) {
					checks.push({ name: "AI provider", status: "error", detail: errorMessage(err) });
				}
			}

			if (!vectors) {
				checks.push({
					name: "Qdrant",
					status: "off",
					detail: "Set QDRANT_URL to enable semantic search and document ingestion",
				});
			} else {
				try {
					const info = await vectors.describe();
					checks.push({
						name: "Qdrant",
						status: "ok",
						detail: info
							? `collection "${vectors.collectionName}" — ${info.points} points, ${info.dimension} dims`
							: `connected; collection "${vectors.collectionName}" will be created on first ingest`,
					});
				} catch (err) {
					checks.push({ name: "Qdrant", status: "error", detail: errorMessage(err) });
				}
			}

			if (!telegram) {
				checks.push({
					name: "Telegram",
					status: "off",
					detail: "Set TELEGRAM_BOT_TOKEN to offer a bot, alerts and digests",
				});
			} else {
				try {
					const username = await telegram.botUsername();
					checks.push({
						name: "Telegram",
						status: "ok",
						detail: `@${username} · ${config.telegram?.webhookSecret && config.auth.secureCookies ? "webhook" : "polling"}${config.telegram?.broadcastChatId ? ` · digests → ${config.telegram.broadcastChatId}` : " · no broadcast chat (TELEGRAM_CHAT_ID)"}`,
					});
				} catch (err) {
					checks.push({ name: "Telegram", status: "error", detail: errorMessage(err) });
				}
			}
			checks.push({
				name: "Discord",
				status: config.discord.app || config.discord.broadcastWebhookUrl ? "ok" : "off",
				detail:
					[
						config.discord.broadcastWebhookUrl && "digests → channel webhook",
						config.discord.app && `slash commands at ${config.appUrl}/api/integrations/discord`,
					]
						.filter(Boolean)
						.join(" · ") ||
					"Set DISCORD_WEBHOOK_URL for digests, DISCORD_APPLICATION_ID + DISCORD_PUBLIC_KEY for slash commands",
			});
			checks.push({
				name: "News",
				status: config.news ? "ok" : "off",
				detail: config.news
					? `${config.newsSources.join(", ")} while \`serve --sync-every\` runs${config.newsSources.includes(YAHOO_SOURCE) ? "" : " · Yahoo Finance off (add yahoo to NEWS_SOURCES to opt in; check its terms first)"}`
					: "NEWS=false",
			});
			checks.push({
				name: "Digests",
				status: config.digests ? "ok" : "off",
				detail: config.digests
					? "Daily market + personal digests (NGX 15:00, US 21:30, crypto 07:00 UTC) while `serve` runs"
					: "DAILY_DIGEST=false",
			});

			if (config.mode === "cloud") {
				checks.push({
					name: "Billing",
					status: billing.enabled ? "ok" : "warn",
					detail: billing.enabled
						? `Paystack · plan ${config.billing?.planCode} · webhook ${config.appUrl}/api/billing/webhook`
						: "Not configured — everyone stays on Free. Set PAYSTACK_SECRET_KEY + PAYSTACK_PLAN_CODE",
				});
			}

			const exposed = config.server.host !== "127.0.0.1" && config.server.host !== "localhost";
			checks.push({
				name: "API server",
				status: exposed && !config.auth.secureCookies && config.env === "production" ? "warn" : "ok",
				detail: `${config.server.host}:${config.server.port}${exposed && !config.auth.secureCookies ? " · serve it over HTTPS (APP_URL=https://…) before exposing it" : ""}`,
			});

			for (const warning of config.warnings) checks.push({ name: "Config", status: "warn", detail: warning });
			return checks;
		},

		async idle() {
			while (pending.size) await Promise.allSettled([...pending]);
		},

		close() {
			return db.close();
		},
	};
	app.bots = new BotService(app);
	return app;
}
