import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { HINDSIGHT_WINDOWS } from "../src/analysis/hindsight.js";
import { type MacroSeries, describeReality, inflationBetween, nairaReality } from "../src/analysis/naira.js";
import { createApp } from "../src/app.js";
import { marketCommands } from "../src/cli/commands/market.js";
import { parseConfig } from "../src/config.js";
import { isoDate } from "../src/lib/util.js";
import { cbnDate, parseInflation, parseTbills, tbillReturnPct, tbillYieldPct } from "../src/markets/ngMacro.js";
import { MacroService, type MacroSources } from "../src/services/macroService.js";
import { TestMailer, dropTestDatabases, makeBars, memoryDb, security, testEnv, user } from "./helpers.js";

after(dropTestDatabases);

const day = (start: string, offset: number) =>
	isoDate(new Date(Date.parse(`${start}T00:00:00Z`) + offset * 86_400_000));

describe("naira data parsing", () => {
	it("reads CBN dates and the inflation table", () => {
		assert.equal(cbnDate("November-25-2026"), "2026-11-25");
		assert.equal(cbnDate("March-3-2025"), "2025-03-03");
		assert.equal(cbnDate("25/11/2026"), null);
		assert.deepEqual(
			parseInflation([
				{ tyear: 2026, tmonth: 10, allItemsYearOn: "14.06" },
				{ tyear: 2026, tmonth: 9, allItemsYearOn: "14.63" },
				{ tyear: 2026, tmonth: 13, allItemsYearOn: "1" },
				{ tyear: 2026, tmonth: 8, allItemsYearOn: "" },
			]),
			[
				{ date: "2026-09-01", value: 14.63 },
				{ date: "2026-10-01", value: 14.06 },
			],
		);
	});

	it("normalises T-bill tenors, keeps one rate per auction and prefers the stop rate", () => {
		const bills = parseTbills([
			{
				auctionDate: "November-25-2026",
				tenor: "91DAY",
				auction: "Primary Market",
				rateDescription: "Issue",
				rate: "16.0000",
			},
			{
				auctionDate: "November-25-2026",
				tenor: "182 Day",
				auction: "Primary Market",
				rateDescription: "Maginal",
				rate: "16.5",
			},
			{
				auctionDate: "November-25-2026",
				tenor: "182 DAY",
				auction: "Primary Market",
				rateDescription: "Issue",
				rate: "16.14",
			},
			{
				auctionDate: "November-25-2026",
				tenor: "364",
				auction: "Primary Market",
				rateDescription: "Issue",
				rate: "16.6",
			},
			{
				auctionDate: "November-25-2026",
				tenor: "364",
				auction: "Secondary Market",
				rateDescription: "Issue",
				rate: "9",
			},
			{ auctionDate: "November-25-2026", tenor: "30", auction: "Primary Market", rateDescription: "Issue", rate: "9" },
		]);
		assert.deepEqual(
			bills.map((b) => [b.tenor, b.rate]),
			[
				[91, 16],
				[182, 16.14],
				[364, 16.6],
			],
		);
	});

	it("turns a discount rate into what the bill pays, matching CBN's true yields", () => {
		// CBN, 29 Dec 2021: 364-day at 4.90% → true yield 5.1517%; 182-day at 3.45% → 3.5104%.
		assert.equal(tbillYieldPct(4.9, 364), 5.15);
		assert.equal(tbillYieldPct(3.45, 182), 3.51);
		// 16.6% discount for 364 days: pay 83.44 for 100.
		assert.equal(tbillReturnPct(16.6, 364), 19.84);
	});
});

