import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
// @ts-expect-error the browser module is plain JavaScript without type declarations
import * as browser from "../public/js/hindsight.js";
import { NO_COSTS } from "../src/analysis/costs.js";
import {
	bestTrade,
	bestTradeByAmount,
	capture,
	describeCapture,
	hindsightWindows,
	maxDrawdown,
	newLowIndexes,
	rangeVersusTrade,
	runningLow,
} from "../src/analysis/hindsight.js";
import { signalIdeas } from "../src/analysis/ideas.js";
import { createApp } from "../src/app.js";
import { marketCommands } from "../src/cli/commands/market.js";
import { parseConfig } from "../src/config.js";
import { isoDate } from "../src/lib/util.js";
import { SignalLedger } from "../src/services/signalLedger.js";
import { TestMailer, dropTestDatabases, makeBars, memoryDb, security, testEnv, user } from "./helpers.js";

after(dropTestDatabases);

const bars = (closes: number[]) => makeBars("T", closes);

/** Every buy/sell pair, the slow way the one-pass version must agree with. */
function bruteBest(closes: number[]) {
	let best = 0;
	for (let i = 0; i < closes.length; i++)
		for (let j = i + 1; j < closes.length; j++)
			best = Math.max(best, (closes[j] as number) / (closes[i] as number) - 1);
	return best * 100;
}

describe("best trade", () => {
	it("ranks by % gain, where the dollar-best pair of the six-day example differs", () => {
		const t = bestTrade(bars([6, 9, 3, 7, 2, 5]));
		assert.ok(t);
		assert.equal(t.buyPrice, 2);
		assert.equal(t.sellPrice, 5);
		assert.equal(t.returnPct, 150);
		assert.ok(t.sellIndex > t.buyIndex);
		// By dollars it is buy 3, sell 7 (+4): the textbook answer.
		assert.deepEqual(bestTradeByAmount([6, 9, 3, 7, 2, 5]), { buyIndex: 2, sellIndex: 3, profit: 4 });
	});

	it("is null when prices only fall, and for too little data", () => {
		assert.equal(bestTrade(bars([9, 7, 5, 3])), null);
		assert.equal(bestTrade(bars([5])), null);
		assert.equal(bestTrade([]), null);
	});

	it("never sells before it buys, and matches the check-every-pair answer", () => {
		let seed = 7;
		const rand = () => {
			seed = (seed * 16807) % 2147483647;
			return seed / 2147483647;
		};
		for (let n = 0; n < 200; n++) {
			const closes = Array.from({ length: 2 + Math.floor(rand() * 40) }, () => 1 + Math.round(rand() * 50));
			const t = bestTrade(bars(closes));
			const want = bruteBest(closes);
			assert.ok(
				Math.abs((t?.returnPct ?? 0) - Math.max(0, want)) < 0.01,
				`${closes.join(",")}: ${t?.returnPct} vs ${want}`,
			);
			if (t) assert.ok(t.sellIndex > t.buyIndex);
		}
	});
});

describe("running low and new lows", () => {
	it("tracks the cheapest close so far", () => {
		assert.deepEqual(runningLow([6, 9, 3, 7, 2, 5]), [6, 6, 3, 3, 2, 2]);
		assert.deepEqual(newLowIndexes([6, 9, 3, 7, 2, 5]), [2, 4]);
		assert.deepEqual(newLowIndexes([1, 2, 3]), []);
	});
});

describe("drawdown", () => {
	it("measures the worst fall from a high to a later low", () => {
		const d = maxDrawdown(bars([100, 120, 60, 90, 130, 117]));
		assert.equal(d.maxPct, 50);
		assert.equal(d.peakDate, "2025-01-02");
		assert.equal(d.troughDate, "2025-01-03");
		assert.equal(d.recoveredDate, "2025-01-05");
		assert.equal(d.currentPct, 10);
		assert.equal(d.highDate, "2025-01-05");
	});

	it("is zero for a series that never falls, and not recovered while below the peak", () => {
		assert.equal(maxDrawdown(bars([1, 2, 3])).maxPct, 0);
		assert.equal(maxDrawdown(bars([100, 50, 60])).recoveredDate, null);
		assert.equal(maxDrawdown([]).maxPct, 0);
	});
});

