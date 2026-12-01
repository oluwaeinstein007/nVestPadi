/** Market data commands: sync, history, quote, analyze, signals, size, dividends, filings, record, market, screen. */
import { costsFor } from "../../analysis/costs.js";
import { type DividendEvent, dividendCalendar, dividendSummary } from "../../analysis/dividends.js";
import { describeEdge } from "../../analysis/edge.js";
import {
	SCAN_SORTS,
	type ScanSort,
	WINDOW_LABELS,
	describeCapture,
	hindsightScan,
	hindsightWindows,
	hindsightWindowsFor,
	vsIdeal,
	windowCovered,
	windowSessions,
} from "../../analysis/hindsight.js";
import { factorReport, signalIdeas, signalSummaries, signalSummary } from "../../analysis/ideas.js";
import { SCREEN_SORTS, type ScreenSort, marketOverview, screen } from "../../analysis/market.js";
import { TONE_THRESHOLD } from "../../analysis/sentiment.js";
import { parseExchange } from "../../markets/types.js";
import { YAHOO_RANGES, type YahooRange } from "../../markets/yahoo.js";
import { Scheduler } from "../../scheduler.js";
import { SymbolNotFoundError } from "../../services/marketService.js";
import { type Command, UsageError, exchangeFlag, exchangesArg, num, out, str } from "../command.js";
import { c, compact, heading, kv, pct, price, signalBadge, sparkline, table } from "../format.js";

