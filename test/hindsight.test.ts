import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NO_COSTS } from "../src/analysis/costs.js";
import {
	bestTrade,
	bestTradeByAmount,
	capture,
	hindsightWindows,
	maxDrawdown,
	newLowIndexes,
	rangeVersusTrade,
	runningLow,
} from "../src/analysis/hindsight.js";
import { makeBars } from "./helpers.js";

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