describe("naira reality", () => {
	const start = "2025-01-01";
	const macro = (fxEnd: number, cpi = 20): MacroSeries => ({
		fx: [
			{ date: day(start, -3), value: 1000 },
			{ date: day(start, 250), value: fxEnd },
		],
		inflation: [{ date: "2024-12-01", value: cpi }],
		tbills: [{ date: day(start, -20), tenor: 364, rate: 16.6 }],
	});

	it("compounds inflation day by day at each month's rate", () => {
		assert.equal(inflationBetween([{ date: "2024-01-01", value: 12 }], "2025-01-01", "2026-01-01"), 12);
		assert.equal(
			inflationBetween([{ date: "2026-01-01", value: 12 }], "2025-01-01", "2026-01-01"),
			null,
			"no data then",
		);
		const twoRates = inflationBetween(
			[
				{ date: "2025-01-01", value: 10 },
				{ date: "2025-07-01", value: 30 },
			],
			"2025-01-01",
			"2026-01-01",
		) as number;
		assert.ok(twoRates > 19 && twoRates < 21, `about half a year at each: ${twoRates}`);
	});

	it("shows a naira gain that was a dollar loss, a real loss and behind a T-bill", () => {
		// +25% in naira while the naira went from 1,000 to 1,500 to the dollar and prices rose 20%.
		const closes = Array.from({ length: 253 }, (_, i) => 100 + (25 * i) / 252);
		const bars = makeBars("GTCO", closes, "NGX", start);
		const year = nairaReality(bars, "NGN", macro(1500), HINDSIGHT_WINDOWS).find((w) => w.label === "1Y");
		assert.ok(year);
		assert.equal(year.localPct, 25);
		assert.equal(year.convertedPct, -16.67, "125 × 1000/1500");
		assert.equal(year.nairaVsUsdPct, -33.33);
		const infl = year.inflationPct as number;
		assert.ok(infl > 0, "inflation over the window");
		assert.equal(year.realPct, Math.round((125 / (100 + infl) - 1) * 10_000) / 100, "naira return less inflation");
		assert.equal(year.tbill?.returnPct, 19.84);
		assert.equal(year.vsTbillPts, 5.16);
		assert.match(
			describeReality(year, "NGN"),
			/\+25% in naira · -16\.67% in dollars · .* after inflation · beat a 364-day T-bill/,
		);
	});

	it("converts a dollar asset into naira, and skips what the data doesn't cover", () => {
		const bars = makeBars("AAPL", Array(253).fill(200), "US", start);
		const [year] = nairaReality(bars, "USD", macro(1500), [{ label: "1Y", sessions: 252 }]);
		assert.equal(year?.convertedPct, 50, "flat in dollars = +50% in naira");
		assert.equal(year?.vsTbillPts, 50 - 19.84);
		const stalled = nairaReality(bars, "USD", { ...macro(1500), fx: macro(1500).fx.slice(0, 1) }, HINDSIGHT_WINDOWS);
		assert.equal(stalled.at(-1)?.convertedPct, null, "no rate near the window's end: no conversion");
		const stale = nairaReality(bars, "USD", { fx: [], inflation: [], tbills: [] }, HINDSIGHT_WINDOWS);
		assert.equal(stale.at(-1)?.convertedPct, null);
		assert.equal(stale.at(-1)?.realPct, null);
		assert.equal(stale.at(-1)?.tbill, null);
		assert.equal(nairaReality(bars.slice(-30), "USD", macro(1500), HINDSIGHT_WINDOWS).length, 0, "too short");
	});
});

describe("naira data sync", () => {
	const sources = (fail = false): MacroSources & { calls: string[] } => {
		const calls: string[] = [];
		const maybe = async <T>(name: string, value: T) => {
			calls.push(name);
			if (fail) throw new Error("connect ETIMEDOUT");
			return value;
		};
		return {
			calls,
			fx: (range) =>
				maybe(`fx:${range}`, [
					{ date: day(isoDate(new Date()), -400), value: 1500 },
					{ date: day(isoDate(new Date()), -1), value: 1400 },
				]),
			inflation: () =>
				maybe("cpi", [
					{ date: "2025-10-01", value: 18.97 },
					{ date: "2026-10-01", value: 14.06 },
				]),
			tbills: () => maybe("ntb", [{ date: "2026-11-25", tenor: 364 as const, rate: 16.6 }]),
		};
	};

	it("stores the three series, summarises them and refreshes only the last month after", async () => {
		const db = await memoryDb();
		const src = sources();
		const macro = new MacroService(db, src);
		const t0 = Date.now();
		await macro.sync(new Date(t0));
		const snap = await macro.snapshot();
		assert.equal(snap.fx?.rate, 1400);
		assert.equal(snap.fx?.nairaVsUsdPct, 7.14, "1500 → 1400 a dollar: the naira gained");
		assert.deepEqual(snap.inflation, { pct: 14.06, month: "2026-10", yearAgo: 18.97 });
		assert.equal(snap.tbills[0]?.yieldPct, 19.89);
		assert.deepEqual(snap.hurdle, { inflationPct: 14.06, tbillPct: 19.84 });
		assert.ok((await macro.sync(new Date(t0 + 3_600_000))).skipped);
		await macro.sync(new Date(t0 + 7 * 3_600_000));
		assert.deepEqual(
			src.calls.filter((c) => c.startsWith("fx")),
			["fx:2y", "fx:1mo"],
		);
		await db.close();
	});

	it("counts an empty answer as a failure, re-reads two years after a long gap, and never runs twice at once", async () => {
		const db = await memoryDb();
		const ranges: string[] = [];
		const macro = new MacroService(db, {
			fx: async (range) => {
				ranges.push(range);
				return range === "2y" ? [{ date: "2026-01-02", value: 1450 }] : [];
			},
			inflation: async () => [],
			tbills: async () => [],
		});
		const t0 = Date.parse("2026-12-01T12:00:00Z");
		const [first, second] = await Promise.all([macro.sync(new Date(t0)), macro.sync(new Date(t0))]);
		assert.equal(second.skipped, true, "the second call doesn't start a parallel run");
		assert.deepEqual(first.errors, ["inflation: no rows returned", "T-bills: no rows returned"]);
		// The stored rate is eleven months old: a month's data wouldn't reach back to it.
		await macro.sync(new Date(t0 + 7 * 3_600_000));
		assert.deepEqual(ranges, ["2y", "2y"]);
		await db.close();
	});

	it("retries in half an hour when every source failed", async () => {
		const db = await memoryDb();
		const macro = new MacroService(db, sources(true));
		const t0 = Date.now();
		const r = await macro.sync(new Date(t0));
		assert.equal(r.errors.length, 3);
		assert.ok((await macro.sync(new Date(t0 + 10 * 60_000))).skipped);
		assert.equal((await macro.sync(new Date(t0 + 31 * 60_000))).skipped, false);
		await db.close();
	});
});

