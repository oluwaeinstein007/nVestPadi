import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { dividendCalendar, dividendSummary } from "../src/analysis/dividends.js";
import { type ListedDividend, usDate } from "../src/markets/payouts.js";
import { PayoutService, type PayoutSources } from "../src/services/payoutService.js";
import { dropTestDatabases, memoryDb, security, seed } from "./helpers.js";

after(dropTestDatabases);

const div = (symbol: string, exDate: string, extra: Partial<ListedDividend> = {}): ListedDividend => ({
	symbol,
	exDate,
	amount: 0.5,
	currency: "USD",
	kind: "Cash",
	recordDate: exDate,
	paymentDate: null,
	declaredDate: null,
	annualAmount: 2,
	...extra,
});

describe("US dividends", () => {
	it("reads Nasdaq's MM/DD/YYYY dates", () => {
		assert.equal(usDate("12/03/2026"), "2026-12-03");
		assert.equal(usDate("N/A"), null);
	});

	it("builds the calendar from stored dividends, with buy-by one trading day before the ex-date", async () => {
		const db = await memoryDb();
		await seed(db, [{ s: security("KO", "Coca-Cola", "Consumer", "US"), closes: [60, 62] }]);
		await db.listedDividends.upsert("US", [
			// Monday ex-date: the trading day before is the previous Friday.
			div("KO", "2026-12-07", { paymentDate: "2026-12-15", amount: 0.53, annualAmount: 2.12 }),
			div("KO", "2026-09-15", { paymentDate: "2026-10-01" }),
		]);
		const calendar = await dividendCalendar(db, "US", { today: "2026-12-01" });
		assert.equal(calendar.length, 1);
		const [e] = calendar;
		assert.equal(e?.exDate, "2026-12-07");
		assert.equal(e?.buyBy, "2026-12-04");
		assert.equal(e?.status, "open");
		assert.equal(e?.payoutYieldPct, 0.85);
		assert.equal(e?.annualYieldPct, 3.42);

		const passed = await dividendCalendar(db, "US", { today: "2026-12-10" });
		assert.equal(passed[0]?.status, "qualified");
		assert.equal((await dividendCalendar(db, "US", { today: "2026-12-20" }))[0]?.status, "paid");
		assert.deepEqual(await dividendCalendar(db, "CRYPTO"), []);
		await db.close();
	});

	it("keeps record and payment dates when a later source only knows the ex-date", async () => {
		const db = await memoryDb();
		await db.listedDividends.upsert("US", [div("KO", "2026-12-07", { paymentDate: "2026-12-15" })]);
		await db.listedDividends.upsert("US", [div("KO", "2026-12-07", { recordDate: null, annualAmount: null })]);
		const [row] = await db.listedDividends.forSymbol("US", "KO");
		assert.equal(row?.paymentDate, "2026-12-15");
		assert.equal(row?.recordDate, "2026-12-07");
		assert.equal(row?.annualAmount, 2);
		await db.close();
	});

	it("syncs the weekday calendar for tracked stocks only, and not again within a few hours", async () => {
		const db = await memoryDb();
		await seed(db, [{ s: security("KO", "Coca-Cola", null, "US"), closes: [60, 62] }]);
		const asked: string[] = [];
		const sources: PayoutSources = {
			calendarDay: async (date) => {
				asked.push(date);
				return date === "2026-12-07" ? [div("KO", date), div("ZZZ", date)] : [];
			},
			history: async () => [],
			staking: async () => [],
		};
		const service = new PayoutService(db, sources);
		const first = await service.sync(new Date("2026-12-01T10:00:00Z"));
		assert.equal(first.stored, 1);
		assert.ok(asked.length > 40 && asked.every((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())));
		assert.deepEqual(
			(await db.listedDividends.from("US", "2026-12-01")).map((d) => d.symbol),
			["KO"],
		);
		asked.length = 0;
		assert.equal((await service.sync(new Date("2026-12-01T12:00:00Z"))).skipped, true);
		assert.deepEqual(asked, []);
		await db.close();
	});

	it("reads a stock's past payouts once a day and sums the trailing year", async () => {
		const db = await memoryDb();
		await seed(db, [{ s: security("KO", "Coca-Cola", null, "US"), closes: [50, 50] }]);
		let calls = 0;
		const service = new PayoutService(db, {
			calendarDay: async () => [],
			staking: async () => [],
			history: async (symbol) => {
				calls++;
				return [
					div(symbol, "2026-03-14", { amount: 0.5 }),
					div(symbol, "2026-06-13", { amount: 0.5 }),
					div(symbol, "2024-06-13"),
				];
			},
		});
		await service.ensureHistory("KO");
		await service.ensureHistory("KO");
		assert.equal(calls, 1);
		const s = await dividendSummary(db, "US", "KO", "2026-12-01");
		assert.equal(s.trailingCount, 2);
		assert.equal(s.trailingAmount, 1);
		assert.equal(s.trailingYieldPct, 2);
		await db.close();
	});

	it("ignores symbols it doesn't track and never doubles a dividend Yahoo dates a day differently", async () => {
		const db = await memoryDb();
		await seed(db, [{ s: security("KO", "Coca-Cola", null, "US"), closes: [50, 50] }]);
		await db.listedDividends.upsert("US", [div("KO", "2026-12-03", { amount: 0.53, paymentDate: "2026-12-15" })]);
		const asked: string[] = [];
		const service = new PayoutService(db, {
			calendarDay: async () => [],
			staking: async () => [],
			history: async (symbol) => {
				asked.push(symbol);
				// Same dividend, a day off and split-adjusted, plus an older one Nasdaq doesn't have.
				return [div(symbol, "2026-12-02", { amount: 0.5 }), div(symbol, "2026-09-02", { amount: 0.5 })];
			},
		});
		await service.ensureHistory("NOTATICKER");
		assert.deepEqual(asked, []);
		await service.ensureHistory("KO");
		const rows = await db.listedDividends.forSymbol("US", "KO");
		assert.deepEqual(
			rows.map((r) => [r.exDate, r.amount]),
			[
				["2026-12-03", 0.53],
				["2026-09-02", 0.5],
			],
		);
		await db.close();
	});

	it("retries soon after a run where every day failed, and doesn't run twice at once", async () => {
		const db = await memoryDb();
		await seed(db, [{ s: security("KO", "Coca-Cola", null, "US"), closes: [60, 62] }]);
		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let down = true;
		const service = new PayoutService(db, {
			calendarDay: async () => {
				calls++;
				await gate;
				if (down) throw new Error("blocked");
				return [];
			},
			history: async () => [],
			staking: async () => [],
		});
		const first = service.sync(new Date("2026-12-01T10:00:00Z"));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal((await service.sync(new Date("2026-12-01T10:00:01Z"))).skipped, true);
		release();
		const r = await first;
		assert.equal(r.stored, 0);
		assert.equal(r.errors.length, r.days);
		// Not the usual six hours: half an hour on, it runs again and this time succeeds.
		assert.equal((await service.sync(new Date("2026-12-01T10:20:00Z"))).skipped, true);
		down = false;
		const callsBefore = calls;
		assert.equal((await service.sync(new Date("2026-12-01T10:40:00Z"))).skipped, false);
		assert.ok(calls > callsBefore);
		await db.close();
	});

	it("serves staking yields from a one-hour cache and survives a failing source", async () => {
		const db = await memoryDb();
		let fail = false;
		let calls = 0;
		const service = new PayoutService(db, {
			calendarDay: async () => [],
			history: async () => [],
			staking: async () => {
				calls++;
				if (fail) throw new Error("down");
				return [{ symbol: "ETH", network: "Ethereum", token: "stETH", protocol: "Lido", apy: 2.3, tvlUsd: 1e10 }];
			},
		});
		const t = Date.now();
		assert.equal((await service.stakingYields(t)).length, 1);
		assert.equal((await service.stakingYields(t + 60_000)).length, 1);
		assert.equal(calls, 1);
		fail = true;
		assert.equal((await service.stakingYields(t + 2 * 3_600_000)).length, 1);
		await db.close();
	});
});