describe("range versus trade", () => {
	it("flags a high that came before the low (the 'highest minus lowest' trap)", () => {
		const r = rangeVersusTrade(bars([100, 200, 150, 50, 80]));
		assert.ok(r);
		assert.equal(r.rangePct, 300);
		assert.equal(r.highBeforeLow, true);
		assert.equal(r.tradablePct, 100);
	});
});

describe("capture", () => {
	const costs = { buyPct: 1, sellPct: 1 };
	it("is the share of the best trade a trade took", () => {
		// Best: 100 → 200 (+100%). Trade made +50% before costs.
		const c = capture("BUY", 50, bars([100, 150, 200]), NO_COSTS);
		assert.deepEqual(c, { madePct: 50, bestPct: 100, capturePct: 50 });
	});

	it("goes negative for a loser and is null when nothing was on offer", () => {
		assert.ok((capture("BUY", -10, bars([100, 150, 200]), NO_COSTS)?.capturePct ?? 0) < 0);
		assert.equal(capture("BUY", -5, bars([100, 90, 80]), NO_COSTS), null);
	});

	it("scores a SELL against the biggest fall", () => {
		const c = capture("SELL", 25, bars([100, 80, 60]), NO_COSTS);
		assert.ok(c);
		assert.equal(c.bestPct, 40);
		assert.equal(c.capturePct, 63);
	});

	it("takes costs off both sides", () => {
		const c = capture("BUY", 10, bars([100, 110]), costs);
		assert.ok(c && c.madePct < 10 && c.bestPct < 10 && c.capturePct === 100);
	});
});

describe("windows", () => {
	it("reports only windows the history covers", () => {
		const closes = Array.from({ length: 100 }, (_, i) => 100 + (i % 10));
		const w = hindsightWindows(bars(closes), NO_COSTS);
		assert.deepEqual(
			w.map((x) => x.label),
			["3M", "6M"],
		);
		assert.equal(w[0]?.sessions, 63);
		assert.ok((w[0]?.best?.returnPct ?? 0) > 0);
	});
});

describe("capture in the live track record", () => {
	// A steady climb, a tight range, then a breakout (same shape as ledger.test.ts).
	function breakoutSeries(after: number[]): number[] {
		const closes = Array.from({ length: 150 }, (_, i) => 100 + i * 0.1);
		for (let i = 0; i < 130; i++) closes.push(115 + (i % 2 ? 0.5 : -0.5));
		closes.push(118);
		for (const m of after) closes.push((closes.at(-1) as number) * m);
		return closes;
	}

	it("scores closed signals against the best trade over the stretch they were open", async () => {
		const db = await memoryDb();
		await db.market.upsertSecurities([security("GTCO", "Guaranty Trust")]);
		await db.market.upsertPrices(makeBars("GTCO", breakoutSeries([])));
		const ledger = new SignalLedger(db);
		assert.equal((await signalIdeas(db, "NGX")).length, 1);
		await ledger.update("NGX");
		await db.market.upsertPrices(makeBars("GTCO", breakoutSeries(Array(25).fill(1.015))));
		await ledger.update("NGX");

		const report = await ledger.report();
		const buy = report.exchanges.find((e) => e.exchange === "NGX")?.BUY;
		assert.equal(buy?.trades, 1);
		assert.equal(buy?.captureTrades, 1);
		// It ran into its target in a steady climb, so it took a large share of an available move, never more than all of it.
		assert.ok((buy?.capturePct ?? 0) > 50 && (buy?.capturePct ?? 0) <= 100, `capture ${buy?.capturePct}`);
		const row = report.recent[0];
		assert.equal(row?.capture?.capturePct, buy?.capturePct);
		assert.ok((row?.capture?.madePct ?? 0) <= (row?.capture?.bestPct ?? 0));
		await db.close();
	});
});

