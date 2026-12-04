# Product screenshots

Captured by walking the product as a signed-in user against a demo database: the real market data from the
2026-12-01 sessions (NGX, NYSE/Nasdaq, top 100 coins), plus a fictional account, portfolio, watchlist and four
fictional community members. Every screen is the real app. 1440×900 at 2×, phones 390×844 at 3×.
The operator-only "Price history" card and the "Ask nVestPadi" box (it needs an AI key) are hidden so each
shot shows what a user sees. Every screen exists twice: light here, dark in [dark/](dark/) (same file names).

For ads, social posts and the landing page there are ready-made 2880×1800 compositions in [promo/](promo/)
(light) and [promo/dark/](promo/dark/): the unretouched screenshot in a window on a brand backdrop with a headline.

| #   | Screen                                                         | What it shows                                                                              |
| --- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 01  | [Landing](01-landing.png)                                      | The pitch for NGX, US stocks and crypto                                                    |
| 02  | [Features](02-landing-features.png)                            | What is in the box                                                                         |
| 03  | [Pricing](03-pricing.png)                                      | Free, Pro and self-hosted                                                                  |
| 04  | [Dashboard](04-dashboard.png)                                  | Breadth, movers, signals and the portfolio, US market                                      |
| 05  | [Movers heatmap](05-movers-heatmap.png)                        | The biggest names, coloured by the day's move                                              |
| 06  | [Signals](06-signals.png)                                      | Each rule's edge status; signals grouped by evidence, with entry, stop, target and chance  |
| 07  | [Stock panel](07-stock-panel.png)                              | Candles, averages, the best buy-then-sell and the cheapest close so far                    |
| 08  | [Hindsight](08-hindsight.png)                                  | Best trade and worst fall per window, and a "what did I miss?" check on your own entry     |
| 09  | [Naira on a stock](09-naira-on-a-stock.png)                    | One stock in dollars, in naira, after inflation and against a T-bill                       |
| 10  | [US dividends](10-dividends-us.png)                            | Ex-dates with the buy-by day worked out                                                    |
| 11  | [News and community](11-news-and-community.png)                | Headlines read for tone, and what members think                                            |
| 12  | [Best trades](12-best-trades.png)                              | Best trade and drawdown per stock across a market                                          |
| 13  | [Screener](13-screener.png)                                    | Filter by name, sector, RSI; sort by movers                                                |
| 14  | [Portfolio](14-portfolio.png)                                  | Dollar and naira portfolios, with the worst fall and distance from the high                |
| 15  | [Watchlist and alerts](15-watchlist-and-alerts.png)            | Sparklines and price alerts                                                                |
| 16  | [NGX dashboard](16-ngx-dashboard.png)                          | The Nigerian Exchange with its own proven rule                                             |
| 17  | [Naira reality](17-naira-reality.png)                          | Dollar rate, inflation and the 364-day T-bill, from the CBN                                |
| 18  | [NGX sectors](18-ngx-sectors.png)                              | Sectors ranked by the day's move                                                           |
| 19  | [Crypto staking](19-crypto-staking.png)                        | Liquid-staking yields with their risks                                                     |
| 20  | [Settings](20-settings.png)                                    | Profile, alert delivery, plan and security                                                 |
| 21  | [Mobile dashboard](21-mobile-dashboard.png)                    | The dashboard on a phone                                                                   |
| 22  | [Mobile signals](22-mobile-signals.png)                        | Signals on a phone                                                                         |
| 23  | [Mobile stock panel](23-mobile-stock-panel.png)                | The stock panel on a phone                                                                 |
| 24  | [Sign up](24-sign-up.png)                                      | Free account, terms accepted, no card (cloud mode)                                         |
| 25  | [Onboarding: market](25-onboarding-market.png)                 | Step 1: pick NGX, US stocks or crypto                                                      |
| 26  | [Onboarding: watchlist](26-onboarding-watchlist.png)           | Step 2: tap a few stocks to watch                                                          |
| 27  | [Onboarding: alerts](27-onboarding-alerts.png)                 | Step 3: email, Telegram and the daily digest                                               |
| 28  | [Stock with a BUY signal](28-stock-buy-signal.png)             | Entry, stop, target, chance of profit and the rule's edge label, on one stock              |

Shots 24-27 are of a new account created on a cloud-mode copy of the demo database (open sign-up). The demo server
has placeholder mail and Telegram settings and no network, so the alerts step shows its configured state and nothing
is ever sent. Shot 28 uses a stock with a live BUY signal and no named insider in its text (`BUY=WMT`).

The live track-record page is not in the set: a demo database has only days of history, and a record that reads
"0 of 1 finished" says nothing about the product. Capture it from a long-running install instead.

## Regenerating

The demo runs on its own SQLite file and port, so it never touches real data. It needs a data-filled database
(run `pnpm nvest sync` once for each market), one account with a portfolio and watchlist, and no `.env` AI key
(the shots never call the AI, so nothing is spent).

```bash
# 1. a demo copy of your data, and a server on it (port 3312)
DATABASE_PATH=data/demo.db pnpm nvest users create demo@nvestpadi.test --name "Ada Okafor" --password 'DemoPass123!'
DATABASE_PATH=data/demo.db pnpm nvest serve --port 3312

# 2. walk the product and write the PNGs (needs Chrome; override the stock panel with PANEL=NVDA)
THEME=light node scripts/demo/screenshots.mjs
THEME=dark  node scripts/demo/screenshots.mjs

# 3. ad-ready compositions (Pillow) and the landing-page pictures in public/img
python3 scripts/demo/promo.py
node scripts/demo/landing-images.mjs
```

Shots 24-27 need a cloud-mode server on a throwaway copy of the database (they create `ada@nvestpadi.test`):

```bash
APP_MODE=cloud APP_URL=http://localhost:3313 DATABASE_PATH=data/cloud.db pnpm nvest serve --port 3313
THEME=light node scripts/demo/screenshots-signup.mjs   # and THEME=dark
```

`ONLY=hindsight,heatmap` re-captures just the shots whose names contain those words. Each step logs its own
failure instead of stopping, so the script doubles as a smoke test of the whole journey.
