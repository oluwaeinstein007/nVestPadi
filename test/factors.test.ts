import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { estimateConfidence } from "../src/analysis/confidence.js";
import {
	type FactorEvidence,
	MIN_PER_GROUP,
	type ScoredTrade,
	adjustConfidence,
	adjustmentFor,
	buildMarketFacts,
	compareGroups,
	factorEvidence,
	newsFlags,
	outlookNotes,
	priceReadings,
	replayTrades,
	volumeRatio,
} from "../src/analysis/factors.js";
import { signalIdeas } from "../src/analysis/ideas.js";
import { analyzeSignals } from "../src/analysis/signals.js";
import { SignalLedger } from "../src/services/signalLedger.js";
import { dropTestDatabases, makeBars, memoryDb, security } from "./helpers.js";

after(dropTestDatabases);

/** `n` trades with `wins` winners, all carrying `flag` for `id`. */
function trades(id: "news_agrees" | "volume_surge", flag: boolean, n: number, wins: number): ScoredTrade[] {
	return Array.from({ length: n }, (_, i) => ({ flags: { [id]: flag }, win: i < wins }));
}

describe("comparing outcomes with and without a factor", () => {
	it("gives the gap and a z-score, and nothing when a side is empty", () => {
		const r = compareGroups({ trades: 100, wins: 60, winRate: 60 }, { trades: 100, wins: 40, winRate: 40 });
		assert.equal(r?.liftPts, 20);
		assert.ok(r && r.z > 2.8 && r.z < 2.9, `z ${r?.z}`);
		assert.equal(compareGroups({ trades: 0, wins: 0, winRate: null }, { trades: 5, wins: 2, winRate: 40 }), null);
	});

	it("waits for enough trades on both sides before judging", () => {
		const few = factorEvidence(
			[...trades("news_agrees", true, 29, 25), ...trades("news_agrees", false, 200, 80)],
			"live",
			["news_agrees"],
		);
		assert.equal(few[0]?.status, "collecting");
	});

	it("calls a big, well-sampled gap helpful or harmful and a small one unclear", () => {
		const gap = (a: number, b: number) =>
			factorEvidence([...trades("news_agrees", true, 100, a), ...trades("news_agrees", false, 100, b)], "live", [
				"news_agrees",
			])[0];
		assert.equal(gap(65, 40)?.status, "helps");
		assert.equal(gap(35, 60)?.status, "hurts");
		assert.equal(gap(52, 45)?.status, "no-clear-effect");
		assert.ok(MIN_PER_GROUP >= 30);
	});

	it("ignores trades where a factor couldn't be read", () => {
		const e = factorEvidence(
			[...trades("volume_surge", true, 40, 20), { flags: { volume_surge: null }, win: true }],
			"live",
			["volume_surge"],
		)[0];
		assert.equal(e?.withFactor.trades, 40);
		assert.equal(e?.without.trades, 0);
	});
});

describe("adjusting confidence", () => {
	const base = estimateConfidence({ wins: 6, trades: 10 }, { wins: 300, trades: 500 }, { wins: 0, trades: 0 }, 45);
	const evidence = (status: FactorEvidence["status"], liftPts: number): FactorEvidence[] => [
		{
			id: "news_agrees",
			label: "Headlines agree",
			hypothesis: "",
			source: "live",
			withFactor: { trades: 60, wins: 40, winRate: 66.7 },
			without: { trades: 60, wins: 20, winRate: 33.3 },
			liftPts,
			z: 3.5,
			status,
		},
	];

	it("changes nothing for unproven factors, or when the factor isn't present", () => {
		assert.equal(adjustConfidence(base, { news_agrees: true }, evidence("no-clear-effect", 20)), base);
		assert.equal(adjustConfidence(base, { news_agrees: true }, evidence("collecting", 20)), base);
		assert.equal(adjustConfidence(base, { news_agrees: false }, evidence("helps", 20)), base);
		assert.equal(adjustConfidence(base, {}, evidence("helps", 20)), base);
	});

	it("applies half of a proven gap, capped, and says so", () => {
		const up = adjustConfidence(base, { news_agrees: true }, evidence("helps", 10));
		assert.equal(up.probability, base.probability + 5);
		assert.equal(up.low, base.low + 5);
		assert.deepEqual(
			up.adjustment?.factors.map((f) => f.id),
			["news_agrees"],
		);
		const capped = adjustmentFor({ news_agrees: true }, evidence("helps", 40));
		assert.equal(capped.points, 6);
		const down = adjustConfidence(base, { news_agrees: true }, evidence("hurts", -10));
		assert.equal(down.probability, base.probability - 5);
	});
});