describe("portfolio hindsight, alerts and digest", () => {
	async function setup() {
		const app = await createApp(parseConfig(await testEnv({ APP_MODE: "cloud" })), { mailer: new TestMailer() });
		const today = isoDate(new Date());
		// 120 sessions ending today: up to 200, down to 80, back up to 100.
		const closes = [
			...Array.from({ length: 40 }, (_, i) => 100 + i * 2.5),
			...Array.from({ length: 40 }, (_, i) => 200 - i * 3),
			...Array.from({ length: 40 }, (_, i) => 83 + i * 0.5),
		];
		const start = new Date(Date.parse(`${today}T00:00:00Z`) - (closes.length - 1) * 86_400_000)
			.toISOString()
			.slice(0, 10);
		await app.db.market.upsertSecurities([security("GTCO", "Guaranty Trust")]);
		await app.db.market.upsertPrices(makeBars("GTCO", closes, "NGX", start));
		return { app, closes };
	}

	it("shows each position against the year's best trade and its drawdown, and the portfolio's own", async () => {
		const { app, closes } = await setup();
		const u = await user(app.db);
		await app.portfolio.add(u, { symbol: "GTCO", quantity: 10, avgCost: 150 });
		const { positions, totals } = await app.portfolio.get(u);
		const h = positions[0]?.hindsight;
		assert.ok(h);
		assert.equal(h.vsIdeal.best?.buyPrice, 100);
		assert.equal(h.vsIdeal.low.price, 83);
		assert.ok(h.drawdown.maxPct > 55);
		const last = closes.at(-1) as number;
		assert.equal(h.vsIdeal.exit, last);
		assert.ok(h.vsIdeal.netPct < 0);
		assert.ok((h.vsIdeal.capture?.capturePct ?? 0) < 0, "a loser captured less than nothing");
		// One holding, so the portfolio's fall is that stock's.
		assert.equal(totals[0]?.drawdown?.maxPct, h.drawdown.maxPct);
		await app.close();
	});

	it("fires new-low and new-high alerts only on a fresh extreme with full coverage", async () => {
		const { app } = await setup();
		const u = await user(app.db);
		await assert.rejects(
			app.alerts.add(u, { exchange: "NGX", symbol: "GTCO", condition: "new-low", threshold: 2 }),
			/whole number of sessions/,
		);
		// Latest close (103) is above the 40-session low (83) and below the high, so neither fires yet.
		await app.alerts.add(u, { exchange: "NGX", symbol: "GTCO", condition: "new-low", threshold: 60 });
		await app.alerts.add(u, { exchange: "NGX", symbol: "GTCO", condition: "new-high", threshold: 60 });
		assert.equal((await app.alerts.check()).length, 0);

		// A close below everything before it fires the low alert, but only that one.
		const today = isoDate(new Date());
		await app.db.market.upsertPrices(makeBars("GTCO", [70], "NGX", today));
		const fired = await app.alerts.check();
		assert.deepEqual(
			fired.map((f) => f.alert.condition),
			["new-low"],
		);
		// More history than the stock has: never fires (a new listing would otherwise always be at its "low").
		await app.alerts.add(u, { exchange: "NGX", symbol: "GTCO", condition: "new-low", threshold: 500 });
		assert.equal((await app.alerts.check()).length, 0);
		await app.close();
	});

	it("mentions how far holdings sit below their high in the personal digest", async () => {
		const { app } = await setup();
		const u = await user(app.db);
		await app.portfolio.add(u, { symbol: "GTCO", quantity: 10, avgCost: 150 });
		const body = (await app.digests.userDigest(u))?.paragraphs.join("\n") ?? "";
		assert.match(body, /NGN holdings are 48\.\d+% below their 1-year high \(worst fall in that time 5\d\.\d+%\)/);
		await app.close();
	});
});

