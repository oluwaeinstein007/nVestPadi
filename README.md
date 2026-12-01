<div align="center">

<img src="public/favicon.svg" width="56" height="56" alt="nVestPadi logo" />

# nVestPadi

**The AI research desk for Nigerian (NGX) stocks, US stocks and crypto.**

Daily market data · plain-English technical reports · buy/sell signals with a public track record · hindsight analytics · portfolio tracker · screener · dividends & filings · alerts & daily digests on email, Telegram and Discord · AI answers that cite their sources

[![CI](https://github.com/oluwaeinstein007/nVestPadi/actions/workflows/ci.yml/badge.svg)](https://github.com/oluwaeinstein007/nVestPadi/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-0b7a4b.svg)](LICENSE)
![Node ≥ 22.13](https://img.shields.io/badge/node-%E2%89%A522.13-0b7a4b.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg)

[Product](#the-product) · [Bots & digests](#telegram--discord-bots-and-daily-digests) · [Self-host](#self-host-in-3-commands) · [Run the hosted product](#run-it-as-a-hosted-product) · [CLI](#cli) · [API](#rest-api) · [Architecture](docs/architecture.md) · [Upgrading](docs/upgrading.md)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/img/dashboard-dark.webp" />
  <img src="public/img/dashboard-light.webp" alt="nVestPadi dashboard: US market breadth, top movers, buy and sell signals with each rule's track record, portfolio and watchlist" width="900" />
</picture>

</div>

---

## Why nVestPadi?

Researching Nigerian stocks usually means juggling the NGX website, broker PDFs, spreadsheets and WhatsApp groups. nVestPadi puts it in one place:

- **Market data built in.** The full NGX daily board (about 150 equities, with up to 2 years of history), NYSE and Nasdaq stocks labelled by exchange and sector, and the top 100 coins. No data subscription needed.
- **Analysis you can read.** Every stock gets a technical report in plain English, not just a chart. Signals come with success rates measured after costs, and a public track record shows how they actually played out.
- **Alerts where you already are.** Email, Telegram or Discord when a price, RSI or volume condition hits, plus a daily wrap-up of your own watchlist and portfolio.
- **AI that shows its work.** Answers cite the market data and documents they used, and the model is told never to invent figures.
- **Hosted or yours.** Sign up for the hosted app, or run the same code on your own server with every feature unlocked.

## The product

One codebase, two ways to run it, chosen with `APP_MODE`:

| | **Cloud** (`APP_MODE=cloud`) | **Self-hosted** (`APP_MODE=self-hosted`, default) |
|---|---|---|
| Who signs up | Anyone (open sign-up, terms acceptance) | The first account becomes the **owner**; sign-up then closes and the owner adds people with `nvest users create` |
| Plans | Free and Pro, enforced server-side | No plans, everything unlimited |
| Billing | Paystack subscriptions (card, transfer, USSD) | None |
| Email | Resend: verification, password reset, alert emails | Optional; without it, links are written to the server log |

### User journey

```text
Landing (/) ── Start free ──► Sign up (/signup) ──► Onboarding (/welcome) ──► Dashboard (/app)
   │                              │  verify-email link          1. pick a market         │
   │                              ▼  (banner until confirmed)   2. pick stocks to watch  ├─► Stock detail (/app#NGX:GTCO)
   └── Log in (/login) ◄── Forgot password (/forgot-password)   3. set alert delivery    └─► Settings (/app/settings)
                                   └─► Reset (/reset-password)                               profile · alert delivery · plan & billing
                                                                                             security & sessions · API tokens · delete account
```

Pages are guarded on the server: signed-out visitors are sent to `/login?next=…`, signed-in users skip the login page, and anyone who hasn't finished onboarding lands on `/welcome` first.

### Plans (cloud mode)

| | Free | Pro (₦4,500/month) |
|---|---|---|
| Market dashboard, reports, screener | ✓ | ✓ |
| Watchlist | 10 stocks | 100 stocks |
| Portfolio positions | 10 | 200 |
| Active alerts | 3 | 50 |
| AI questions | 5 / day | 100 / day |
| Alert delivery & daily digest | Email, Telegram | Email, Telegram, Discord |

Limits live in [`src/services/plans.ts`](src/services/plans.ts). A test keeps the landing page's pricing copy in sync with them. Hitting a limit returns HTTP `402` with `code: "plan_limit"`, and the UI offers an upgrade.

### Features

| | |
|---|---|
| 📊 **Market breadth** | Advancers vs decliners, value traded, top gainers and losers, the most traded stocks, and every sector ranked by its move |
| 📈 **Technical reports** | Trend, RSI, MACD, SMA 20/50/200, Bollinger Bands, ATR, volatility, 52-week range and 1W–1Y performance |
| 🎯 **Buy & sell signals** | Fresh signals per market (NGX breakouts, US CEO/CFO insider buying, crypto futures-funding extremes, plus US breakouts as information) with entry, stop, target and time frame, each labelled with whether its rule still beats a random entry ([edge check](#how-signals-are-chosen-and-scored)), each with its own **success rate after trading costs** (past signals on that stock replayed with the same rules) next to a random-entry baseline, and an **estimated chance of profit with a confidence level**; evidence-backed ideas first. Every signal shown is logged to a public **[live track record](#live-track-record)**. SELL flags on portfolio holdings, signal alerts, and grounding for "what should I buy?" questions. See [how signals are chosen and scored](#how-signals-are-chosen-and-scored) |
| 🔎 **Screener** | Filter by sector, name, price and RSI (e.g. *oversold banks*); sort by gainers, losers, value, volume or RSI |
| 🌍 **Three markets** | NGX (~150 equities), US stocks with NYSE/Nasdaq venue, sector, industry and market cap, and the top 100 crypto coins |
| ⭐ **Watchlist** | Per-user NGX, US and crypto symbols side by side, with sparklines |
| 💼 **Portfolio** | Positions with average cost, live value, today's and total P&L, and weights, per currency (NGN and USD are never mixed) |
| 🟩 **Heatmap & charts** | Most-traded names sized by value and coloured by move; candlestick or line chart with 1D (5-minute) to 2Y ranges, SMA overlays, volume and past-signal markers |
| ⚡ **Live prices** | While a market is open, `serve` re-syncs it every `LIVE_SYNC_MINUTES` (default 5), and the stock view polls a near-live price for US stocks and crypto. NGX is delayed (no free intraday feed) |
| 💰 **Dividends & staking** | A dividend calendar with buy-by, qualification (NGX) or ex-dividend (US) and payment dates, each payout's yield, every company's payout history and trailing 12-month yield. NGX is read from companies' own dividend notices to NGX; US from Nasdaq's dividend calendar and Yahoo's payout history. Crypto has no dividends, so its card shows staking yields of the large liquid-staking tokens (DefiLlama). On the dashboard and stock panel, `nvest dividends [SYMBOL] [--exchange NGX\|US\|CRYPTO]` and `/dividends [us\|ngx\|crypto\|SYMBOL]` |
| 📄 **Company filings (NGX)** | Every NGX filing (results, corporate actions, directors' dealings, board and AGM notices) per company with its PDF, plus a one-click AI summary of what changed (cached and shared; generating one counts as an AI question). `nvest filings SYMBOL` |
| 📏 **Position sizing** | "How much should I buy?": units sized so hitting the stop loses a chosen share of your capital (default 1%), fees included, capped at 25% of capital per position, with warnings when a stock trades too thinly to exit at the stop. Uses the BUY signal's stop and target or your own. In the stock drawer, `nvest size` and `/size` |
| ⏪ **Hindsight** | What the best single buy-then-sell and the worst fall were over 3, 6 and 12 months, per stock and across a market (*Best trades & drawdowns*); a chart overlay of the best trade and the cheapest close so far; a "what did I miss?" check of the price you paid against the best trade (after costs); each position's cost against the year's range and the portfolio's own drawdown; and a step-through of how the best trade is found in one pass. The best trade is a ceiling seen afterwards, never a strategy, and a sell always has to come after its buy ([`src/analysis/hindsight.ts`](src/analysis/hindsight.ts)) |
| 🇳🇬 **Naira reality** | What a naira saving has to beat: the dollar rate, inflation and the risk-free T-bill rate, and for every stock its 3M/6M/1Y return in naira, in dollars, after Nigerian inflation and against a T-bill of the same length. Portfolio totals also show their value in the other currency. From the Central Bank of Nigeria (inflation, T-bill auctions) and Yahoo Finance (USD/NGN). On the dashboard and stock panel, `nvest naira [SYMBOL]` and `/naira`. T-bill rates are discount rates, so the yield shown is what the bill actually pays |
| 📰 **News** | Headlines for NGX, US and crypto from publishers' RSS feeds and Yahoo Finance, linked to the stocks their headline names, each with a rough tone (good / bad / neutral) read from its wording. Per stock in its panel, as a market feed or filtered to your watchlist and portfolio, `nvest news [SYMBOL]` and `/news`. Only the headline, a short snippet and the link are stored |
| 💬 **Community** | Per-stock discussion: members post a bullish / bearish / neutral view, comment and like; a stock's panel shows the member mood, and each market has a feed with this week's most talked-about stocks. Members appear as "First L."; a confirmed email is needed to post in cloud mode; limits on length, links, repeats and a daily allowance; three different reports hide an item until an admin keeps or removes it |
| 🧪 **Does news help?** | When a signal is logged, the app also records its context: volume, the market's trend, whether the stock leads it, whether the week's headlines agree, a dividend coming up. Outcomes are split by each, live and by replaying price history, and shown on the [track record](#live-track-record). A feature only nudges the displayed chance once live results show a real gap (see [Context factors](#context-factors)); until then it is labelled context, not prediction |
| 🔔 **Alerts** | `above`, `below`, `change-above`, `change-below`, `rsi-above`, `rsi-below`, `volume-spike`, `new-low` / `new-high` (threshold = sessions, e.g. 60), `signal-buy`, `signal-sell` (threshold = minimum past success rate); one digest per user per sync; re-arm after firing |
| 🤖 **Telegram & Discord bots** | `/market`, `/quote`, `/analyze`, `/signals`, `/news`, `/dividends`, `/hindsight`, `/naira`, `/size`, `/record`, `/ask` for everyone; `/watchlist`, `/portfolio`, `/alerts`, `/digest` in a linked Telegram DM |
| 📰 **Daily digests** | Market wrap-ups to a Telegram channel and Discord webhook; personal digests built only from each user's own data |
| 💬 **Ask AI** | Answers grounded in live reports, market breadth and the research library, with numbered citations |
| 📄 **Research library** | Annual-report PDFs, HTML, CSV, JSON, Markdown, or whole websites (robots.txt-aware), added by the operator with `nvest ingest` |
| 👤 **Accounts** | Email/password sign-up, email verification, password reset, session management, personal API tokens, account deletion |
| 🖥️ **Web app + CLI** | Landing page, responsive light/dark app, REST API and a scriptable `nvest` CLI (`--json` everywhere) |

### Screenshots

| | |
|---|---|
| ![Stock panel: chart with the best buy-then-sell and the cheapest close so far, insider-backed BUY signal](docs/screenshots/stock-panel.webp) | ![Buy and sell signals grouped by evidence, with each rule's edge status](docs/screenshots/signals.webp) |
| ![Hindsight: best trade and worst fall per window, and a "what did I miss?" check](docs/screenshots/hindsight.webp) | ![Naira reality for one stock: in dollars, in naira, after inflation, against a T-bill](docs/screenshots/naira-stock.webp) |
| ![Naira reality card: dollar rate, inflation, 364-day T-bill](docs/screenshots/naira-reality.webp) | ![Best trades and drawdowns across a market](docs/screenshots/best-trades-scan.webp) |
| ![NGX dividend calendar](docs/screenshots/dividends-ngx.webp) | ![Live public track record](docs/screenshots/track-record.webp) |
| ![Dark theme, crypto stock panel](docs/screenshots/stock-panel-dark.webp) | ![Phone layout](docs/screenshots/mobile.webp) |

More in [docs/screenshots](docs/screenshots).

## Telegram & Discord bots and daily digests

There are two kinds of chat delivery, and they never mix:

| | Server channels (set in `.env`) | Personal (set by each user in Settings) |
|---|---|---|
| Telegram | `TELEGRAM_BOT_TOKEN` runs the bot. `TELEGRAM_CHAT_ID` is a channel or group that gets the **daily market digest**, and anyone there can use `/market`, `/quote`, `/analyze`, `/signals`, `/dividends`, `/hindsight`, `/naira`, `/size`, `/record` and `/ask` (rate-limited) | **Connect Telegram** opens a one-time `t.me` link. That private chat then gets the user's **alerts** and **personal digest**, and answers `/watchlist`, `/portfolio`, `/alerts`, `/digest on\|off` and `/ask` (counted against their plan) |
| Discord | `DISCORD_WEBHOOK_URL` gets the daily market digest. With an app (`DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`), `/market`, `/quote`, `/analyze`, `/signals`, `/dividends`, `/hindsight`, `/naira`, `/size`, `/record` and `/ask` work as slash commands in any server that adds it | A Pro user's own channel webhook gets their alerts and personal digest |

- **Personal digests** contain only that user's watchlist moves, portfolio value and P&L, and alert status. They're sent after the user's default market closes and skipped when there's nothing personal to report.
- **Schedule (UTC):** NGX 15:00 (after the 14:30 WAT close), US 21:30, crypto 07:00. Stock markets skip weekends and days without a new session. Each digest is claimed in the database before sending, so restarts never double-send. Runs inside `nvest serve`; turn off with `DAILY_DIGEST=false`.
- **Telegram delivery:** with `TELEGRAM_WEBHOOK_SECRET` and an https `APP_URL`, Telegram pushes updates to `/api/integrations/telegram` (verified by the secret header). Otherwise the server long-polls, which suits laptops and private servers. Run one instance per bot token.
- **Discord setup:** set the app's *Interactions Endpoint URL* to `<APP_URL>/api/integrations/discord` (requests are verified with Ed25519), then run `pnpm nvest bots setup` to register the slash commands.
- **Preview:** `nvest digest ngx` prints today's market digest, `nvest digest --user you@example.com` prints a personal one, and `--send` delivers it.

## Self-host in 3 commands

Requires **Node.js ≥ 22.13** and **pnpm**. No `.env` is needed.

```bash
git clone https://github.com/oluwaeinstein007/nVestPadi
cd nVestPadi && pnpm install
pnpm nvest serve --sync-every 60   # → http://127.0.0.1:3000
```

Open the app and you're sent to **/signup** to create the owner account. Any watchlist or alerts from an older version are handed to that account. You can also create it from the terminal:

```bash
pnpm nvest users create you@example.com --name "Your Name"   # prints a temporary password
```

The CLI works without the web app too:

```bash
pnpm nvest sync            # today's NGX + US prices
pnpm nvest market          # breadth, movers, sectors
pnpm nvest analyze DANGCEM # technical report
pnpm nvest doctor          # check your setup
```

**Docker:** `cp .env.example .env && docker compose up -d` starts the app with Qdrant and an hourly sync on `127.0.0.1:3000`.

### Turn on AI (optional)

```ini
AI_PROVIDER=gemini                 # or openai
AI_API_KEY=your-key
QDRANT_URL=http://localhost:6333   # docker run -p 6333:6333 qdrant/qdrant
```

```bash
pnpm nvest ingest file ./reports/gtco-2025-annual.pdf
pnpm nvest ask "How did Nigerian banks trade this week?"
```

`ask` works without Qdrant too; it then answers from market data alone. Qdrant adds the research library and semantic `search`.

## Run it as a hosted product

1. **Configure** (see [`.env.example`](.env.example)):

   ```ini
   APP_MODE=cloud
   NODE_ENV=production
   APP_URL=https://app.yourdomain.com   # https → Secure cookies + HSTS
   HOST=0.0.0.0
   TRUST_PROXY=true                     # behind a load balancer / reverse proxy
   RESEND_API_KEY=re_…                  # verification, reset and alert emails
   EMAIL_FROM="nVestPadi <hello@yourdomain.com>"
   PAYSTACK_SECRET_KEY=sk_live_…
   PAYSTACK_PLAN_CODE=PLN_…             # a monthly "Pro" plan in Paystack
   TELEGRAM_BOT_TOKEN=…                 # optional
   ```

2. **Paystack:** create the monthly plan, then set the webhook URL to `https://app.yourdomain.com/api/billing/webhook`. The webhook is the source of truth for plan changes. It's verified with the HMAC-SHA512 signature, upgrades on `subscription.create` / `charge.success`, and downgrades on `subscription.disable`.
3. **Deploy:** any Docker host works: set `DATABASE_URL` for a managed Postgres (or mount `/data` for SQLite), expose port 3000 and put HTTPS in front.
4. **Check:** `nvest doctor` reports the mode, accounts, email, billing and AI status. In cloud mode a missing email service shows as an error.
5. **Operate:** `nvest users list | set-plan <email> pro | set-role <email> admin | set-password <email>` for support and comps. `nvest sync` (or `serve --sync-every`) refreshes data and delivers alerts to every account.

### PostgreSQL

nVestPadi runs on SQLite by default and on PostgreSQL when `DATABASE_URL` is set. The same code and tests cover both, so you can start on SQLite and move later, or begin on a managed Postgres (Aiven, Neon, Supabase, RDS…) and never think about disks.

```ini
DATABASE_URL=postgres://user:password@host:5432/dbname?sslmode=require
```

- Tables are created automatically on first start, and upgrades run under a database lock, so several instances can boot at once.
- `sslmode` works as in `psql`: `require` encrypts without checking the certificate (what most managed providers expect); `verify-full` also verifies it, using the provider's CA in `DATABASE_CA_CERT`.
- Postgres is the right choice when you run more than one instance or can't keep a disk: sign-up races, daily-limit counters, one-time links and alert firing are all atomic across instances.
- Existing SQLite data isn't migrated automatically; start the Postgres deployment fresh, or ask for a migration script.

To run the tests against a real Postgres: `TEST_DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres pnpm test` (each test gets its own throwaway schema).

## CLI

`nvest <command> [options]`. Every command supports `--json` and `--verbose`. Run `nvest help <command>` for details.

`nvest` is a script inside the project, not a global command. From the project folder, run it through pnpm:

```bash
pnpm nvest factors --exchange NGX
pnpm nvest sync ngx --backfill
```

Every `nvest …` in this README means `pnpm nvest …`. To type plain `nvest` anywhere, build and link it once with `pnpm build && pnpm link --global` (and run `pnpm build` again after pulling updates). A "command not found" error means it isn't linked: use `pnpm nvest`.

| Command | Description |
|---|---|
| `sync [ngx\|us\|crypto\|all]` | Fetch the latest session, store it, index it and check every account's alerts. `--backfill` fills missing history (`--retry` also retries stocks that failed recently); `--symbols A,B` `--no-index` `--every MIN` |
| `history <SYM>` | Backfill daily history. `--exchange` `--range 1mo…max` |
| `quote <SYM...>` | Latest stored quotes |
| `analyze <SYM>` | Full technical report |
| `market` | Breadth, movers, sectors. `--exchange NGX\|US\|CRYPTO` `--top N` |
| `signals` | Fresh buy/sell signals with stop, target, chance of profit and past record; evidence-backed first. `--exchange` `--side BUY\|SELL` `--all` |
| `dividends` | Dividend calendar (`--exchange NGX` default, `US` for ex-dividend dates, `CRYPTO` for staking yields), or one stock's payouts and trailing yield. `--sync` fetches new NGX filings (or, with `--exchange US`, the US calendar) first |
| `factors` | Do news and market context improve the odds? Live results and a price replay, per feature. `--exchange` |
| `news [SYMBOL]` | Latest headlines with a tone arrow, for a stock or a market. `--exchange` `--limit 15` `--sync` collects new ones first |
| `filings` | A company's latest NGX filings with PDF links and any AI summaries. `--limit 15` |
| `size` | Units to buy so a stop-out loses `--risk` % (default 1) of `--capital`, after fees; `--stop`/`--entry`/`--target` override the signal's levels, `--max-position` caps one position (default 25%) |
| `record` | Live track record: every logged signal, how it played out after costs, and whether the stated chances came true. `--exchange` `--recent 15` |
| `hindsight [SYMBOL]` | Best buy-then-sell and worst fall: one stock over 3M/6M/1Y (`--entry` compares what you paid, `--exit` a sale price), or a ranked table of a market (`--exchange` `--window` `--sort best\|drawdown\|current-drawdown\|hold\|near-low` `--limit`) |
| `naira [SYMBOL]` | Naira reality: the dollar rate, inflation and T-bill yields, or one stock's return in naira, in dollars, after inflation and against a T-bill. `--sync` fetches the latest first |
| `screen` | Screener. `--sector` `--search` `--sort` `--min-price` `--max-price` `--rsi-below` `--rsi-above` `--limit` |
| `watchlist [list\|add\|remove]` | A user's watchlist (`--user email`, default: the owner) |
| `alerts [list\|add\|remove\|rearm\|check]` | e.g. `alerts add GTCO above 130 --note "breakout"` (`--user email`) |
| `users [list\|create\|set-password\|set-plan\|set-role\|delete]` | Manage accounts |
| `ingest url <URL>` · `ingest file <PATH...>` · `ingest list` | Add to the research library |
| `search <query>` | Semantic search across everything indexed |
| `ask "<question>"` | Grounded AI answer with sources |
| `serve` | Landing page, app and REST API. `--port` `--sync-every MIN` |
| `digest [market] [--user email] [--send]` | Preview or send a market or personal digest |
| `bots setup` | Register Telegram commands and Discord slash commands |
| `doctor` | Check mode, accounts, email, billing, bots, digests, AI provider and Qdrant |

## Configuration

Every variable is optional, and [`.env.example`](.env.example) documents each one. Real environment variables override `.env`. Invalid values fail fast with a readable error.

| Variable | Default | Purpose |
|---|---|---|
| `APP_MODE` | `self-hosted` | `cloud` for the hosted product (open sign-up, plans, billing) |
| `APP_URL` | `http://localhost:$PORT` | Public URL for email links and payment redirects; `https://` enables Secure cookies + HSTS |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Web server bind address |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` / `-Host` behind a proxy |
| `ALLOW_SIGNUP` | mode default | Force sign-up open (`true`) or closed (`false`) |
| `RESEND_API_KEY` + `EMAIL_FROM` | — | Transactional email |
| `PAYSTACK_SECRET_KEY` + `PAYSTACK_PLAN_CODE` | — | Pro subscriptions (cloud mode) |
| `TELEGRAM_BOT_TOKEN` | — | The Telegram bot (personal alerts and digests, commands) |
| `TELEGRAM_CHAT_ID` / `TELEGRAM_WEBHOOK_SECRET` | — | Broadcast chat for market digests · webhook mode in production |
| `DISCORD_WEBHOOK_URL` | — | Channel for market digests |
| `DISCORD_APPLICATION_ID` + `DISCORD_PUBLIC_KEY` (+ `DISCORD_BOT_TOKEN`) | — | Slash commands via the interactions endpoint |
| `DAILY_DIGEST` | `true` | Market and personal digests while `serve` runs |
| `NEWS` | `true` | Collect market news every 20 minutes while `serve --sync-every` runs |
| `NEWS_SOURCES` | all publishers, plus `yahoo` when self-hosted | Comma-separated sources to read: `nairametrics`, `businessday`, `punch-business`, `premiumtimes-business`, `cointelegraph`, `coindesk`, and `yahoo` (Yahoo Finance per ticker, the only US news source). Drop any whose terms you can't accept. In cloud mode `yahoo` is off unless you list it |
| `LIVE_SYNC_MINUTES` | `5` | While a market is open, re-sync it this often (needs `serve --sync-every`); `0` turns it off |
| `COINGECKO_API_KEY` | — | Optional free demo key for higher crypto rate limits |
| `SEC_USER_AGENT` | — | `"nVestPadi you@example.com"`: identifies the app to SEC EDGAR for insider filings (the SEC requires a contact email). Unset = insider data from OpenInsider only |
| `BROKER_LINKS` | — | "Trade on …" buttons on a stock's panel: `Name\|NGX,US\|https://…{symbol}` entries separated by `;`. None by default; use your own referral links if you have agreements |
| `TRADING_COSTS` | `NGX=1.48/1.8,US=0.25/0.25,CRYPTO=0.5/0.5` | Buy/sell costs in % that success rates are measured after. NGX default = 1% brokerage + SEC/NGX/CSCS fees, VAT and stamp duty; set your broker's rate |
| `AI_PROVIDER` / `AI_API_KEY` | — | `openai` or `gemini`; enables Ask, search and ingest |
| `AI_CHAT_MODEL` / `AI_EMBEDDING_MODEL` / `AI_EMBEDDING_DIMENSIONS` | per provider | Model overrides |
| `QDRANT_URL` / `QDRANT_API_KEY` / `QDRANT_COLLECTION` | — / — / `nvestpadi` | Vector store for the research library |
| `DATABASE_PATH` | `data/nvestpadi.db` | SQLite file for prices, accounts, watchlists and alerts |
| `DATABASE_URL` | — | PostgreSQL connection URL; when set, used instead of SQLite (see [PostgreSQL](#postgresql)) |
| `DATABASE_CA_CERT` / `DATABASE_POOL_MAX` | — / `5` | CA certificate for `sslmode=verify-full`; connection pool size |
| `US_SYMBOLS` | top 30 S&P 500 | Tickers for `sync us` |
| `NODE_ENV` / `LOG_LEVEL` | `development` / `info` | Runtime mode and verbosity |

Upgrading from v2 or v1? See [docs/upgrading.md](docs/upgrading.md). The database migrates automatically.

## REST API

`nvest serve` hosts the site, the app and a JSON API on one port. Browsers authenticate with the session cookie. Scripts send a personal API token from Settings → API tokens:

```bash
curl -H "Authorization: Bearer nvp_…" https://app.yourdomain.com/api/watchlist
```

| Method | Path | Access | Description |
|---|---|---|---|
| GET | `/api/health` | public | Liveness |
| GET | `/api/public/snapshot?exchange=NGX` | public | Cached breadth + top movers (landing page) |
| GET | `/api/dividends?exchange=NGX\|US` | user | Dividend calendar: payouts from two weeks ago onwards, with buy-by date, payout yield and status (US also has `exDate` and an annual yield; crypto returns none) |
| GET | `/api/macro/ng` | user | Naira reality: latest USD/NGN rate and its 1-year change, inflation, T-bill rates and yields |
| GET | `/api/staking` | user | Crypto staking yields (APY) of large liquid-staking tokens, cached for an hour |
| GET | `/api/news?market=NGX&scope=all\|mine&before=&limit=30` | user | Market news, or only stories about your watchlist and portfolio, newest first |
| GET | `/api/securities/:exchange/:symbol/news` | user | Latest stories about one stock and the week's tone |
| GET | `/api/community/feed?exchange=&symbol=&sort=recent\|top&before=` | user | Posts (with the member mood for one stock) |
| GET | `/api/community/trending?exchange=` | user | Most talked-about stocks this week |
| POST | `/api/community/posts` · `/posts/:id/comments` | user | `{exchange, symbol, stance, body}` · `{body}` |
| PUT · DELETE | `/api/community/posts/:id/like` | user | Like · unlike |
| DELETE | `/api/community/posts/:id` · `/comments/:id` | user | Delete your own (admins: anyone's) |
| POST | `/api/community/posts/:id/report` · `/comments/:id/report` | user | Report; three different reporters hide it for review |
| GET · POST | `/api/admin/community/reports` · `/:kind/:id/review` | admin | Review queue · `{decision: "keep"\|"remove"}` |
| GET | `/api/public/factors?exchange=NGX` | public | Which context factors helped, from live results and from a price replay |
| GET | `/api/securities/:exchange/:symbol/dividends` | user | Payout history, trailing 12-month amount and yield, next dividend |
| GET | `/api/securities/:exchange/:symbol/filings?limit=15` | user | Latest NGX filings with PDF links and cached summaries |
| POST | `/api/filings/:id/summary` | user | AI "what changed" summary of a filing (generated once, then cached for everyone) |
| GET | `/api/sizing?symbol=GTCO&capital=1000000&riskPct=1&stop=` | user | Position size for the current BUY signal or given levels: units, outlay, loss at stop, gain at target, liquidity warnings |
| GET | `/api/public/track-record?exchange=NGX` | public | Live record of logged signals, calibration of stated chances, recent signals (levels of open ones withheld) |
| GET | `/api/auth/session` | public | Current user (or null), mode, sign-up status, plans |
| POST | `/api/auth/signup` · `login` · `logout` | public | `{name, email, password, acceptTerms}` · `{email, password}` |
| POST | `/api/auth/forgot-password` · `reset-password` · `verify-email` | public | Email-link flows (always 200 for unknown emails) |
| POST | `/api/auth/resend-verification` | user | Send a new verification link |
| GET · PATCH · DELETE | `/api/account` | user | Overview (plan, limits, usage) · profile · delete (password required) |
| PUT · POST | `/api/account/notifications` · `/test` | user | Email / Telegram / Discord delivery |
| POST | `/api/account/onboarding` | user | `{defaultExchange, symbols[]}` |
| POST | `/api/account/password` | user | Change password (signs out other sessions) |
| GET · DELETE | `/api/account/sessions` | user | List · sign out other sessions |
| GET · POST · DELETE | `/api/account/tokens` · `/:id` | user | Personal API tokens (shown once) |
| GET | `/api/market` · `/api/screen` · `/api/securities` · `/api/securities/:exchange/:symbol` | user | Market data, screener, search, report (with `call`, `track` and past `trades`) |
| GET | `/api/securities/:exchange/:symbol/live` | user | Latest price, freshness (`live`/`delayed`/`close`) and today's 5-minute candles |
| GET | `/api/signals?exchange=NGX&side=BUY&minWinRate=` | user | Current signal ideas with plans and success rates, plus the market-wide record (omit `side` for both sides) |
| GET | `/api/hindsight/scan?exchange=NGX&window=6M&sort=best` | user | Every stock's best trade, worst fall and distance from its low over 3M/6M/1Y; sort by `best`, `drawdown`, `current-drawdown`, `hold` or `near-low` |
| GET | `/api/securities/:exchange/:symbol/vs-ideal?entry=&exit=&window=1Y` | user | A price paid (and optional sale price) against the best buy-then-sell in the window, after costs, with how much of it was captured |
| GET · POST · DELETE | `/api/watchlist` · `/:exchange/:symbol` | user | Watchlist |
| GET · POST · DELETE | `/api/alerts` · `/:id` · POST `/:id/rearm` | user | Alerts |
| GET · POST · PUT · DELETE | `/api/portfolio` · `/:id` | user | Portfolio positions with P&L (adding an existing symbol averages the cost) |
| POST · DELETE | `/api/account/telegram/link` · `/api/account/telegram` | user | One-time Telegram deep link · disconnect |
| POST | `/api/ask` · GET `/api/search?q=` | user | Grounded AI answer (metered) · semantic search |
| POST | `/api/billing/checkout` · `/portal` | user | Paystack checkout / manage-subscription link |
| POST | `/api/billing/webhook` | signature | Paystack events |
| POST | `/api/integrations/telegram` · `/api/integrations/discord` | secret · Ed25519 | Bot updates and slash commands |
| POST · GET | `/api/admin/sync` · `/api/admin/overview` | admin | Trigger a sync · user and data stats |

Errors are JSON: `{"error": "human message", "code": "unauthorized" | "forbidden" | "plan_limit" | "invalid_input" | …}`.

## Security

- **Passwords** are hashed with scrypt (per-password salt). Sign-in takes the same time whether or not the account exists.
- **Sessions** use random 256-bit tokens in an `HttpOnly; SameSite=Lax` cookie (`Secure` over HTTPS). Only SHA-256 hashes are stored. Sessions last 30 days, slide while in use, and are revoked on password change or reset. Users can review and sign out sessions.
- **CSRF:** every state-changing browser request must carry a same-origin `Origin`/`Referer`. API-token requests are exempt.
- **One-time links** (verification, reset) are hashed, single-use and short-lived (48 h and 1 h). Only the newest link of each kind works.
- **Rate limits** apply to sign-in, sign-up and reset (per IP and per email), plus AI and admin routes.
- **Headers:** strict CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, and HSTS over HTTPS.
- **Authorization:** routes are private unless explicitly marked public. Every watchlist and alert query is scoped to its owner.

## How it works

```text
NGX API ─┐                       ┌─► reports · screener · breadth ─► web app / CLI / API
Yahoo ───┼─► sync ─► SQLite ─────┼─► alerts ─► per-user email / Telegram / Discord
afx ─────┘              │        └─► ask ─► LLM (answers only from numbered context)
PDFs / web ─► ingest ─► embeddings ─► Qdrant ──┘
```

SQLite is the source of truth for prices, accounts and user data. Qdrant only stores text meant for retrieval. See [docs/architecture.md](docs/architecture.md) for the layout, design decisions and extension points.

## Data sources & limitations

- **NGX**: the daily board (OHLC, volume, value, sector) comes from NGX's public statistics API. Company names and up to 2 years of daily closes come from afx.kwayisi.org and are backfilled automatically, so every indicator works from day one. Historical bars are close-only; full OHLC accumulates from daily syncs.
- **US**: prices and the listing venue (NYSE, Nasdaq…) from Yahoo Finance's public chart API; sector, industry and market cap from Nasdaq's public screener, refreshed daily. The stock view's live price and 5-minute candles also come from Yahoo; occasionally rate-limited; requests retry with backoff.
- **Crypto**: CoinGecko's public API — the top 100 coins by market cap, with a rolling 24-hour change. Daily candles come from Yahoo (`BTC-USD`) when its price agrees with CoinGecko's within 5%, otherwise from CoinGecko's daily closes. Without a CoinGecko key the rate limit is low; `COINGECKO_API_KEY` helps.
- **Freshness**: NGX's board updates during the session, but there's no free intraday NGX feed, so NGX prices are delayed and only have daily candles. US and crypto prices in the stock view are near-live.

### Capture ratio

The live track record also shows how much of the best available move each finished signal took: what it made after costs divided by what the best single buy-then-sell (for a SELL, the biggest fall) over the same days would have made. It is pooled across trades so a few tiny moves can't swing it, and it is blank where nothing profitable was on offer. The best trade is only knowable afterwards, so this is a ceiling to compare against, not a target.

### How signals are chosen and scored

Each market has its own rule ([`src/analysis/rules.ts`](src/analysis/rules.ts)), chosen because it beat a random entry in a backtest, and the app keeps checking whether it still does.

| Market | Rule | Plan | Evidence (2017–2026, after costs) |
|---|---|---|---|
| NGX | **50-session breakout**: BUY on a close at a new 50-session high above the 200-day average; SELL on a new 50-session low below it | stop 2× ATR (≥2%), target 3× ATR, 20 sessions | BUY: **proven edge**, 53.2% of 1,095 trades profitable vs 47.5% for a random entry, +0.74% a trade (clustered t 2.1). SELL: worse than random |
| Crypto | **Crowded shorts**: BUY when perpetual-futures funding (Binance) falls into its bottom 10% of the past six months | stop 3× ATR, target 2× ATR, 7 days | BUY: **promising, not proven**, clear edge 2022–2026 (44% vs 40.3%, +1.43% a trade, t 3.5) but not over the full 2020–2026 record (t 1.2). No SELL rule |
| US | **CEO/CFO buying**: BUY when a CEO or CFO buys $250k+ of their company's stock on the open market (SEC Form 4), from the filing date, in stocks trading $1M+ a day | stop 2× ATR, target 3× ATR, 20 sessions | **Proven edge**: 48.4% of 1,699 trades profitable vs 43.6% for a random entry, +1.15% a trade (t 3.4; t 2.8 before 2022, 2.1 after), 8 of 9 years, 809 stocks. Broader insider-buying rules worked before 2022 and faded |
| US (also) | 50-session breakout, shown as information only (insider calls take priority) | as NGX | **No proven edge**: did worse than a random entry (BUY 47.1% vs 50.6%); no price rule beat chance after 2021 |

- **How rules were tested** ([`scripts/backtest/`](scripts/backtest)): about 30 candidate rules per market (breakouts, 52-week highs, moving-average crosses, RSI-2 and other dip-buying, volatility squeezes, turn-of-month, relative strength, market-trend filters, futures funding) on ~10 years of 28 NGX large caps, 36 US large caps and ETFs and 23 coins, including coins that later faded. Rules were picked on data before 2022 and judged on 2022–2026. Each is compared with a **random entry held to the same stop, target and time limit**, so a tight target or a wide stop can't pass for skill, and results are **grouped by month**: thirty stocks breaking out in the same rally are one piece of evidence, not thirty. The US dip-buying edges of the 2010s had faded by 2022, and a crypto SELL rule that looked strong trade by trade was just coins moving together.
- **Edge check (self-correcting):** every scan replays the market's rule on the history the app holds and compares it with random entries the same way, and reads the live record of logged signals ([`src/analysis/edge.ts`](src/analysis/edge.ts)). The status shown with every signal list, signal and bot reply is **proven**, **fading** (recently behind a random entry), **promising** (only recent years show an edge), **suspended** (recent or live results clearly worse than random; calls are still logged so the rule can earn its way back) or **no proven edge**. Only ideas from a proven or fading rule can be "evidence-backed". The rules themselves aren't re-fitted automatically: a walk-forward test of a selector that switched rules on recent results did no better than chance.
- **Success rate:** every past signal on that security is replayed with the same plan: enter at the next open, exit at the stop, target, an opposite signal or the time limit. Gaps through a stop fill at the open; close-only history is checked on the close. A success is a **profit after trading costs** (`TRADING_COSTS`, ≈3.3% round trip on NGX); the random-entry baseline uses the same exits and costs. Fewer than 5 past signals is flagged as too few.
- **Chance of profit and confidence:** one stock rarely has more than a few past signals, so its own record is blended with the rule's record across the market (worth 10 trades) and with live results ([`src/analysis/confidence.ts`](src/analysis/confidence.ts)). The result is an estimated chance with a 90% range. Confidence is **high** when the whole range is above a random entry, **medium** when the estimate is above it but the range overlaps, **low** otherwise.
- **Insider data:** with each US sync, at most every 6 hours, from SEC EDGAR (each tracked company's Form 4 filings; needs `SEC_USER_AGENT` with a contact email) and OpenInsider (one market-wide page per quarter; backfills two years). A purchase both report is stored once. The largest companies' executives rarely buy on the open market, so the app also watches the whole market: any US stock at $5+ whose CEO or CFO bought $250k+ in the past 30 days joins the US sync (with two years of history) for 60 days after that purchase, up to 150 at a time. Price data for the backtest lacks delisted companies, which may flatter it somewhat.
- **Funding data:** synced with each crypto sync from Binance's public futures API (no key). Binance refuses some countries, including the US; there the crypto rule has no data and stays silent.
- A rule change gets a new rule id and starts a fresh live record.

### NGX filings and dividends

- **Source:** NGX's own document library (doclib.ngxgroup.com), which is free and public: the list behind ngxgroup.com's Corporate Disclosures pages (every filing with its PDF, ISIN and time), and the company directory to map ISINs to tickers ([`src/markets/ngxDisclosures.ts`](src/markets/ngxDisclosures.ts)).
- **Sync:** every 30 minutes while `serve --sync-every` runs, or `nvest dividends --sync`. The first sync goes back ~13 months; later ones fetch only what's new. Up to 80 notice PDFs are read per sync, so the first backlog takes a few syncs.
- **Dividends** come from three kinds of filing:
  - corporate-action notices in NGX's template ("Proposed Dividend … Closure of Register … Qualification Date … Payment Date"), including kobo/naira/US-cent amounts and common typos;
  - AGM notices, which state the final dividend and its dates in prose ("…will be paid on May 5, 2026, to shareholders … at the close of business on April 24, 2026");
  - full-year and half-year results (first 12 pages), where the board proposes a dividend ("proposed a final dividend of N8.75") before its dates are set. These show as "dates TBA" and merge into the dated notice when it arrives.
- **Scanned notices** (~13%) have no text. With an AI provider configured, the model transcribes them (up to 20 per sync) and the same parser reads the transcript; scans stay queued until that works, and transcription pauses for 6 hours after a model error such as a spending cap. Without AI they're kept as links.
- **Buy by** is two trading days before the qualification date (T+2 settlement), with public holidays not counted. **Trailing yield** = naira payouts that qualified in the past 12 months ÷ latest price; dollar dividends are listed but excluded.

### Context factors

[`src/analysis/factors.ts`](src/analysis/factors.ts). Whether news or market context improves the signals is a question to measure, not assume, and the answer so far is "unknown": there is no archive of past headlines to replay, and the price-based replay on US history showed gaps of 11–14 points that were too small a sample to rule out luck.

- **Readings** are yes/no, fixed in advance and stated relative to the trade's side: heavy volume (≥1.5× average), with the market's trend (≥50% of stocks above their 50-day average for a BUY), leading the market (60-session return ≥ the median), headlines agree or disagree (≥2 stories in 7 days, average tone beyond ±0.2), dividend qualification within 20 days. They are stored with each logged signal, as they were.
- **Evidence** splits finished signals by each reading: success rate with vs without, and a two-proportion z-test. "Helps" or "hurts" needs 30+ finished signals on each side and |z| ≥ 2.6 (about a 1% chance of luck, stricter than 5% because several are tested). Otherwise it reads "no clear effect" or "collecting evidence".
- **Two sources, kept apart.** Replay (the same rules over stored prices, price factors only) is hindsight and never changes a number. Live results (immutable, news included) are the only evidence that does: a proven factor moves a signal's displayed chance by half the measured gap, at most 6 points per factor and 10 in total, and the card says so.
- **Tone** ([`src/analysis/sentiment.ts`](src/analysis/sentiment.ts)) is a hand-written finance word list with phrases ("dividend cut") and negation, offline and deterministic. It reads wording, not facts.
- **News sources** are publishers' own RSS feeds and Yahoo Finance's per-ticker feed. Google News RSS is deliberately not used (its terms allow personal feed readers only). Every publisher's `robots.txt` permits reading its feed, but that isn't a licence. Yahoo's terms are explicit: its RSS feeds may be shown only unmodified, attributed and linked back, "any commercial purpose" is barred without permission, and Yahoo can withdraw a feed at any time. So a hosted (cloud) deployment leaves Yahoo off by default (US stocks then have no news until you list `yahoo` in `NEWS_SOURCES` or get permission). Check the other publishers' terms too; any can be switched off with `NEWS_SOURCES`. Stories link to the publisher and only a headline and 300-character snippet are kept.
- **Running the replay yourself.** `pnpm nvest factors --exchange NGX` prints both tables. The NGX replay needs about two years of NGX history, which the afx source supplies (`pnpm nvest sync ngx --backfill`, several minutes); where that host is unreachable the table stays at "collecting evidence".
- **From the dashboard.** Admins get a **Price history** card on the dashboard: how many of the market's stocks have enough history, a **Backfill history** button that runs in the background with a progress bar (it keeps going if you close the page, and can be stopped), and **Retry all** when the remaining stocks all failed recently. If several batches in a row load nothing it stops and says the source is probably unreachable from that server. A stock that failed because of an outage or timeout is retried after 30 minutes; only a genuine "not found" waits until tomorrow.

### Live track record

Every signal the app shows is written to `signal_log` the first time a sync sees it, with the stop, target and stated chance as shown ([`src/services/signalLedger.ts`](src/services/signalLedger.ts)). It's scored from the open of the session *after* the one it was seen in, with the backtest's exits and the configured costs, and frozen once closed. Signals that fade before the close stay in. The public page `/track-record`, `nvest record` and `/record` show the results per market, plus a calibration table (did "60%" signals succeed ~60% of the time?) and a Brier score against always quoting the random-entry rate.

- These are unofficial public endpoints and may change without notice. A commercial deployment should license its market data.

> **Disclaimer:** nVestPadi is a research and education tool. Nothing it produces is investment advice. The bundled [Terms](public/terms.html) and [Privacy Policy](public/privacy.html) are a starting point; have them reviewed before you operate a hosted service.

## Development

```bash
pnpm dev      # server with auto-reload
pnpm check    # typecheck + Biome lint + node:test suite
pnpm build    # compile to dist/
```

Contributions are welcome. Please run `pnpm check` before opening a PR.

## License

[MIT](LICENSE) © Lanre Sanni