describe("reading a signal's context", () => {
	it("reads news agreement from the average tone, needing a few stories", () => {
		assert.deepEqual(newsFlags("BUY", { count: 3, score: 0.5 }, 2), { news_agrees: true, news_conflicts: false });
		assert.deepEqual(newsFlags("SELL", { count: 3, score: 0.5 }, 2), { news_agrees: false, news_conflicts: true });
		assert.deepEqual(newsFlags("BUY", { count: 1, score: 0.9 }, 2), { news_agrees: false, news_conflicts: false });
		assert.deepEqual(newsFlags("BUY", { count: 4, score: 0.05 }, 2), { news_agrees: false, news_conflicts: false });
		assert.deepEqual(newsFlags("BUY", null, 2), { news_agrees: false, news_conflicts: false });
	});

	it("reads volume against the previous 20 sessions", () => {
		const bars = makeBars("A", Array(40).fill(10)).map((b, i) => ({ ...b, volume: i === 30 ? 3000 : 1000 }));
		assert.equal(volumeRatio(bars, 30), 3);
		assert.equal(volumeRatio(bars, 10), null);
	});

	it("reads the market's trend and relative strength on the signal's date, flipped for a SELL", () => {
		// 12 stocks drifting up, one of them rising faster.
		const histories = Array.from({ length: 12 }, (_, s) =>
			makeBars(
				`S${s}`,
				Array.from({ length: 120 }, (_, i) => 100 + i * (s === 0 ? 1 : 0.2)),
			),
		);
		const facts = buildMarketFacts(histories);
		const at = histories[0] as (typeof histories)[number];
		const buy = priceReadings("BUY", at, 100, facts);
		assert.equal(buy.flags.with_market, true);
		assert.equal(buy.flags.relative_strength, true);
		assert.equal(buy.uptrendShare, 1);
		const sell = priceReadings("SELL", at, 100, facts);
		assert.equal(sell.flags.with_market, false);
		assert.equal(sell.flags.relative_strength, false);
		// Too few securities: the market's trend can't be read.
		assert.equal(priceReadings("BUY", at, 100, buildMarketFacts(histories.slice(0, 3))).flags.with_market, null);
	});

	it("explains readings in words and marks proven ones", () => {
		const notes = outlookNotes(
			"BUY",
			{
				flags: { volume_surge: true, with_market: false, news_conflicts: true },
				volumeRatio: 2.1,
				uptrendShare: 0.31,
				ret60: null,
				medianRet60: null,
				news: { count: 3, score: -0.4 },
				dividendDate: null,
			},
			[],
		);
		assert.deepEqual(
			notes.map((n) => [n.id, n.lean]),
			[
				["volume_surge", "supports"],
				["with_market", "cautions"],
				["news_conflicts", "cautions"],
			],
		);
		assert.match(notes[1]?.text ?? "", /31% of stocks are above their 50-day average/);
	});
});

describe("replay and the live ledger", () => {
	it("replays the rules over histories and reads price factors at each signal", async () => {
		const bars = (n: number) =>
			makeBars(`S${n}`, [
				...Array.from({ length: 260 }, (_, i) => 100 + i * 0.1),
				...Array.from({ length: 40 }, (_, i) => 130 + i),
			]);
		const out = await replayTrades(
			Array.from({ length: 12 }, (_, i) => bars(i)),
			async (b) => analyzeSignals(b, { maxTrades: Number.MAX_SAFE_INTEGER }).trades,
		);
		assert.ok(out.length > 0);
		assert.ok(out.every((t) => typeof t.flags.with_market === "boolean" || t.flags.with_market === null));
	});

	it("stores readings with each logged signal and uses them as live evidence once scored", async () => {
		const db = await memoryDb();
		await db.market.upsertSecurities([security("GTCO", "Guaranty Trust")]);
		const closes = Array.from({ length: 150 }, (_, i) => 100 + i * 0.1);
		for (let i = 0; i < 130; i++) closes.push(115 + (i % 2 ? 0.5 : -0.5));
		closes.push(118);
		await db.market.upsertPrices(makeBars("GTCO", closes));
		// Two agreeing stories this week.
		const today = new Date().toISOString().slice(0, 19).replace("T", " ");
		for (const [n, score] of [
			["a", 0.6],
			["b", 0.5],
		] as const) {
			await db.news.save(
				{
					urlHash: n,
					url: `https://x.test/${n}`,
					title: `GTCO ${n}`,
					source: "T",
					market: "NGX",
					snippet: null,
					publishedAt: today,
					sentiment: score,
				},
				[{ exchange: "NGX", symbol: "GTCO" }],
			);
		}
		const [idea] = await signalIdeas(db, "NGX");
		assert.equal(idea?.factors.news?.count, 2);
		assert.equal(idea?.factors.flags.news_agrees, true);
		assert.ok(idea?.outlook.some((n) => n.id === "news_agrees" && n.lean === "supports" && n.proven === null));
		// Unproven: the displayed chance is the plain estimate.
		assert.equal(idea?.confidence.adjustment, undefined);

		await new SignalLedger(db).update("NGX");
		const [logged] = await db.signals.list();
		assert.equal(logged?.factors?.flags.news_agrees, true);
		assert.equal(logged?.factors?.news?.count, 2);
		await db.close();
	});
});
