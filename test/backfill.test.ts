import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { BackfillJob, type BackfillSource, type HistoryCoverage } from "../src/services/backfillJob.js";
import { MIN_HISTORY, MarketService } from "../src/services/marketService.js";
import { dropTestDatabases, makeBars, marketOptions, memoryDb, security } from "./helpers.js";

/** A fake market: `due` stocks to fill; each batch loads the ones it tries unless the source is "down". */
function fakeSource(due: number, options: { down?: boolean; gate?: Promise<void> } = {}) {
	const symbols = Array.from({ length: due }, (_, i) => `S${i}`);
	const total = due + 5;
	const source: BackfillSource & { calls: number; forced: boolean[] } = {
		calls: 0,
		forced: [],
		async coverage(): Promise<HistoryCoverage> {
			return { exchange: "NGX", total, ready: total - due - 3, thin: due + 3, due };
		},
		async backfillBatch(_exchange, { limit, force, skip }) {
			source.calls++;
			source.forced.push(Boolean(force));
			await options.gate;
			const tried = symbols.filter((s) => !skip?.has(s)).slice(0, limit);
			for (const s of tried) skip?.add(s);
			return { tried, loaded: options.down ? 0 : tried.length };
		},
	};
	return source;
}

const settle = async (job: BackfillJob) => {
	for (let i = 0; i < 200 && job.running; i++) await new Promise((r) => setTimeout(r, 5));
	return job.current();
};

describe("history backfill job", () => {
	it("works through every due stock in batches and reports what it loaded", async () => {
		const source = fakeSource(25);
		const job = new BackfillJob(source);
		const started = await job.start("NGX");
		assert.equal(started.state, "running");
		assert.equal(started.total, 25);
		const done = await settle(job);
		assert.equal(done.state, "done");
		assert.equal(done.attempted, 25);
		assert.equal(done.loaded, 25);
		assert.equal(source.calls, 4, "batches of 10, then one that finds nothing left");
		assert.match(done.message ?? "", /Loaded history for 25 of 25/);
	});

	it("finishes at once when nothing is due, and says why", async () => {
		const job = new BackfillJob(fakeSource(0));
		const s = await job.start("NGX");
		assert.equal(s.state, "done");
		assert.match(s.message ?? "", /failed recently|enough history/);
	});

	it("refuses a second run while one is going, and can be stopped", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const job = new BackfillJob(fakeSource(100, { gate }));
		await job.start("NGX");
		await assert.rejects(job.start("NGX"), /already running/);
		assert.equal(job.stop().state, "stopping");
		release();
		const end = await settle(job);
		assert.equal(end.state, "stopped");
		assert.ok(end.attempted < 100, "stopped part-way");
	});

	it("gives up with a clear message when the source loads nothing, instead of burning the day's attempts", async () => {
		const source = fakeSource(200, { down: true });
		const job = new BackfillJob(source);
		await job.start("NGX");
		const end = await settle(job);
		assert.equal(end.state, "failed");
		assert.match(end.message ?? "", /unreachable/);
		assert.equal(source.calls, 3, "stopped after three empty batches (30 stocks), not all 200");
		assert.match(end.message ?? "", /Retry all/);
	});

	it("can be forced to retry stocks that failed recently, and says so when none are due", async () => {
		const blocked: BackfillSource = {
			coverage: async () => ({ exchange: "NGX", total: 9, ready: 0, thin: 9, due: 0 }),
			backfillBatch: async (_e, { force, skip }) => {
				const tried = force ? ["A", "B"].filter((s) => !skip?.has(s)) : [];
				for (const s of tried) skip?.add(s);
				return { tried, loaded: tried.length };
			},
		};
		const job = new BackfillJob(blocked);
		const plain = await job.start("NGX");
		assert.equal(plain.state, "done");
		assert.match(plain.message ?? "", /Retry all/);
		const forced = await job.start("NGX", { force: true });
		assert.equal(forced.total, 9, "a forced run counts every thin stock");
		assert.equal((await settle(job)).loaded, 2);
	});

	it("reports an error from the source", async () => {
		const job = new BackfillJob({
			coverage: async () => ({ exchange: "NGX", total: 9, ready: 0, thin: 9, due: 9 }),
			backfillBatch: async () => {
				throw new Error("boom");
			},
		});
		await job.start("NGX");
		const end = await settle(job);
		assert.equal(end.state, "failed");
		assert.match(end.message ?? "", /boom/);
	});
});

describe("backfill retry rules", () => {
	const kb = {} as never;
	const thinDb = async () => {
		const db = await memoryDb();
		await db.market.upsertSecurities([security("AAA", "A Plc"), security("BBB", "B Plc"), security("CCC", "C Plc")]);
		await db.market.upsertPrices(makeBars("AAA", [1, 2, 3])); // 3 bars: thin
		return db;
	};

	it("lets a stock that failed in an outage be retried within the hour, not tomorrow", async () => {
		const db = await thinDb();
		const market = new MarketService(db, kb, marketOptions);
		// Simulate what an unreachable source leaves behind: a retry marker that has already expired, and one that hasn't.
		await db.jobs.set("history:NGX:AAA", `retry:${new Date(Date.now() - 1000).toISOString()}`);
		await db.jobs.set("history:NGX:BBB", `retry:${new Date(Date.now() + 20 * 60_000).toISOString()}`);
		await db.jobs.set("history:NGX:CCC", new Date().toISOString().slice(0, 10)); // not found today
		const c = await market.coverage("NGX");
		assert.equal(c.thin, 3);
		assert.equal(c.due, 1, "only the expired retry marker is due");
		const batch = await market.backfillBatch("NGX", { limit: 10, force: true, skip: new Set(["AAA"]) });
		assert.ok(!batch.tried.includes("AAA"), "a forced run still honours the caller's skip set");
		assert.deepEqual(batch.tried.sort(), ["BBB", "CCC"], "force ignores both kinds of marker");
		assert.ok(MIN_HISTORY > 3);
		await db.close();
	});
});

after(dropTestDatabases);