export const marketCommands: Record<string, Command> = {
	sync: {
		usage: "sync [ngx|us|crypto|all] [--symbols AAPL,MSFT] [--no-index] [--backfill [--retry]] [--every <minutes>]",
		summary: "Fetch the latest session's prices, store them, index them and check alerts",
		options: {
			symbols: { type: "string" },
			"no-index": { type: "boolean" },
			backfill: { type: "boolean" },
			retry: { type: "boolean" },
			every: { type: "string" },
		},
		async run(app, args, flags, json) {
			const exchanges = exchangesArg(args[0]);
			const options = {
				symbols: str(flags.symbols)
					?.split(",")
					.map((s) => s.trim())
					.filter(Boolean),
				index: !flags["no-index"],
			};
			const every = num(flags.every, "every");
			if (every) {
				new Scheduler(app).startSync(every, exchanges, options);
				await new Promise(() => undefined); // run until interrupted
			}
			const result = await app.syncAndAlert(exchanges, options);
			if (flags.backfill) {
				for (const r of result.results) {
					const n = await app.market.backfill(r.exchange, { limit: 1000, force: Boolean(flags.retry) });
					if (!json) out(`${c.green("✔")} ${c.bold(r.exchange)}  backfilled history for ${n} symbols`);
				}
			}
			if (json) return result;
			for (const r of result.results) {
				out(
					`${c.green("✔")} ${c.bold(r.exchange)}  ${r.bars} prices for ${r.securities} securities` +
						`${r.date ? c.dim(` · session ${r.date}`) : ""}${r.indexed ? c.dim(` · ${r.indexed} indexed`) : ""}`,
				);
				if (r.failed.length) out(`  ${c.yellow("!")} failed: ${r.failed.join(", ")}`);
			}
			for (const e of result.errors) out(`${c.red("✘")} ${c.bold(e.exchange)}  ${e.error}`);
			for (const t of result.triggered) out(`${c.yellow("🔔")} ${t.message}`);
			for (const u of result.ledger)
				if (u.logged || u.closed)
					out(c.dim(`  ${u.exchange} track record: ${u.logged} new signals logged, ${u.closed} scored`));
			if (!app.kb.enabled && result.results.length)
				out(c.dim("  Tip: configure AI_PROVIDER + QDRANT_URL to make synced data searchable with `nvest ask`."));
			if (result.errors.length && !result.results.length) process.exitCode = 1;
		},
	},
	history: {
		usage: "history <SYMBOL> [--exchange NGX|US|CRYPTO] [--range 1y]",
		summary: `Backfill daily history (US ranges: ${YAHOO_RANGES.join(" ")})`,
		options: { ...exchangeFlag, range: { type: "string", short: "r" } },
		async run(app, args, flags, json) {
			const symbol = args[0];
			if (!symbol) throw new UsageError("Missing SYMBOL");
			const range = str(flags.range) ?? "1y";
			if (!(YAHOO_RANGES as readonly string[]).includes(range))
				throw new UsageError(`--range must be one of: ${YAHOO_RANGES.join(", ")}`);
			const result = await app.market.loadHistory(symbol, {
				exchange: parseExchange(str(flags.exchange)),
				range: range as YahooRange,
			});
			if (json) return result;
			out(
				`${c.green("✔")} ${result.exchange}:${result.symbol}  ${result.bars} daily bars ${c.dim(`${result.from} → ${result.to}`)}`,
			);
		},
	},
	quote: {
		usage: "quote <SYMBOL...> [--exchange NGX|US|CRYPTO]",
		summary: "Show the latest stored quote for one or more symbols",
		options: exchangeFlag,
		async run(app, args, flags, json) {
			if (args.length === 0) throw new UsageError("Missing SYMBOL");
			const exchange = parseExchange(str(flags.exchange));
			const quotes = await Promise.all(
				args.map(async (s) => {
					const t = await app.market.resolve(s, exchange);
					const q = await app.db.market.latestQuote(t.exchange, t.symbol);
					if (!q) throw new SymbolNotFoundError(t.symbol, t.exchange);
					return q;
				}),
			);
			if (json) return quotes;
			out(
				table(quotes, [
					{ header: "Symbol", value: (q) => c.bold(`${q.symbol}`) },
					{ header: "Name", value: (q) => q.name.slice(0, 32) },
					{ header: "Price", value: (q) => `${price(q.close)} ${c.dim(q.currency)}`, align: "right" },
					{ header: "Change", value: (q) => pct(q.changePct), align: "right" },
					{ header: "Volume", value: (q) => compact(q.volume), align: "right" },
					{ header: "Date", value: (q) => c.dim(q.date) },
				]),
			);
		},
	},
	analyze: {
		usage: "analyze <SYMBOL> [--exchange NGX|US|CRYPTO]",
		summary: "Technical report: trend, RSI, MACD, moving averages, signals, performance",
		options: exchangeFlag,
		async run(app, args, flags, json) {
			const symbol = args[0];
			if (!symbol) throw new UsageError("Missing SYMBOL");
			const r = await app.market.report(symbol, parseExchange(str(flags.exchange)));
			if (json) return r;
			const i = r.indicators;
			const closes = (await app.db.market.history(r.security.exchange, r.security.symbol, 120)).map((b) => b.close);
			out(
				heading(
					`${r.security.name}`,
					`${r.security.exchange}:${r.security.symbol}${r.security.sector ? ` · ${r.security.sector}` : ""}`,
				),
			);
			out(
				`  ${c.bold(`${r.security.currency} ${price(r.latest.close)}`)}  ${pct(r.latest.changePct)}  ${c.dim(r.latest.date)}   ${sparkline(closes)}`,
			);
			if (r.call) {
				const t = r.call.track;
				out(`\n  ${signalBadge(r.call.side, r.call.strength)} ${c.dim(r.call.reason)}`);
				if (r.call.plan) {
					const p = r.call.plan;
					out(
						p.side === "BUY"
							? `  Entry ~${price(p.entry)}  stop ${c.red(price(p.stop))} (−${p.riskPct}%)  target ${c.green(price(p.target))} (+${p.rewardPct}%)  ~${p.horizon} sessions`
							: `  Sell/trim ~${price(p.entry)}  wrong above ${price(p.stop)} (+${p.riskPct}%)  downside ${price(p.target)} (−${p.rewardPct}%)  ~${p.horizon} sessions`,
					);
				}
				out(
					c.dim(
						t.trades
							? `  Past ${t.side} signals: ${t.wins}/${t.trades} worked (${t.winRate}%) · random ${t.side === "BUY" ? "entry" : "exit"} ${t.baseRate}%${t.trades < r.rules.minTrades ? " · too few to rely on" : ""}`
							: `  No past ${t.side} signals to measure yet`,
					),
				);
			}
			out(heading("Performance"));
			out(
				`  ${
					Object.entries(r.performance)
						.map(([k, v]) => `${c.dim(k)} ${pct(v)}`)
						.join("   ") || c.dim("not enough history")
				}`,
			);
			out(heading("Indicators"));
			out(
				kv([
					["Trend", r.trend],
					[
						"RSI (14)",
						i.rsi14 === null
							? "—"
							: `${i.rsi14.toFixed(1)}${i.rsi14 >= 70 ? c.red(" overbought") : i.rsi14 <= 30 ? c.green(" oversold") : ""}`,
					],
					[
						"MACD",
						i.macd
							? `${i.macd.line} / signal ${i.macd.signal} / hist ${i.macd.histogram >= 0 ? c.green(String(i.macd.histogram)) : c.red(String(i.macd.histogram))}`
							: "—",
					],
					["SMA 20 / 50 / 200", [i.sma20, i.sma50, i.sma200].map(price).join(" / ")],
					["Bollinger (20,2)", i.bollinger ? `${price(i.bollinger.lower)} – ${price(i.bollinger.upper)}` : "—"],
					["ATR (14)", price(i.atr14)],
					["Volatility (ann.)", i.volatilityPct === null ? "—" : `${i.volatilityPct}%`],
					[
						"52w range",
						r.range52w
							? `${price(r.range52w.low)} – ${price(r.range52w.high)} ${c.dim(`(at ${r.range52w.positionPct}%)`)}`
							: "—",
					],
				]),
			);
			out(heading("Summary"));
			for (const h of r.highlights) out(`  • ${h}`);
			out(c.dim("\n  Educational analysis, not investment advice."));
		},
	},
	signals: {
		usage: "signals [--exchange NGX|US|CRYPTO] [--side BUY|SELL] [--all]",
		summary: "Fresh buy/sell signals with entry, stop, target and each one's past success rate",
		options: { ...exchangeFlag, side: { type: "string" }, all: { type: "boolean" } },
		async run(app, _args, flags, json) {
			const exchange = parseExchange(str(flags.exchange)) ?? "NGX";
			const sideFlag = str(flags.side)?.toUpperCase();
			if (sideFlag && sideFlag !== "BUY" && sideFlag !== "SELL") throw new UsageError("--side must be BUY or SELL");
			const side = (sideFlag ?? "BUY") as "BUY" | "SELL";
			const [ideas, market] = await Promise.all([
				signalIdeas(app.db, exchange, { side }),
				signalSummary(app.db, exchange),
			]);
			if (json) return { ideas, market };
			const shown = flags.all ? ideas : ideas.filter((i) => i.evidence === "backed");
			const m = market[side];
			out(heading(`${exchange} ${side} signals`, `${ideas.length} fresh`));
			const edgeColor = { proven: c.green, fading: c.yellow, promising: c.yellow, suspended: c.red, unproven: c.red };
			for (const r of await signalSummaries(app.db, exchange)) {
				const name = r[side].rule.name;
				out(`  ${edgeColor[r[side].edge.status](`${name} — ${describeEdge(r[side].edge)}`)}`);
			}
			if (m.trades) {
				const verdict = {
					better: c.green("better than chance"),
					worse: c.red("worse than chance"),
					unclear: c.yellow("not clearly better than chance"),
				}[m.verdict];
				out(
					`  Across ${m.symbols} securities, past ${side} signals made money after costs ${m.winRate}% of ${m.trades} times (${m.grossWinRate}% before) vs ${m.baseRate}% for a random ${side === "BUY" ? "entry" : "exit"} — ${verdict}.`,
				);
			}
			if (shown.length === 0) {
				out(
					c.dim(
						ideas.length
							? `\n  None with a track record that beats chance. ${ideas.length} more with --all.`
							: "\n  No fresh signals right now.",
					),
				);
				return;
			}
			out(
				table(shown, [
					{ header: "Symbol", value: (i) => `${c.bold(i.symbol)} ${c.dim(i.call.strength)}` },
					{ header: "Price", value: (i) => price(i.close), align: "right" },
					{ header: side === "BUY" ? "Stop" : "Wrong above", value: (i) => price(i.call.plan?.stop), align: "right" },
					{ header: side === "BUY" ? "Target" : "Down to", value: (i) => price(i.call.plan?.target), align: "right" },
					{
						header: "Chance",
						value: (i) => `${i.confidence.probability}% ${c.dim(`${i.confidence.low}–${i.confidence.high}`)}`,
						align: "right",
					},
					{
						header: "Past",
						value: (i) => (i.call.track.trades ? `${i.call.track.wins}/${i.call.track.trades}` : "—"),
						align: "right",
					},
					{
						header: "Confidence",
						value: (i) => ({ high: c.green, medium: c.yellow, low: c.red })[i.confidence.level](i.confidence.level),
					},
					{ header: "Evidence", value: (i) => (i.evidence === "backed" ? c.green(i.evidence) : c.yellow(i.evidence)) },
				]),
			);
			if (!flags.all && ideas.length > shown.length)
				out(c.dim(`\n  ${ideas.length - shown.length} more with a thin or poor record: --all`));
			out(
				c.dim(
					"\n  Chance = estimated odds of a profit after trading costs (90% range), from this security's past signals,\n  the market's and live results. Live record: nvest record. Not advice.",
				),
			);
		},
	},
	size: {
		usage:
			"size <SYMBOL> --capital <amount> [--risk 1] [--max-position 25] [--stop <price>] [--entry <price>] [--target <price>]",
		summary: "How much to buy: units sized so a stop-out loses --risk % of --capital, after fees",
		options: {
			...exchangeFlag,
			capital: { type: "string", short: "c" },
			risk: { type: "string", short: "r" },
			"max-position": { type: "string" },
			stop: { type: "string" },
			entry: { type: "string" },
			target: { type: "string" },
		},
		async run(app, args, flags, json) {
			const symbol = args[0];
			const capital = num(flags.capital, "capital");
			if (!symbol || capital === undefined) throw new UsageError("Usage: nvest size GTCO --capital 1000000 [--risk 1]");
			const r = await app.sizing.size({
				symbol,
				exchange: parseExchange(str(flags.exchange)),
				capital,
				riskPct: num(flags.risk, "risk"),
				maxPositionPct: num(flags["max-position"], "max-position"),
				stop: num(flags.stop, "stop"),
				entry: num(flags.entry, "entry"),
				target: num(flags.target, "target"),
			});
			if (json) return r;
			const z = r.sizing;
			const units = r.exchange === "CRYPTO" ? String(z.units) : z.units.toLocaleString("en-US");
			out(heading(`${r.exchange}:${r.symbol} position size`, r.name));
			out(
				kv([
					[
						"Levels",
						`entry ${price(r.levels.entry)} · stop ${price(r.levels.stop)}${r.levels.target ? ` · target ${price(r.levels.target)}` : ""} ${c.dim(`(${r.levels.source === "signal" ? "from the BUY signal" : "your levels"})`)}`,
					],
					["Buy", `${c.bold(units)} units ≈ ${r.currency} ${price(z.outlay)} with fees (${z.positionPct}% of capital)`],
					[
						"If stopped",
						`−${r.currency} ${price(z.lossAtStop)} (${z.lossAtStopPct}% of capital, risk budget ${r.riskPct}%)`,
					],
					[
						"At target",
						z.gainAtTarget === null
							? "—"
							: `+${r.currency} ${price(z.gainAtTarget)} (${z.gainAtTargetPct}%) · reward/risk ${z.rewardRisk}`,
					],
					["Limited by", z.limitedBy],
					[
						"Turnover",
						z.shareOfDailyValue === null
							? "unknown"
							: `${z.shareOfDailyValue < 0.1 ? "<0.1" : z.shareOfDailyValue}% of an average day's trading`,
					],
				]),
			);
			for (const w of z.warnings) out(`  ${c.yellow("!")} ${w}`);
			out(
				c.dim(
					`\n  Fees: buy ${r.costs.buyPct}%, sell ${r.costs.sellPct}%. A price can gap through a stop, so losses can exceed the budget. Not advice.`,
				),
			);
		},
	},
	dividends: {
		usage: "dividends [SYMBOL] [--exchange NGX|US|CRYPTO] [--sync]",
		summary:
			"Dividend calendar (NGX: buy-by, qualification and payment dates; US: ex-dividend dates; crypto: staking yields), or one stock's payout history",
		options: { ...exchangeFlag, sync: { type: "boolean" } },
		async run(app, args, flags, json) {
			const requested = parseExchange(str(flags.exchange));
			if (flags.sync) {
				if (requested === "US") {
					const r = await app.payouts.sync(new Date(), { force: true });
					if (!json)
						out(
							c.dim(
								`  ${r.days} days read · ${r.stored} US dividends stored${r.errors.length ? ` · ${r.errors.length} failed` : ""}`,
							),
						);
				} else {
					const r = await app.disclosures.sync();
					if (!json)
						out(
							c.dim(
								`  ${r.fetched} filings fetched · ${r.noticesRead} read · ${r.dividendsFound} dividends · ${r.scanned} scanned · ${r.transcribed} transcribed`,
							),
						);
				}
			}
			const today = new Date().toISOString().slice(0, 10);
			if (args[0]) {
				// A ticker we don't know is treated as an NGX one, as before: it just has no dividends on record.
				const target = await app.market.resolve(args[0], requested).catch(() => null);
				const exchange = target?.exchange ?? requested ?? "NGX";
				const symbol = target?.symbol ?? args[0].toUpperCase();
				if (exchange === "US") await app.payouts.ensureHistory(symbol);
				const d = await dividendSummary(app.db, exchange, symbol, today);
				if (json) return d;
				const cur = exchange === "US" ? "$" : "₦";
				out(
					heading(
						`${exchange}:${symbol} dividends`,
						d.history.length ? `${d.history.length} payouts on record` : "none on record",
					),
				);
				out(
					kv([
						[
							"Past 12 months",
							d.trailingCount ? `${cur}${d.trailingAmount} per share in ${d.trailingCount} payout(s)` : "—",
						],
						["Trailing yield", d.trailingYieldPct === null ? "—" : `${d.trailingYieldPct}%`],
						["Next", d.next ? describeDividend(d.next) : "none announced"],
					]),
				);
				if (d.history.length) out(`\n${dividendTable(d.history, false, exchange === "US")}`);
				return;
			}
			const exchange = requested ?? "NGX";
			if (exchange === "CRYPTO") {
				const yields = await app.payouts.stakingYields();
				if (json) return yields;
				out(heading("Crypto staking yields", "coins pay no dividends; this is the nearest thing"));
				out(
					yields.length
						? table(yields, [
								{ header: "Coin", value: (y) => c.bold(y.symbol) },
								{ header: "Token", value: (y) => `${y.token} (${y.protocol})` },
								{ header: "Network", value: (y) => y.network },
								{ header: "APY", value: (y) => `${y.apy}%`, align: "right" },
								{ header: "Staked", value: (y) => (y.tvlUsd ? `$${compact(y.tvlUsd)}` : "—"), align: "right" },
							])
						: c.dim("  Staking yields are unavailable right now."),
				);
				out(
					c.dim(
						"\n  Paid in the coin itself. Staking carries smart-contract, slashing and withdrawal risks. Not advice.",
					),
				);
				return;
			}
			const events = await dividendCalendar(app.db, exchange, { today });
			if (json) return events;
			out(heading(`${exchange} dividend calendar`, `${events.length} payouts`));
			out(
				events.length
					? dividendTable(events, true, exchange === "US")
					: c.dim(`  None on record yet. Run with --sync${exchange === "US" ? " --exchange US" : ""}.`),
			);
			out(
				c.dim(
					exchange === "US"
						? "\n  Own the stock before its ex-dividend date. Buy by = the trading day before it (T+1 settlement; holidays not counted), so check with your broker."
						: "\n  Buy by = two trading days before qualification (T+2 settlement; holidays not counted), so check with your broker.",
				),
			);
		},
	},
	filings: {
		usage: "filings <SYMBOL> [--limit 15]",
		summary: "Latest NGX filings for a company: results, corporate actions, directors' dealings, with PDF links",
		options: { limit: { type: "string" } },
		async run(app, args, flags, json) {
			const symbol = args[0]?.toUpperCase();
			if (!symbol) throw new UsageError("Usage: nvest filings GTCO");
			const list = await app.db.disclosures.forSymbol("NGX", symbol, num(flags.limit, "limit") ?? 15);
			if (json) return list;
			out(heading(`NGX:${symbol} filings`, `${list.length} latest`));
			for (const d of list) {
				out(`  ${c.dim(d.publishedAt.slice(0, 10))}  ${c.bold(d.category || d.kind)}  ${d.title}`);
				if (d.summary) out(`              ${d.summary}`);
				out(`              ${c.dim(d.url)}`);
			}
			if (!list.length) out(c.dim("  None on record. Run `nvest dividends --sync` to fetch NGX filings."));
		},
	},
	news: {
		usage: "news [SYMBOL] [--exchange NGX|US|CRYPTO] [--limit 15] [--sync]",
		summary: "Latest headlines for a stock or market, with a rough tone read from the wording",
		options: { ...exchangeFlag, limit: { type: "string" }, sync: { type: "boolean" } },
		async run(app, args, flags, json) {
			if (flags.sync) {
				const r = await app.news.sync();
				if (!json)
					out(
						c.dim(
							`  ${r.feeds.ok} feeds read${r.feeds.failed ? `, ${r.feeds.failed} failed` : ""} · ${r.stories} new stories (${r.linked} about a listed stock) · ${r.tickers} tickers from Yahoo`,
						),
					);
			}
			const limit = num(flags.limit, "limit") ?? 15;
			const symbol = args[0]?.toUpperCase();
			const exchange = parseExchange(str(flags.exchange));
			let title: string;
			let items: Awaited<ReturnType<typeof app.news.forSecurity>>;
			if (symbol) {
				const t = await app.market.resolve(symbol, exchange);
				items = await app.news.forSecurity(t.exchange, t.symbol, limit);
				title = `${t.exchange}:${t.symbol} news`;
			} else {
				items = await app.db.news.list({ market: exchange, limit });
				title = `${exchange ?? "All markets"} news`;
			}
			if (json) return items;
			out(heading(title, `${items.length} latest`));
			for (const i of items) {
				const tone =
					i.sentiment >= TONE_THRESHOLD ? c.green("▲") : i.sentiment <= -TONE_THRESHOLD ? c.red("▼") : c.dim("•");
				out(`  ${tone} ${c.dim(i.publishedAt.slice(0, 10))}  ${i.title}`);
				out(`              ${c.dim(`${i.source} · ${i.url}`)}`);
			}
			if (!items.length)
				out(c.dim("  None yet. Run `nvest news --sync` (or start `nvest serve`) to collect headlines."));
			else out(c.dim("\n  ▲/▼ is a rough reading of each headline's wording, not advice."));
		},
	},
	factors: {
		usage: "factors [--exchange NGX|US|CRYPTO]",
		summary: "Do news and market context improve the odds? Live results and a price replay, per feature",
		options: exchangeFlag,
		async run(app, _args, flags, json) {
			const exchange = parseExchange(str(flags.exchange)) ?? "NGX";
			const r = await factorReport(app.db, exchange);
			if (json) return r;
			const rate = (g: { trades: number; winRate: number | null }) => (g.trades ? `${g.winRate}% of ${g.trades}` : "—");
			for (const [title, part] of [
				["Live results", r.live],
				["Replay on stored prices (hindsight; never changes a number)", r.replay],
			] as const) {
				out(heading(`${exchange} · ${title}`, `${part.trades} finished signals`));
				out(
					table(
						part.factors.map((e) => ({ ...e })),
						[
							{ header: "Feature", value: (e) => e.label },
							{ header: "With", value: (e) => rate(e.withFactor) },
							{ header: "Without", value: (e) => rate(e.without) },
							{
								header: "Gap",
								value: (e) => (e.liftPts === null ? "—" : `${e.liftPts > 0 ? "+" : ""}${e.liftPts} pts`),
							},
							{ header: "Verdict", value: (e) => e.status },
						],
					),
				);
			}
			out(
				c.dim(
					`\n  A feature "helps" or "hurts" with ${r.minPerGroup}+ finished signals each side and |z| ≥ ${r.zBar}; only live results can adjust a displayed chance.`,
				),
			);
		},
	},
	record: {
		usage: "record [--exchange NGX|US|CRYPTO] [--recent 15]",
		summary: "Live track record: every signal shown since launch and how it played out after costs",
		options: { ...exchangeFlag, recent: { type: "string" } },
		async run(app, _args, flags, json) {
			const exchange = parseExchange(str(flags.exchange)) ?? "NGX";
			const r = await app.ledger.report({ exchange, recent: num(flags.recent, "recent") ?? 15 });
			if (json) return r;
			out(heading(`${exchange} live track record`, r.since ? `since ${r.since.slice(0, 10)}` : "nothing logged yet"));
			const records = r.exchanges.filter((e) => e.exchange === exchange);
			if (!records.length) out("  No signals logged yet.");
			for (const mine of records)
				for (const side of ["BUY", "SELL"] as const) {
					if (side === "BUY" && records.length > 1) out(c.bold(`  ${mine.rule.name}`));
					const t = mine[side];
					if (!t?.signals) {
						out(`  ${side}: no signals logged yet`);
						continue;
					}
					const result = t.trades
						? `${t.wins}/${t.trades} made money after costs (${t.winRate}%, avg ${pct(t.avgNetReturnPct)}; ${t.grossWinRate}% before costs) vs ${t.baseRate ?? "—"}% random — ${t.verdict}`
						: "none finished yet";
					out(`  ${c.bold(side)}: ${t.signals} logged, ${t.open} open · ${result}`);
					if (t.captureTrades && t.capturePct !== null)
						out(
							c.dim(
								`         ${describeCapture(t.capturePct)} (${t.captureTrades} finished; best trade is known only in hindsight)`,
							),
						);
				}
			const cal = r.calibration;
			if (cal.brier !== null) {
				out(
					`\n  Stated chance vs outcome (all markets) · Brier ${cal.brier} vs ${cal.baselineBrier ?? "—"} for the random rate`,
				);
				for (const b of cal.buckets.filter((x) => x.trades))
					out(
						`    ${b.label.padEnd(12)} ${String(b.trades).padStart(4)} signals · said ${b.predicted}% · got ${b.actual}%`,
					);
			}
			if (r.recent.length) {
				out("");
				out(
					table(r.recent, [
						{
							header: "Signal",
							value: (s) => `${s.side === "BUY" ? c.green(s.side) : c.red(s.side)} ${c.bold(s.symbol)}`,
						},
						{ header: "Fired", value: (s) => s.signalDate },
						{ header: "Chance", value: (s) => (s.probability === null ? "—" : `${s.probability}%`), align: "right" },
						{ header: "Entry", value: (s) => price(s.entryPrice), align: "right" },
						{ header: "Last/exit", value: (s) => price(s.exitPrice ?? s.lastPrice), align: "right" },
						{ header: "Net", value: (s) => pct(s.netReturnPct), align: "right" },
						{ header: "Of best", value: (s) => (s.capture ? `${s.capture.capturePct}%` : "—"), align: "right" },
						{ header: "Status", value: (s) => (s.status === "closed" ? (s.exitReason ?? "") : s.status) },
					]),
				);
			}
		},
	},
	hindsight: {
		usage:
			"hindsight [SYMBOL] [--exchange NGX|US|CRYPTO] [--window 3M|6M|1Y] [--sort best|drawdown|current-drawdown|hold|near-low] [--entry <price>] [--exit <price>] [--limit 20]",
		summary:
			"Best buy-then-sell and worst fall in hindsight: one stock (with --entry, compared to what you paid) or a whole market",
		options: {
			...exchangeFlag,
			window: { type: "string" },
			sort: { type: "string" },
			entry: { type: "string" },
			exit: { type: "string" },
			limit: { type: "string" },
		},
		async run(app, args, flags, json) {
			const label = (str(flags.window) ?? (args[0] ? "1Y" : "6M")).toUpperCase();
			if (!WINDOW_LABELS.includes(label)) throw new UsageError(`--window must be one of ${WINDOW_LABELS.join(", ")}`);
			const symbol = args[0];
			const limit = num(flags.limit, "limit");
			if (limit !== undefined && !(Number.isInteger(limit) && limit > 0))
				throw new UsageError("--limit must be a whole number greater than 0");
			const entry = num(flags.entry, "entry");
			const exit = num(flags.exit, "exit");
			if (entry !== undefined && !(entry > 0)) throw new UsageError("--entry must be a price greater than 0");
			if (exit !== undefined && !(exit > 0)) throw new UsageError("--exit must be a price greater than 0");
			if (exit !== undefined && entry === undefined) throw new UsageError("--exit needs --entry (the price you paid)");
			if (!symbol) {
				const exchange = parseExchange(str(flags.exchange)) ?? "NGX";
				const sort = (str(flags.sort) ?? "best") as ScanSort;
				if (!SCAN_SORTS.includes(sort)) throw new UsageError(`--sort must be one of ${SCAN_SORTS.join(", ")}`);
				const scan = await hindsightScan(app.db, exchange, {
					sessions: windowSessions(exchange, label) as number,
					sort,
					limit: limit ?? 20,
				});
				if (json) return { ...scan, label };
				out(heading(`${exchange} best trades & drawdowns`, `${label} to ${scan.date ?? "—"}, ranked by ${sort}`));
				if (!scan.rows.length) {
					out(`No ${exchange} history yet. Run ${c.bold(`nvest sync ${exchange.toLowerCase()} --backfill`)} first.`);
					return;
				}
				out(
					table(scan.rows, [
						{ header: "Symbol", value: (r) => c.bold(r.symbol) },
						{
							header: "Best trade",
							value: (r) => (r.bestTradePct === null ? "—" : pct(r.bestTradePct)),
							align: "right",
						},
						{ header: "Buy → sell", value: (r) => (r.buyDate ? `${r.buyDate} → ${r.sellDate}` : "") },
						{ header: "Held", value: (r) => pct(r.holdPct), align: "right" },
						{ header: "Worst fall", value: (r) => (r.maxDrawdownPct ? `−${r.maxDrawdownPct}%` : "—"), align: "right" },
						{
							header: "Below high",
							value: (r) => (r.currentDrawdownPct ? `−${r.currentDrawdownPct}%` : "at high"),
							align: "right",
						},
						{ header: "Above low", value: (r) => (r.aboveLowPct ? `+${r.aboveLowPct}%` : "at low"), align: "right" },
					]),
				);
				out(c.dim("\nHindsight describes the past; the best trade is a ceiling nobody could have known."));
				return;
			}
			const target = await app.market.resolve(symbol, parseExchange(str(flags.exchange)));
			const bars = await app.db.market.history(target.exchange, target.symbol, 730);
			const costs = costsFor(target.exchange);
			const windows = hindsightWindows(bars, costs, hindsightWindowsFor(target.exchange));
			const sessions = windowSessions(target.exchange, label) as number;
			if (entry !== undefined && !windowCovered(bars.length, sessions))
				throw new UsageError(
					`Only ${bars.length} sessions of history: not enough for a ${label} comparison. Try a shorter --window or run \`nvest history ${target.symbol}\`.`,
				);
			const compare =
				entry === undefined
					? null
					: vsIdeal(bars.slice(-sessions), entry, exit ?? (bars.at(-1)?.close as number), costs);
			if (entry !== undefined && !compare) throw new UsageError("Not enough price history to compare against.");
			if (json) return { exchange: target.exchange, symbol: target.symbol, windows, vsIdeal: compare };
			out(heading(`${target.exchange}:${target.symbol} hindsight`, `${bars.length} sessions of history`));
			if (!windows.length) out(c.dim("  Needs about three months of history. Run `nvest history` to backfill."));
			for (const w of windows) {
				const b = w.best;
				out(
					`  ${c.bold(w.label.padEnd(3))} held ${pct(w.holdPct)} · best trade ${b ? `${pct(b.returnPct)} (${b.buyDate} → ${b.sellDate})` : "none"}${w.bestNetPct === null ? "" : `, ${pct(w.bestNetPct)} after costs`} · worst fall ${w.drawdown.maxPct ? `−${w.drawdown.maxPct}%${w.drawdown.recoveredDate ? ", recovered" : ", not recovered"}` : "none"}`,
				);
			}
			if (compare) {
				const k = compare.capture;
				out(
					`\n  Paid ${price(compare.entry)}, ${exit !== undefined ? "sold" : "now"} ${price(compare.exit)}: ${pct(compare.netPct)} after costs (${pct(compare.grossPct)} before).`,
				);
				out(
					k
						? (k.capturePct ?? 0) < 0
							? `  The best ${label} trade made ${pct(k.bestPct)} after costs; this lost money instead.`
							: `  The best ${label} trade made ${pct(k.bestPct)} after costs; this took ${k.capturePct}% of it.`
						: `  No profitable trade was on offer over ${label} once costs are paid.`,
				);
				out(
					`  Lowest close ${price(compare.low.price)} (${compare.low.date}), highest ${price(compare.high.price)} (${compare.high.date}); you paid less than the close on ${compare.cheaperThanPct}% of days.`,
				);
			}
			out(c.dim("\nHindsight describes the past; the best trade is a ceiling nobody could have known."));
		},
	},
	naira: {
		usage: "naira [SYMBOL] [--exchange NGX|US|CRYPTO] [--sync]",
		summary:
			"Naira reality: the dollar rate, inflation and T-bill rates, or one stock's return in naira, in dollars, after inflation and against a T-bill",
		options: { ...exchangeFlag, sync: { type: "boolean" } },
		async run(app, args, flags, json) {
			if (flags.sync) {
				const r = await app.macro.sync(new Date(), { force: true });
				if (!json)
					out(
						c.dim(
							`  ${r.fx ?? 0} exchange-rate days · ${r.inflation ?? 0} inflation months · ${r.tbills ?? 0} T-bill auctions${r.errors.length ? ` · failed: ${r.errors.join("; ")}` : ""}`,
						),
					);
			}
			const snap = await app.macro.snapshot();
			const symbol = args[0];
			if (!symbol) {
				if (json) return snap;
				out(heading("Naira reality", "what a naira saver has to beat"));
				if (!snap.fx && !snap.inflation && !snap.tbills.length) {
					out(c.dim("  No data yet. Run `nvest naira --sync` (or sync NGX)."));
					return;
				}
				const rows: [string, string][] = [];
				if (snap.fx)
					rows.push([
						"Dollar",
						`₦${snap.fx.rate.toLocaleString("en-NG")} (${snap.fx.date})${
							snap.fx.nairaVsUsdPct !== null
								? `  the naira ${snap.fx.nairaVsUsdPct < 0 ? "lost" : "gained"} ${Math.abs(snap.fx.nairaVsUsdPct)}% against the dollar in a year`
								: ""
						}`,
					]);
				if (snap.inflation)
					rows.push([
						"Inflation",
						`${snap.inflation.pct}% a year (${snap.inflation.month})${snap.inflation.yearAgo !== null ? c.dim(`  ${snap.inflation.yearAgo}% a year earlier`) : ""}`,
					]);
				for (const t of snap.tbills)
					rows.push([
						`T-bill ${t.tenor}d`,
						`${t.yieldPct}% a year (${t.rate}% discount, auction ${t.date}): ${pct(t.returnPct)} over ${t.tenor} days`,
					]);
				out(kv(rows));
				out(
					c.dim(
						"\nA naira holding that made less than inflation lost buying power; one that made less than a T-bill took risk for less than the risk-free rate.",
					),
				);
				return;
			}
			const target = await app.market.resolve(symbol, parseExchange(str(flags.exchange)));
			const windows = await app.macro.reality(target.exchange, target.symbol);
			if (json) return { exchange: target.exchange, symbol: target.symbol, macro: snap, windows };
			const naira = target.exchange === "NGX";
			out(heading(`${target.exchange}:${target.symbol} naira reality`, "before costs and taxes"));
			if (!windows.length) {
				out(c.dim("  Needs about three months of price history first."));
				return;
			}
			out(
				table(windows, [
					{ header: "Window", value: (w) => c.bold(w.label) },
					{ header: naira ? "In naira" : "In dollars", value: (w) => pct(w.localPct), align: "right" },
					{ header: naira ? "In dollars" : "In naira", value: (w) => pct(w.convertedPct), align: "right" },
					{ header: "After inflation", value: (w) => pct(w.realPct), align: "right" },
					{
						header: "T-bill",
						value: (w) => (w.tbill ? `${pct(w.tbill.returnPct)} (${w.tbill.tenor}d)` : "—"),
						align: "right",
					},
					{
						header: "vs T-bill",
						value: (w) => (w.vsTbillPts === null ? "—" : `${w.vsTbillPts > 0 ? "+" : ""}${w.vsTbillPts} pts`),
						align: "right",
					},
				]),
			);
			out(
				c.dim(
					`\n${naira ? "Dollars" : "Naira"} use the USD/NGN rate at each end; inflation is Nigeria's headline CPI; the T-bill is the one of matching tenor auctioned before the window began, held to maturity.`,
				),
			);
		},
	},
	market: {
		usage: "market [--exchange NGX|US|CRYPTO] [--top 5]",
		summary: "Market breadth, top gainers/losers, most traded and sector performance",
		options: { ...exchangeFlag, top: { type: "string" } },
		async run(app, _args, flags, json) {
			const exchange = parseExchange(str(flags.exchange)) ?? "NGX";
			const o = await marketOverview(app.db, exchange, num(flags.top, "top") ?? 5);
			if (json) return o;
			if (o.count === 0) {
				out(`No ${exchange} data yet. Run ${c.bold(`nvest sync ${exchange.toLowerCase()}`)} first.`);
				return;
			}
			out(heading(`${exchange} market`, `session ${o.date}`));
			out(
				`  ${c.green(`▲ ${o.advancers}`)}  ${c.red(`▼ ${o.decliners}`)}  ${c.dim(`■ ${o.unchanged}`)}   ` +
					`${c.dim("volume")} ${compact(o.totalVolume)}   ${c.dim("value")} ${compact(o.totalValue)}`,
			);
			const movers = (title: string, list: typeof o.gainers) => {
				out(heading(title));
				out(
					table(list, [
						{ header: "Symbol", value: (q) => c.bold(q.symbol) },
						{ header: "Name", value: (q) => q.name.slice(0, 28) },
						{ header: "Price", value: (q) => price(q.close), align: "right" },
						{ header: "Change", value: (q) => pct(q.changePct), align: "right" },
						{ header: "Value", value: (q) => compact(q.value ?? (q.volume ?? 0) * q.close), align: "right" },
					]),
				);
			};
			movers("Top gainers", o.gainers);
			movers("Top losers", o.losers);
			movers("Most traded", o.mostActive);
			out(heading("Sectors"));
			out(
				table(o.sectors, [
					{ header: "Sector", value: (s) => s.sector },
					{ header: "Avg change", value: (s) => pct(s.avgChangePct), align: "right" },
					{
						header: "▲/▼",
						value: (s) => `${c.green(String(s.advancers))}/${c.red(String(s.decliners))}`,
						align: "right",
					},
					{ header: "Stocks", value: (s) => String(s.count), align: "right" },
				]),
			);
		},
	},
	screen: {
		usage:
			"screen [--exchange NGX] [--sector banks] [--search dangote] [--sort gainers] [--min-price N] [--max-price N] [--rsi-below 30] [--rsi-above 70] [--limit 20]",
		summary: `Filter and rank stocks (sort: ${SCREEN_SORTS.join(", ")})`,
		options: {
			...exchangeFlag,
			sector: { type: "string" },
			search: { type: "string", short: "q" },
			sort: { type: "string", short: "s" },
			"min-price": { type: "string" },
			"max-price": { type: "string" },
			"rsi-below": { type: "string" },
			"rsi-above": { type: "string" },
			limit: { type: "string", short: "n" },
		},
		async run(app, _args, flags, json) {
			const sort = str(flags.sort) ?? "gainers";
			if (!(SCREEN_SORTS as readonly string[]).includes(sort))
				throw new UsageError(`--sort must be one of: ${SCREEN_SORTS.join(", ")}`);
			const rows = await screen(app.db, {
				exchange: parseExchange(str(flags.exchange)) ?? "NGX",
				sector: str(flags.sector),
				query: str(flags.search),
				sort: sort as ScreenSort,
				minPrice: num(flags["min-price"], "min-price"),
				maxPrice: num(flags["max-price"], "max-price"),
				rsiBelow: num(flags["rsi-below"], "rsi-below"),
				rsiAbove: num(flags["rsi-above"], "rsi-above"),
				limit: num(flags.limit, "limit") ?? 20,
			});
			if (json) return rows;
			const showRsi = rows.some((r) => r.rsi14 !== null);
			out(
				table(rows, [
					{ header: "Symbol", value: (q) => c.bold(q.symbol) },
					{ header: "Name", value: (q) => q.name.slice(0, 28) },
					{ header: "Sector", value: (q) => c.dim((q.sector ?? "").slice(0, 22)) },
					{ header: "Price", value: (q) => price(q.close), align: "right" },
					{ header: "Change", value: (q) => pct(q.changePct), align: "right" },
					{ header: "Value", value: (q) => compact(q.tradedValue), align: "right" },
					...(showRsi
						? [
								{
									header: "RSI",
									value: (q: (typeof rows)[number]) => (q.rsi14 === null ? "—" : String(q.rsi14)),
									align: "right" as const,
								},
							]
						: []),
				]),
			);
			if (rows.length === 0 && (flags["rsi-below"] || flags["rsi-above"]))
				out(
					c.dim(
						"  RSI filters need ≥15 sessions of history per stock (`nvest sync` daily, or `nvest history <SYMBOL>`).",
					),
				);
		},
	},
};