describe("browser copy of the one-pass helpers", () => {
	it("agrees with the server's on random prices, and counts checks for the explainer", () => {
		let seed = 11;
		const rand = () => {
			seed = (seed * 16807) % 2147483647;
			return seed / 2147483647;
		};
		for (let n = 0; n < 200; n++) {
			const closes = Array.from({ length: 2 + Math.floor(rand() * 60) }, () => 1 + Math.round(rand() * 80));
			const server = bestTrade(bars(closes));
			const client = browser.bestTrade(closes);
			assert.equal(client?.buy ?? null, server?.buyIndex ?? null, closes.join(","));
			assert.equal(client?.sell ?? null, server?.sellIndex ?? null);
			assert.deepEqual(browser.runningLow(closes), runningLow(closes));
			const frames = browser.trace(closes);
			assert.deepEqual(
				frames.at(-1)?.best && { buy: frames.at(-1).best.buy, sell: frames.at(-1).best.sell },
				client && { buy: client.buy, sell: client.sell },
			);
		}
		const frames = browser.trace(Array.from({ length: 100 }, (_, i) => 100 + (i % 7)));
		assert.equal(frames.at(-1).onePass, 99);
		assert.equal(frames.at(-1).everyPair, 4950, "the 100-day example: 4,950 pairs against 99 checks");
	});
});

describe("capture wording", () => {
	it("calls a negative pooled capture a loss, not a negative share", () => {
		assert.equal(describeCapture(42), "took 42% of the best available move");
		assert.equal(describeCapture(0), "took 0% of the best available move");
		assert.match(describeCapture(-30), /^lost money instead of taking the best available move$/);
	});
});

