# Upgrading

## v3.11 → v3.12 (naira reality, broker links, review fixes)

No migration. The naira data is stored in the existing `market_events` table.

- **Naira reality:** with each NGX sync (at most every 6 hours) the app reads the USD/NGN rate from Yahoo (`NGN=X`) and monthly inflation and T-bill auction results from the Central Bank of Nigeria's public API (`www.cbn.gov.ng/api`). Both need outbound access; until the first sync the card stays hidden. `nvest naira --sync` fetches by hand. New `GET /api/macro/ng`; `GET /api/securities/:exchange/:symbol` also returns `naira` and `brokers`; portfolio totals carry `converted`.
- **`BROKER_LINKS`** (optional) adds "Trade on …" buttons to a stock's panel. An invalid entry stops startup with the reason.
- **`nvest sync` now waits** for the insider and US dividend refreshes it starts, so a one-shot sync can take a few minutes longer the first time (they used to be cut off when the command exited, and never finished from the CLI).
- **Crypto hindsight windows count calendar days** (91/182/365): a crypto "1Y" best trade, drawdown or vs-ideal figure now covers a full year, so numbers shown before may change.
- **Price history starts after a missed reverse split.** Where a stock's close jumps to 5× or more of the day before (a consolidation the source didn't adjust for), charts, signals and hindsight use only the bars after it. Falls and crypto are never trimmed. The live track record keeps reading prices as stored, and a signal logged before such a break is only scored on the bars before it.
- `.env.example` no longer carries a filled-in `SEC_USER_AGENT`: set your own contact email.

## v3.10 → v3.11 (backfill from the dashboard)

No migration.

- **Admin Price history card** on the dashboard with a background backfill, progress bar and Stop; `GET /api/admin/history`, `POST /api/admin/history/backfill` (`{ exchange, force? }`) and `POST /api/admin/history/stop`.
- **Backfill no longer locks stocks out for the day after an outage.** A history fetch that failed for a reason other than "not found" is retried after 30 minutes (it used to wait until the next day, so a run from an unreachable network blocked a later run from a good one). Markers already written by older versions still apply until midnight: use **Retry all**, or `nvest sync ngx --backfill --retry`.

## v3.9 → v3.10 (US dividends, crypto staking, dashboard refresh)

Migrates automatically (SQLite schema 11, PostgreSQL 9): new table `listed_dividends`.

- **US dividend calendar:** read from Nasdaq's public dividend calendar for the stocks the app tracks (one small request per weekday, about two weeks back to six weeks ahead), refreshed at most every 6 hours after a US market sync, or when the calendar is opened empty. A stock's past payouts come from Yahoo the first time its panel is opened. Both need outbound access; a failure just leaves the calendar as it was.
- **Crypto staking yields** replace the dividend calendar on the Crypto tab (coins pay no dividends): the yields of the largest liquid-staking tokens, from DefiLlama, cached for an hour. New `GET /api/staking`; `GET /api/dividends` accepts `exchange=US`.
- **Signals** are no longer hidden behind a toggle: every fresh signal is shown, grouped by whether it has a track record that beats chance. `GET /api/signals` without `side` returns both sides.

## v3.8 → v3.9 (Yahoo news is opt-in in cloud mode)

- **Cloud mode no longer reads Yahoo Finance news by default**, because Yahoo's terms bar commercial reuse of its services. US stocks and most coins therefore show no news until you add `yahoo` to `NEWS_SOURCES` (or obtain permission). Self-hosted servers are unchanged. `NEWS_SOURCES` now accepts `yahoo`, and `nvest doctor` shows which sources are on.

## v3.6 → v3.8 (community, news and context factors)

Migrates automatically (SQLite schema 10, PostgreSQL 8): new tables `posts`, `comments`, `post_likes`, `reports`, `news_items`, `news_links`, and `signal_log.factors`.

- **News** is collected every 20 minutes by `serve --sync-every` (turn off with `NEWS=false`, or read only some publishers with `NEWS_SOURCES=nairametrics,businessday`). It needs outbound access to the publishers' RSS feeds and Yahoo Finance; a feed that fails is skipped and logged. `nvest news --sync` collects once by hand.
- **Community** is on for every account. In cloud mode a confirmed email is needed to post. Admins review reported posts under the community card's "Review queue".
- **Signals logged before this release** have no context readings; they simply don't count towards the evidence. Nothing about displayed chances changes until a factor clears the evidence bar on live results (30+ finished signals on each side).
- `GET /api/securities/:exchange/:symbol` now also returns `outlook` (context notes), and `/api/signals` ideas carry `factors` and `outlook`. `GET /api/status` reports `features.news`.
- Terms and Privacy gained community and news paragraphs. They are still AI-drafted: have them reviewed before running a hosted service.

