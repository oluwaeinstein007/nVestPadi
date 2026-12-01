import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { marketCommands } from "../src/cli/commands/market.js";
import { parseConfig } from "../src/config.js";
import { isoDate } from "../src/lib/util.js";
import type { ListedDividend } from "../src/markets/payouts.js";
import type { BotContext } from "../src/services/botService.js";
import { PayoutService } from "../src/services/payoutService.js";
import { TestMailer, dropTestDatabases, security, seed, testEnv } from "./helpers.js";

after(dropTestDatabases);

const ctx = (overrides: Partial<BotContext> = {}): BotContext => ({
	platform: "telegram",
	chatKey: "1",
	chatId: "1",
	isPrivate: true,
	user: null,
	...overrides,
});

const inDays = (n: number) => isoDate(new Date(Date.now() + n * 86_400_000));

async function setup() {
	const app = await createApp(parseConfig(await testEnv()), { mailer: new TestMailer() });
	await seed(app.db, [
		{ s: security("KO", "Coca-Cola", "Consumer", "US"), closes: [60, 62] },
		{ s: security("BTC", "Bitcoin", null, "CRYPTO"), closes: [90_000, 91_000] },
	]);
	const div = (exDate: string, amount: number): ListedDividend => ({
		symbol: "KO",
		exDate,
		amount,
		currency: "USD",
		kind: "Cash",
		recordDate: exDate,
		paymentDate: inDays(25),
		declaredDate: null,
		annualAmount: 2.12,
	});
	// No network: the calendar and Yahoo's history are stubbed, and a recent run means the background sync is skipped.
	app.payouts = new PayoutService(app.db, {
		calendarDay: async () => [],
		history: async () => [div(inDays(-90), 0.53)],
		staking: async () => [
			{ symbol: "ETH", network: "Ethereum", token: "stETH", protocol: "Lido", apy: 2.3, tvlUsd: 1.6e10 },
		],
	});
	await app.db.jobs.set("payouts:last-run", String(Date.now()));
	await app.db.listedDividends.upsert("US", [div(inDays(10), 0.53)]);
	return app;
}

describe("dividends in the bots and CLI", () => {
	it("answers /dividends us with open payouts and the ex-dividend rule", async () => {
		const app = await setup();
		const text = (await app.bots.handleText("/dividends us", ctx())) ?? "";
		assert.match(text, /US stocks dividends you can still get/);
		assert.match(text, /\*\*KO\*\* \$0\.53 Cash/);
		assert.match(text, /ex-date /);
		assert.match(text, /trading day before it \(T\+1\)/);
		await app.db.close();
	});

	it("uses the user's default market when none is given", async () => {
		const app = await setup();
		const text = (await app.bots.handleText("/dividends", ctx())) ?? "";
		assert.match(text, /Nigerian Exchange dividends/);
		await app.db.close();
	});

	it("gives one US stock's record and trailing yield", async () => {
		const app = await setup();
		const text = (await app.bots.handleText("/dividends KO", ctx())) ?? "";
		assert.match(text, /\*\*KO dividends\*\*/);
		assert.match(text, /Past 12 months: \$0\.53 per share/);
		assert.match(text, /Next: \$0\.53 Cash/);
		await app.db.close();
	});

	it("lists staking yields for crypto instead of dividends", async () => {
		const app = await setup();
		const market = (await app.bots.handleText("/dividends crypto", ctx())) ?? "";
		assert.match(market, /\*\*ETH\*\* 2\.3% a year \(stETH via Lido, Ethereum\)/);
		const coin = (await app.bots.handleText("/dividends BTC", ctx())) ?? "";
		assert.match(coin, /coins pay no dividends/);
		await app.db.close();
	});

	it("serves the CLI calendar, a stock's history and crypto staking as JSON", async () => {
		const app = await setup();
		const run = (args: string[], flags: Record<string, string | boolean | undefined>) =>
			marketCommands.dividends?.run(app, args, flags, true) as Promise<unknown>;
		const calendar = (await run([], { exchange: "US" })) as { symbol: string; exDate: string }[];
		assert.deepEqual(
			calendar.map((e) => e.symbol),
			["KO"],
		);
		const stock = (await run(["KO"], {})) as { exchange: string; next: { amount: number } | null };
		assert.equal(stock.exchange, "US");
		assert.equal(stock.next?.amount, 0.53);
		const staking = (await run([], { exchange: "CRYPTO" })) as { symbol: string }[];
		assert.equal(staking[0]?.symbol, "ETH");
		await app.db.close();
	});
});

describe("background work after a sync", () => {
	it("lets a one-shot command wait for the insider and dividend refreshes before closing", async () => {
		const app = await createApp(parseConfig(await testEnv()), { mailer: new TestMailer() });
		app.market.sync = async () => ({ exchange: "US", securities: 0, bars: 0, date: null, indexed: 0, failed: [] });
		let finish = () => {};
		const done: string[] = [];
		app.insiders.sync = () =>
			new Promise((resolve) => {
				finish = () => {
					done.push("insiders");
					resolve({ skipped: false, stored: 0, openInsider: 0, sec: null, discovered: [], errors: [] });
				};
			});
		app.payouts.sync = async () => {
			done.push("payouts");
			throw new Error("Nasdaq down");
		};
		await app.syncAndAlert(["US"]);
		let idle = false;
		const waiting = app.idle().then(() => {
			idle = true;
		});
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(idle, false, "still waiting for the insider sync");
		finish();
		await waiting;
		assert.deepEqual(done.sort(), ["insiders", "payouts"], "a failure is logged, not thrown");
		await app.close();
	});
});