describe("hindsight in the CLI and bot", () => {
	const ctx = { platform: "telegram" as const, chatKey: "1", chatId: "1", isPrivate: false, user: null };

	async function setup() {
		const app = await createApp(parseConfig(await testEnv()), { mailer: new TestMailer() });
		const today = isoDate(new Date());
		const closes = [
			...Array.from({ length: 50 }, (_, i) => 100 + i * 2),
			...Array.from({ length: 50 }, (_, i) => 200 - i * 2.4),
		];
		const start = new Date(Date.parse(`${today}T00:00:00Z`) - (closes.length - 1) * 86_400_000)
			.toISOString()
			.slice(0, 10);
		await app.db.market.upsertSecurities([security("GTCO", "Guaranty Trust")]);
		await app.db.market.upsertPrices(makeBars("GTCO", closes, "NGX", start));
		return app;
	}
	const run = (app: Awaited<ReturnType<typeof setup>>, args: string[], flags: Record<string, string> = {}) =>
		marketCommands.hindsight?.run(app, args, flags, true) as Promise<Record<string, unknown>>;

	it("prints one stock's windows and compares an entry to the best trade", async () => {
		const app = await setup();
		const r = (await run(app, ["GTCO"], { window: "3M", entry: "150" })) as {
			symbol: string;
			windows: { label: string }[];
			vsIdeal: { entry: number; netPct: number; best: { returnPct: number } };
		};
		assert.equal(r.symbol, "GTCO");
		assert.equal(r.windows[0]?.label, "3M");
		assert.equal(r.vsIdeal.entry, 150);
		assert.ok(r.vsIdeal.best.returnPct > 0);
		await app.close();
	});

	it("counts crypto windows in calendar days, since crypto trades every day", async () => {
		const app = await setup();
		const closes = Array.from({ length: 400 }, (_, i) => 100 + Math.sin(i / 9) * 10 + i / 10);
		const start = new Date(Date.now() - 399 * 86_400_000).toISOString().slice(0, 10);
		await app.db.market.upsertSecurities([security("BTC", "Bitcoin", null, "CRYPTO")]);
		await app.db.market.upsertPrices(makeBars("BTC", closes, "CRYPTO", start));
		const r = (await run(app, ["BTC"], { exchange: "CRYPTO", entry: "100" })) as {
			windows: { label: string; sessions: number }[];
			vsIdeal: { sessions: number };
		};
		assert.deepEqual(
			r.windows.map((w) => [w.label, w.sessions]),
			[
				["3M", 91],
				["6M", 182],
				["1Y", 365],
			],
		);
		assert.equal(r.vsIdeal.sessions, 365, "a year of crypto is 365 days, not 252");
		const scan = (await run(app, [], { exchange: "CRYPTO", window: "1Y" })) as { window: number };
		assert.equal(scan.window, 365);
		await app.close();
	});

	it("ranks a market, and rejects a bad window or sort", async () => {
		const app = await setup();
		const scan = (await run(app, [], { window: "3M", sort: "drawdown" })) as { rows: { symbol: string }[] };
		assert.equal(scan.rows[0]?.symbol, "GTCO");
		await assert.rejects(run(app, [], { window: "9Y" }), /--window must be one of/);
		await assert.rejects(run(app, [], { sort: "luck" }), /--sort must be one of/);
		for (const limit of ["-1", "0", "1.5"])
			await assert.rejects(run(app, [], { limit }), /--limit must be a whole number greater than 0/);
		assert.equal(((await run(app, [], { window: "3M", limit: "1" })) as { rows: unknown[] }).rows.length, 1);
		await app.close();
	});

	it("tells a bad price from a short history", async () => {
		const app = await setup();
		for (const [flags, message] of [
			[{ window: "3M", entry: "150", exit: "-1" }, /--exit must be a price greater than 0/],
			[{ window: "3M", entry: "0" }, /--entry must be a price greater than 0/],
			[{ window: "3M", exit: "100" }, /--exit needs --entry/],
			// 100 stored sessions cannot honestly be called a 1Y comparison.
			[{ window: "1Y", entry: "150" }, /Only 100 sessions of history: not enough for a 1Y comparison/],
		] as const)
			await assert.rejects(run(app, ["GTCO"], { ...flags }), message);
		await app.close();
	});

	it("answers /hindsight for a stock, with and without a price paid, and never labels a short history a year", async () => {
		const app = await setup();
		const plain = await app.bots.handle("hindsight", "GTCO", ctx);
		assert.match(plain, /GTCO in hindsight/);
		assert.match(plain, /3M: held .*best trade \+/);
		assert.doesNotMatch(plain, /1Y:/, "100 stored sessions do not cover a year");
		assert.match(plain, /ceiling, not a strategy/);

		const paid = await app.bots.handle("hindsight", "GTCO 150", ctx);
		assert.match(paid, /You paid ₦150\.00/);
		assert.match(paid, /The best 6M trade made/);
		assert.match(paid, /You paid less than the close on \d+% of the days/);

		for (const bad of ["", "GTCO -5", "GTCO abc"])
			assert.match(await app.bots.handle("hindsight", bad, ctx), /^Usage: \/hindsight SYMBOL/);
		assert.match(await app.bots.handle("help", "", ctx), /\/hindsight/);
		await app.close();
	});

	it("adds the capture figure to the bot's /record reply once a signal has finished", async () => {
		const app = await createApp(parseConfig(await testEnv()), { mailer: new TestMailer() });
		const closes = Array.from({ length: 150 }, (_, i) => 100 + i * 0.1);
		for (let i = 0; i < 130; i++) closes.push(115 + (i % 2 ? 0.5 : -0.5));
		closes.push(118);
		await app.db.market.upsertSecurities([security("GTCO", "Guaranty Trust")]);
		await app.db.market.upsertPrices(makeBars("GTCO", closes));
		await app.ledger.update("NGX");
		for (let i = 0; i < 25; i++) closes.push((closes.at(-1) as number) * 1.015);
		await app.db.market.upsertPrices(makeBars("GTCO", closes));
		await app.ledger.update("NGX");
		const reply = await app.bots.handle("record", "", ctx);
		assert.match(reply, /took \d+% of the best available move/);
		await app.close();
	});
});
