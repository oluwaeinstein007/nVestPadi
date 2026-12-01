import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkEdge, clusteredEdge, describeEdge } from "../src/analysis/edge.js";
import { signalSummary } from "../src/analysis/ideas.js";
import { type Evidence, FUNDING_RULE, NGX_RULE, fundingStrategy, ruleFor } from "../src/analysis/rules.js";
import { FundingService } from "../src/services/fundingService.js";
import { makeBars, memoryDb, security } from "./helpers.js";

const trade = (entryDate: string, netReturnPct: number) => ({ entryDate, netReturnPct, exitReason: "time" as const });

/** Random entries: half winning +2%, half losing −2% in each month. */
const randomFor = (months: string[]) => months.flatMap((m) => [trade(`${m}-05`, 2), trade(`${m}-06`, -2)]);
const months = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`);

const proven: Evidence = { sample: "test", trades: 500, winRate: 55, baseRate: 48, excessPct: 0.8, t: 2.4 };

describe("clustered edge", () => {
	it("compares trades with random entries of the same month, months as the observations", () => {
		const trades = months.flatMap((m, i) => [trade(`${m}-10`, 3 + (i % 3)), trade(`${m}-11`, 1)]);
		const e = clusteredEdge(trades, randomFor(months));
		assert.equal(e?.trades, 24);
		assert.equal(e?.months, 12);
		assert.equal(e?.baseRate, 50);
		assert.equal(e?.winRate, 100);
		assert.ok((e?.excessPct ?? 0) > 2);
		assert.ok((e?.t ?? 0) > 5);
	});

	it("counts thirty trades in one month as one observation", () => {
		const burst = Array.from({ length: 30 }, () => trade("2025-03-10", 5));
		const e = clusteredEdge(burst, randomFor(months));
		assert.equal(e?.months, 1);
		assert.equal(e?.t, null);
	});

	it("ignores trades with no random entries to compare with, and open trades", () => {
		const e = clusteredEdge(
			[trade("2030-01-01", 5), { ...trade("2025-01-10", 5), exitReason: "open" as const }],
			randomFor(months),
		);
		assert.equal(e, null);
	});
});

describe("edge status", () => {
	const live = { wins: 0, trades: 0, baseRate: 48 };

	it("is unproven without research evidence, and says so when the research found it worse", () => {
		assert.equal(checkEdge("SELL", null, null, live).status, "unproven");
		const worse = checkEdge("BUY", { ...proven, winRate: 45, excessPct: -0.9, t: -3 }, null, live);
		assert.equal(worse.status, "unproven");
		assert.match(worse.note, /did worse than a random entry/);
	});

	it("is proven when the research shows an edge and nothing recent contradicts it", () => {
		const e = checkEdge(
			"BUY",
			proven,
			{ trades: 40, months: 10, winRate: 52, baseRate: 50, excessPct: 0.3, t: 0.6 },
			live,
		);
		assert.equal(e.status, "proven");
		assert.match(describeEdge(e), /^Proven edge: Beat a random entry over test/);
	});

	it("fades, then suspends, as recent results turn against the rule", () => {
		const recent = { trades: 40, months: 10, winRate: 45, baseRate: 50, excessPct: -0.6, t: -1.4 };
		assert.equal(checkEdge("BUY", proven, recent, live).status, "fading");
		assert.equal(checkEdge("BUY", proven, { ...recent, t: -2.5 }, live).status, "suspended");
	});

	it("suspends on a clearly bad live record once there are enough live outcomes", () => {
		assert.equal(checkEdge("BUY", proven, null, { wins: 4, trades: 30, baseRate: 48 }).status, "suspended");
		// Too few live outcomes to overrule the research.
		assert.equal(checkEdge("BUY", proven, null, { wins: 1, trades: 10, baseRate: 48 }).status, "proven");
	});

	it("calls a rule promising when only its recent years show an edge", () => {
		const e = checkEdge("BUY", FUNDING_RULE.evidence.BUY, null, live);
		assert.equal(e.status, "promising");
		assert.match(e.note, /2022–2026/);
		assert.match(e.note, /isn't proven yet/);
	});
});

describe("market rules", () => {
	it("uses the breakout on NGX (proven for BUY) and funding on crypto", () => {
		assert.equal(ruleFor("NGX").id, "breakout-50/200");
		assert.ok((NGX_RULE.evidence.BUY?.t ?? 0) >= 2);
		assert.equal(ruleFor("CRYPTO").id, "funding-q10");
		assert.equal(ruleFor("CRYPTO").needs, "funding");
	});

	it("buys when funding drops into the bottom 10% of the past six months, once per stretch", () => {
		const bars = makeBars("BTC", Array(260).fill(100), "CRYPTO");
		const funding = new Map(bars.map((b, i) => [b.date, i >= 240 && i < 245 ? -0.2 : 0.01 + (i % 7) * 0.001]));
		const buys = fundingStrategy(bars, { funding });
		// The 3-day average first drops below the cut on day 240, and stays down for the whole stretch.
		assert.deepEqual(
			buys.map((s) => s.index),
			[240],
		);
		assert.equal(buys[0]?.signal, "BUY");
		assert.match(buys[0]?.reason ?? "", /bottom 10%/);
		// No funding, or too little of it: no signals.
		assert.deepEqual(fundingStrategy(bars, {}), []);
		assert.deepEqual(fundingStrategy(bars, { funding: new Map([...funding].slice(0, 100)) }), []);
	});
});

describe("funding sync", () => {
	it("backfills missing days per coin, skips unlisted coins, and stops asking once up to date", async () => {
		const db = await memoryDb();
		await db.market.upsertSecurities([
			security("BTC", "Bitcoin", null, "CRYPTO"),
			security("XYZ", "Xyz", null, "CRYPTO"),
		]);
		await db.market.upsertPrices([
			...makeBars("BTC", [100], "CRYPTO", "2026-11-30"),
			...makeBars("XYZ", [1], "CRYPTO", "2026-11-30"),
		]);
		const calls: string[] = [];
		const service = new FundingService(db, async (coin, since) => {
			calls.push(`${coin}:${since}`);
			if (coin === "XYZ") return null;
			return new Map([
				["2026-11-29", 0.01],
				["2026-11-30", -0.02],
				["2026-12-01", 0.5],
			]);
		});
		const now = new Date("2026-12-01T12:00:00Z");
		const r = await service.sync(now);
		assert.deepEqual(r.unlisted, ["XYZ"]);
		assert.equal(r.days, 2, "today's partial day is left out");
		assert.deepEqual(
			(await db.events.series("CRYPTO", "BTC", "funding")).map((e) => [e.date, e.value]),
			[
				["2026-11-29", 0.01],
				["2026-11-30", -0.02],
			],
		);
		calls.length = 0;
		await service.sync(now);
		assert.deepEqual(calls, [], "nothing to fetch once yesterday is stored, and unlisted coins aren't retried");
		await db.close();
	});

	it("feeds stored funding into the crypto market's signals", async () => {
		const db = await memoryDb();
		const bars = makeBars("BTC", Array(260).fill(100), "CRYPTO");
		await db.market.upsertSecurities([security("BTC", "Bitcoin", null, "CRYPTO")]);
		await db.market.upsertPrices(bars);
		await db.events.upsert(
			bars.map((b, i) => ({
				exchange: "CRYPTO" as const,
				symbol: "BTC",
				kind: "funding" as const,
				date: b.date,
				value: i === bars.length - 1 ? -0.3 : 0.02,
			})),
		);
		const summary = await signalSummary(db, "CRYPTO");
		assert.equal(summary.BUY.rule.id, "funding-q10");
		assert.equal(summary.BUY.edge.status, "promising");
		assert.equal(summary.SELL.edge.status, "unproven");
		await db.close();
	});
});