const STATUS: Record<DividendEvent["status"], string> = {
	open: "buy by",
	qualified: "qualified",
	paid: "paid",
	unknown: "dates TBA",
};

function describeDividend(d: DividendEvent): string {
	const money = `${d.currency === "NGN" ? "₦" : "$"}${d.amount}`;
	const dates = d.exDate
		? `ex-date ${d.exDate} (buy by ${d.buyBy}), paid ${d.paymentDate ?? "TBA"}`
		: d.qualificationDate
			? `qualify ${d.qualificationDate} (buy by ${d.buyBy}), paid ${d.paymentDate ?? "TBA"}`
			: "dates not announced";
	return `${money} ${d.kind}${d.payoutYieldPct === null ? "" : ` (${d.payoutYieldPct}%)`} · ${dates}`;
}

function dividendTable(events: DividendEvent[], withSymbol = false, us = false): string {
	return table(events, [
		...(withSymbol ? [{ header: "Symbol", value: (d: DividendEvent) => c.bold(d.symbol) }] : []),
		{ header: "Kind", value: (d) => d.kind },
		{ header: "Amount", value: (d) => `${d.currency === "NGN" ? "₦" : "$"}${d.amount}`, align: "right" },
		{ header: "Yield", value: (d) => (d.payoutYieldPct === null ? "—" : `${d.payoutYieldPct}%`), align: "right" },
		{ header: "Buy by", value: (d) => d.buyBy ?? "—" },
		us
			? { header: "Ex-date", value: (d: DividendEvent) => d.exDate ?? "—" }
			: { header: "Qualify", value: (d: DividendEvent) => d.qualificationDate ?? "—" },
		{ header: "Paid", value: (d) => d.paymentDate ?? "—" },
		{
			header: "Status",
			value: (d) => (d.status === "open" ? c.green(STATUS[d.status]) : c.dim(STATUS[d.status])),
		},
	]);
}