describe("naira reality in the app", () => {
	async function setup() {
		const app = await createApp(parseConfig(await testEnv()), { mailer: new TestMailer() });
		const today = isoDate(new Date());
		const first = day(today, -380);
		await app.db.market.upsertSecurities([security("GTCO", "Guaranty Trust"), security("AAPL", "Apple", null, "US")]);
		await app.db.market.upsertPrices([
			...makeBars(
				"GTCO",
				Array.from({ length: 381 }, (_, i) => 50 + i / 10),
				"NGX",
				first,
			),
			...makeBars("AAPL", Array(381).fill(200), "US", first),
		]);
		// The naira firms from ₦1,600 to ₦1,400 a dollar, a rate every day.
		await app.db.events.upsert([
			...Array.from({ length: 381 }, (_, i) => ({
				exchange: "NGX" as const,
				symbol: "USDNGN",
				kind: "fx" as const,
				date: day(first, i - 2),
				value: 1600 - (200 * i) / 380,
			})),
			{ exchange: "NGX", symbol: "CPI", kind: "inflation", date: "2024-01-01", value: 15 },
			{ exchange: "NGX", symbol: "NTB364", kind: "tbill", date: day(today, -260), value: 16.6 },
		]);
		await app.db.jobs.set("macro:last-run", String(Date.now()));
		return app;
	}

	it("values each currency's portfolio in the other one", async () => {
		const app = await setup();
		const u = await user(app.db, { email: "pf@example.com" });
		await app.portfolio.add(u, { symbol: "GTCO", exchange: "NGX", quantity: 1000, avgCost: 50 });
		await app.portfolio.add(u, { symbol: "AAPL", exchange: "US", quantity: 2, avgCost: 150 });
		const { totals } = await app.portfolio.get(u);
		const ngn = totals.find((t) => t.currency === "NGN");
		const usd = totals.find((t) => t.currency === "USD");
		assert.deepEqual(ngn?.converted, { currency: "USD", value: 62.86, rate: 1400, date: day(isoDate(new Date()), -2) });
		assert.equal(usd?.converted?.value, 560_000, "2 × $200 × ₦1,400");
		await app.close();
	});

	it("answers /naira and nvest naira, overall and per stock", async () => {
		const app = await setup();
		const ctx = { platform: "telegram" as const, chatKey: "1", chatId: "1", isPrivate: false, user: null };
		const overview = (await app.bots.handleText("/naira", ctx)) ?? "";
		assert.match(overview, /Dollar: ₦1,400/);
		assert.match(overview, /364-day T-bill: 19\.89% a year/);
		const stock = (await app.bots.handleText("/naira AAPL", ctx)) ?? "";
		assert.match(stock, /AAPL in real terms/);
		assert.match(
			stock,
			/1Y: 0% in dollars · -\d+(\.\d+)?% in naira · -\d+(\.\d+)?% after inflation · trailed a 364-day T-bill/,
		);
		const cli = (await marketCommands.naira?.run(app, ["GTCO"], {}, true)) as {
			windows: { label: string; convertedPct: number }[];
		};
		assert.deepEqual(
			cli.windows.map((w) => w.label),
			["3M", "6M", "1Y"],
		);
		assert.ok((cli.windows.at(-1)?.convertedPct ?? 0) > 0, "naira gained, so the dollar return beats the naira one");
		await app.close();
	});
});