## v3.5 → v3.6 (fuller dividend coverage)

Migrates automatically (SQLite schema 6, PostgreSQL 4: adds `disclosures.transcribed_at`).

- **More dividends found:** AGM notices and full-year/half-year results are now read too (results only for a board's proposed dividend, shown as "dates TBA" until a dated notice arrives). Existing installs read their past AGM notices and results on the next syncs.
- **Scanned notices are transcribed by the AI model** when `AI_PROVIDER` is set, including scans found earlier. This uses the model's PDF input (Gemini or OpenAI); a model error pauses it for 6 hours.
- `AIProvider` has a new `readPdf()` method; custom providers need to implement it.
- Repeat announcements of one payout now merge by amount (not kind), unless both carry qualification dates weeks apart.

## v3.4 → v3.5 (NGX dividends and filings)

Migrates automatically (SQLite schema 5, PostgreSQL 3: adds `disclosures` and `dividends`).

- **NGX filings and dividends** come from NGX's document library: `/api/dividends`, `/api/securities/:exchange/:symbol/{dividends,filings}`, `POST /api/filings/:id/summary`, `nvest dividends`, `nvest filings`, `/dividends`, a dividend calendar card and stock panel sections.
- **`serve --sync-every` now also syncs NGX filings every 30 minutes.** The first run backfills ~13 months (about 4,000 filings) and reads dividend notices 80 per sync.
- AI summaries of filings count as one AI question when first generated, then are cached for everyone.

## v3.3 → v3.4 (position sizing)

No migration.

- **Position sizing:** `/api/sizing`, `nvest size`, the `/size` bot command and a calculator in the stock drawer (capital and risk % are remembered in the browser only).
- **Short histories no longer get their own random-entry baseline** (fewer than 60 windows after the 200-day warm-up): `track.baseRate` is `null` and ideas and confidence fall back to the market-wide baseline. Previously a stock with ~250 sessions in an uptrend could show a 100% baseline.

## v3.2 → v3.3 (live track record, success after costs, confidence)

Migrates automatically (SQLite schema 4, PostgreSQL 2: adds the `signal_log` table); nothing is removed.

- **Success rates are now after trading costs.** `track.winRate`, `avgReturnPct`, `baseRate` and the market-wide figures are net of `TRADING_COSTS` (NGX default ≈3.3% round trip); the old gross figures are in `grossWinRate` / `grossAvgReturnPct`. Expect lower numbers, especially on NGX. `signal-buy`/`signal-sell` alert thresholds compare against the net rate.
- **Signal ideas carry `confidence`** (estimated chance of profit, 90% range, high/medium/low); `/api/securities/:exchange/:symbol` returns it for the current call. Ideas are ranked by it within each evidence tier.
- **Every signal is logged** after each sync and scored as it plays out. See `/track-record`, `nvest record` and the `/record` bot command. The ledger starts empty: the first results arrive about 20 sessions after you upgrade.
- **New optional variable:** `TRADING_COSTS` (e.g. `NGX=1.48/1.8,US=0.25/0.25,CRYPTO=0.5/0.5`).

## v3.1 → v3.2 (candles, live prices, signals with success rates)

No migration; nothing is removed.

- **PostgreSQL is supported** alongside SQLite: set `DATABASE_URL` to use it (see the README). SQLite stays the default.
- **Signals changed.** The current call (`report.call`) now comes from breakout rules with a trade plan and a measured track record; the old indicator vote is still in `report.signal` but no longer drives anything in the UI, bots or alerts. Expect fewer, different signals.
- **Live sync is on by default** when `serve --sync-every` is used: each market is re-synced every `LIVE_SYNC_MINUTES` (default `5`) while it's open. That's ~30 Yahoo requests per US sync; set `LIVE_SYNC_MINUTES=0` to keep only the regular sync.
- **New alert conditions** `signal-buy` and `signal-sell`; the threshold is the minimum past success rate (0 = any signal).
- **Crypto candles:** coins already stored with close-only history are re-fetched once from Yahoo in the background after the next sync.

## v3.0 → v3.1 (crypto, portfolio, bots and digests)

The database migrates automatically (schema v3). Nothing is removed.

- **`TELEGRAM_CHAT_ID` and `DISCORD_WEBHOOK_URL` are back** with a new meaning: server-wide broadcast channels for daily market digests. They are no longer personal alert targets. v3.0 warned if they were set; v3.1 uses them.
- **Telegram linking replaced typed chat IDs.** Users click **Connect Telegram** in Settings. Existing chat IDs keep working. `PUT /api/account/notifications` no longer accepts `telegramChatId`; use `POST /api/account/telegram/link` and `DELETE /api/account/telegram`.
- **New optional variables:** `TELEGRAM_WEBHOOK_SECRET`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DAILY_DIGEST` (default `true`), `COINGECKO_API_KEY`.
- **Personal digests are on by default** for every account (`users.daily_digest = 1`). They're only sent when the user has an active channel and something personal to report. Users can turn them off in Settings or with `/digest off`.
- **New market `CRYPTO`.** `nvest sync` (= `all`) now also syncs the top 100 coins. To skip it, sync `ngx` and `us` explicitly.
- **History:** NGX symbols are backfilled with up to 520 sessions in the background after each sync. Run `nvest sync ngx --backfill` to do them all at once (a few minutes). US history now defaults to 2 years.
- **Health check** `/api/health` now queries the database and returns `version` and `uptimeSeconds`. Every response carries an `X-Request-Id` header.

## v2 → v3 (accounts and the hosted product)

v3 turns nVestPadi from a single-user tool into a multi-user product with accounts. Your data carries over automatically.

**What happens on first start**

1. The database migrates in place (schema v1 → v2). Prices, securities and the knowledge-base ledger are untouched.
2. Your existing watchlist and alerts are kept, unowned, until the **first account is created**. That account becomes the server's owner (admin) and inherits them.
3. Create that account by opening `/signup`, or from the terminal:

   ```bash
   pnpm nvest users create you@example.com --name "Your Name"
   ```

**Environment variables**

| v2 | v3 |
|---|---|
| `API_KEY` | Removed. Sign in with an account; scripts use personal API tokens (Settings → API tokens) sent as `Authorization: Bearer nvp_…` |
| `TELEGRAM_CHAT_ID` | Removed. `TELEGRAM_BOT_TOKEN` stays server-wide; each user adds their own chat ID in Settings → Alert delivery |
| `DISCORD_WEBHOOK_URL` | Removed. Each user adds their own webhook in Settings → Alert delivery |
| — | New: `APP_MODE`, `APP_URL`, `TRUST_PROXY`, `ALLOW_SIGNUP`, `RESEND_API_KEY`, `EMAIL_FROM`, `PAYSTACK_SECRET_KEY`, `PAYSTACK_PLAN_CODE` (all optional — see `.env.example`) |

Removed variables are ignored, and `nvest doctor` warns if they're still set.

**API and CLI changes**

- Every `/api` route except `/api/health`, `/api/auth/*`, `/api/public/*` and the billing webhook now needs a session cookie or an API token.
- `POST /api/sync` moved to `POST /api/admin/sync` (admins only).
- `nvest watchlist` and `nvest alerts` act as the owner by default; pass `--user <email>` to act as someone else. `nvest alerts check` still evaluates every account's alerts.
- Browser requests that change data must come from the app's own origin (CSRF protection). Scripts using API tokens are unaffected.

## v1 → v2 (environment variables)

| v1 | v2+ |
|---|---|
| `LLM_PROVIDER`, `EMBEDDING_PROVIDER`, `USE_OPENAI_EMBEDDING` | `AI_PROVIDER` |
| `LLM_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` | `AI_API_KEY` |
| `GOOGLE_EMBEDDING_MODEL` | `AI_EMBEDDING_MODEL` |
| `EMBEDDING_VECTOR_SIZE` | removed (auto-detected); `AI_EMBEDDING_DIMENSIONS` if needed |
| `QDRANT_HOST`, `QDRANT_KEY`, `QDRANT_COLLECTION_NAME` | `QDRANT_URL`, `QDRANT_API_KEY`, `QDRANT_COLLECTION` |
| `QDRANT_ENABLED` | removed (enabled when `QDRANT_URL` is set) |
| `SERVER_PORT`, `ENV`, `DATABASE_URL` | `PORT`, `NODE_ENV`, `DATABASE_PATH` |
| `ALARMS_WHOOK_URL` | `DISCORD_WEBHOOK_URL` |
| `NGX_PAGES`, `US_HISTORY_RANGE` | removed (automatic pagination; `history --range`) |
| `MAX_CONCURRENCY`, `CHROME_PATH_ON_HOST`, `GOOGLE_PROJECT_ID`, `GOOGLE_LOCATION`, `GOOGLE_APPLICATION_CREDENTIALS`, `TRIGGER_SCRAPPER_*`, `SLEEP_TIME_QUERY` | removed (unused) |

v1 stored vectors without their text, so they can't ground answers. Point v2 at a new `QDRANT_COLLECTION`.
