import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signalIdeas, signalSummaries } from "../src/analysis/ideas.js";
import { INSIDER_RULE, insiderStrategy, rulesFor } from "../src/analysis/rules.js";
import { loadContext } from "../src/analysis/signalContext.js";
import { type InsiderPurchase, parseForm4, parseOpenInsider } from "../src/markets/insiders.js";
import { InsiderService, type InsiderSources, discoveredSymbols, role } from "../src/services/insiderService.js";
import { makeBars, memoryDb, security } from "./helpers.js";

const FORM4 = `<?xml version="1.0"?>
<ownershipDocument>
	<issuer><issuerCik>0000001</issuerCik><issuerName>Acme Corp</issuerName><issuerTradingSymbol>acme</issuerTradingSymbol></issuer>
	<reportingOwner>
		<reportingOwnerId><rptOwnerName>Doe Jane A</rptOwnerName></reportingOwnerId>
		<reportingOwnerRelationship><isDirector>1</isDirector><isOfficer>1</isOfficer><officerTitle>Chief Executive Officer</officerTitle></reportingOwnerRelationship>
	</reportingOwner>
	<nonDerivativeTable>
		<nonDerivativeTransaction>
			<transactionDate><value>2026-11-02</value></transactionDate>
			<transactionCoding><transactionCode>P</transactionCode></transactionCoding>
			<transactionAmounts>
				<transactionShares><value>10000</value></transactionShares>
				<transactionPricePerShare><value>20.5</value></transactionPricePerShare>
				<transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
			</transactionAmounts>
		</nonDerivativeTransaction>
		<nonDerivativeTransaction>
			<transactionDate><value>2026-11-03</value></transactionDate>
			<transactionCoding><transactionCode>P</transactionCode></transactionCoding>
			<transactionAmounts>
				<transactionShares><value>5000</value></transactionShares>
				<transactionPricePerShare><value>21</value></transactionPricePerShare>
				<transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode>
			</transactionAmounts>
		</nonDerivativeTransaction>
		<nonDerivativeTransaction>
			<transactionDate><value>2026-11-03</value></transactionDate>
			<transactionCoding><transactionCode>S</transactionCode></transactionCoding>
			<transactionAmounts>
				<transactionShares><value>99999</value></transactionShares>
				<transactionPricePerShare><value>21</value></transactionPricePerShare>
				<transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
			</transactionAmounts>
		</nonDerivativeTransaction>
	</nonDerivativeTable>
</ownershipDocument>`;

const OPENINSIDER = `<table class="tinytable"><thead><tr>
	<th>X</th><th>Filing&nbsp;Date</th><th>Trade&nbsp;Date</th><th>Ticker</th><th>Company Name</th><th>Insider Name</th>
	<th>Title</th><th>Trade Type</th><th>Price</th><th>Qty</th><th>Owned</th><th>ΔOwn</th><th>Value</th>
</tr></thead><tbody>
	<tr><td></td><td>2026-11-04 16:20:00</td><td>2026-11-03</td><td>ACME</td><td>Acme Corp</td><td>Doe Jane A</td>
		<td>CEO</td><td>P - Purchase</td><td>$20.67</td><td>+15,000</td><td>100,000</td><td>+18%</td><td>+$310,000</td></tr>
	<tr><td></td><td>2026-11-05 09:00:00</td><td>2026-11-04</td><td>ACME</td><td>Acme Corp</td><td>Roe Rick</td>
		<td>Dir</td><td>P - Purchase</td><td>$20</td><td>+6,000</td><td>6,000</td><td>New</td><td>+$120,000</td></tr>
	<tr><td></td><td>2026-11-05 09:00:00</td><td>2026-11-04</td><td>ZZZ</td><td>Zed</td><td>Big Seller</td>
		<td>CFO</td><td>S - Sale</td><td>$5</td><td>-1</td><td>0</td><td>-100%</td><td>-$900,000</td></tr>
</tbody></table>`;

describe("insider filings", () => {
	it("reads the open-market purchases in a Form 4, ignoring sales", () => {
		assert.deepEqual(parseForm4(FORM4, "2026-11-04"), {
			symbol: "ACME",
			filed: "2026-11-04",
			traded: "2026-11-03",
			insider: "Doe Jane A",
			title: "Chief Executive Officer",
			value: 10000 * 20.5 + 5000 * 21,
			price: 20.67,
		});
		assert.equal(parseForm4(FORM4.replaceAll("<transactionCode>P<", "<transactionCode>A<"), "2026-11-04"), null);
	});

	it("reads OpenInsider purchases by column name", () => {
		const rows = parseOpenInsider(OPENINSIDER);
		assert.equal(rows.length, 2);
		assert.deepEqual(rows[0], {
			symbol: "ACME",
			filed: "2026-11-04",
			traded: "2026-11-03",
			insider: "Doe Jane A",
			title: "CEO",
			value: 310000,
			price: 20.67,
		});
		assert.deepEqual(parseOpenInsider("<html>no table</html>"), []);
	});

	it("treats SEC's long titles and the sites' short ones as the same role", () => {
		assert.equal(role("Chief Executive Officer"), "CEO/CFO");
		assert.equal(role("Pres, CEO"), "CEO/CFO");
		assert.equal(role("EVP, Chief Financial Officer"), "CEO/CFO");
		assert.equal(role("Dir"), "Officer/Director");
		assert.equal(role("COO"), "Officer/Director");
	});
});

/** 260 sessions of a liquid stock (volume × price ≫ $1M a day). */
const liquidBars = (symbol = "ACME") =>
	makeBars(symbol, Array(260).fill(50), "US").map((b) => ({ ...b, volume: 1_000_000 }));

describe("CEO/CFO buying rule", () => {
	it("buys on the filing session of a CEO/CFO purchase of $250k+, once public", () => {
		const bars = liquidBars();
		const filed = bars[250]?.date as string;
		const signals = insiderStrategy(bars, {
			insiderBuys: [
				{ filed, insider: "DOE JANE A", title: "CEO/CFO", value: 300_000 },
				{ filed, insider: "ROE RICK", title: "CEO/CFO", value: 900_000 },
				// Too small, and not a CEO/CFO: neither fires.
				{ filed: bars[230]?.date as string, insider: "SMALL", title: "CEO/CFO", value: 50_000 },
				{ filed: bars[240]?.date as string, insider: "DIRECTOR", title: "Officer/Director", value: 5_000_000 },
			],
		});
		assert.equal(signals.length, 1, "two buys filed the same day are one signal");
		assert.equal(signals[0]?.index, 250);
		assert.equal(signals[0]?.strength, "strong");
		assert.match(signals[0]?.reason ?? "", /DOE JANE A .* and ROE RICK .* bought \$1\.2M/);
	});

	it("skips stocks too thinly traded to act on", () => {
		const bars = liquidBars().map((b) => ({ ...b, volume: 100 }));
		const filed = bars[250]?.date as string;
		assert.deepEqual(
			insiderStrategy(bars, { insiderBuys: [{ filed, insider: "X", title: "CEO/CFO", value: 1e6 }] }),
			[],
		);
	});

	it("leads the US market's rules, with breakouts kept as information", () => {
		assert.deepEqual(
			rulesFor("US").map((r) => r.id),
			[INSIDER_RULE.id, "breakout-50/200"],
		);
		assert.ok((INSIDER_RULE.evidence.BUY?.t ?? 0) >= 2);
	});
});

describe("insider sync", () => {
	const purchase = (p: Partial<InsiderPurchase>): InsiderPurchase => ({
		symbol: "ACME",
		filed: "2026-11-04",
		traded: "2026-11-03",
		insider: "Doe Jane A",
		title: "CEO",
		value: 310_000,
		price: 20.67,
		...p,
	});

	async function setup() {
		const db = await memoryDb();
		await db.market.upsertSecurities([security("ACME", "Acme", null, "US"), security("OTHER", "Other", null, "US")]);
		const bars = liquidBars();
		await db.market.upsertPrices([...bars, ...liquidBars("OTHER")]);
		return { db, bars };
	}

	it("merges both sources, storing a purchase both report once, for tracked stocks only", async () => {
		const { db } = await setup();
		const calls: string[] = [];
		const sources: InsiderSources = {
			openInsider: async (from, to) => {
				calls.push(`oi ${from} ${to}`);
				// A director's purchase in an untracked stock: neither stored nor a reason to start tracking it.
				return [purchase({}), purchase({ symbol: "NOTTRACKED", title: "Dir" })];
			},
			secTickers: async () => new Map([["ACME", 1]]),
			secFilings: async () => [{ accession: "0001-26-000001", filed: "2026-11-04", document: "form4.xml" }],
			secForm4: async () => FORM4,
		};
		const service = new InsiderService(db, "nVestPadi test@example.com", sources, 0);
		const r = await service.sync(new Date("2026-12-01T12:00:00Z"));
		assert.equal(r.openInsider, calls.length, "one tracked purchase per quarter page");
		assert.equal(r.sec, 1);
		assert.equal(r.stored, 1, "the same purchase from both sources counts once");
		assert.ok(calls.length >= 8, "first run backfills about two years, a quarter at a time");
		const rows = await db.events.series("US", "ACME", "insider_buy");
		assert.equal(rows.length, 1, "OpenInsider's 'CEO' and EDGAR's 'Chief Executive Officer' are one purchase");
		assert.equal(rows[0]?.detail, "DOE JANE A|2026-11-03|CEO/CFO");
		const context = await loadContext(db, "US", "ACME");
		assert.deepEqual(context.insiderBuys, [
			{ filed: "2026-11-04", insider: "DOE JANE A", title: "CEO/CFO", value: 310_000 },
		]);

		// Within six hours: nothing to do.
		assert.equal((await service.sync(new Date("2026-12-01T14:00:00Z"))).skipped, true);
		await db.close();
	});

	it("starts tracking a stock whose CEO or CFO just bought, with its history, and lets it go later", async () => {
		const { db } = await setup();
		const loaded: string[] = [];
		const sources: InsiderSources = {
			openInsider: async () => [
				purchase({ symbol: "NEWCO", title: "Pres, CEO", value: 600_000, filed: "2026-11-25", traded: "2026-11-24" }),
				// Not discovered: a director, a small buy, a penny stock, an old buy.
				purchase({ symbol: "DIRCO", title: "Dir", value: 900_000, filed: "2026-11-25" }),
				purchase({ symbol: "SMALLCO", title: "CFO", value: 100_000, filed: "2026-11-25" }),
				purchase({ symbol: "PENNY", title: "CEO", value: 400_000, price: 1.2, filed: "2026-11-25" }),
				purchase({ symbol: "OLDCO", title: "CEO", value: 400_000, filed: "2026-08-01" }),
			],
			secTickers: async () => new Map(),
			secFilings: async () => [],
			secForm4: async () => "",
		};
		const service = new InsiderService(db, null, sources, 0, async (symbol) => {
			loaded.push(symbol);
		});
		const r = await service.sync(new Date("2026-12-01T12:00:00Z"));
		assert.deepEqual(r.discovered, ["NEWCO"]);
		assert.deepEqual(loaded, ["NEWCO"], "history fetched once, for the new stock only");
		assert.deepEqual(await discoveredSymbols(db, new Date("2026-12-01T12:00:00Z")), ["NEWCO"]);
		assert.equal((await db.events.series("US", "NEWCO", "insider_buy")).length, 1, "its purchases are stored");
		assert.equal((await db.events.series("US", "DIRCO", "insider_buy")).length, 0);
		// Sixty days after the purchase it drops out of the sync.
		assert.deepEqual(await discoveredSymbols(db, new Date("2027-02-01T12:00:00Z")), []);
		await db.close();
	});

	it("doesn't track a discovered stock whose history can't be fetched", async () => {
		const { db } = await setup();
		const sources: InsiderSources = {
			openInsider: async () => [purchase({ symbol: "GHOST", filed: "2026-11-25" })],
			secTickers: async () => new Map(),
			secFilings: async () => [],
			secForm4: async () => "",
		};
		const service = new InsiderService(db, null, sources, 0, async () => {
			throw new Error("Unknown US symbol GHOST");
		});
		const r = await service.sync(new Date("2026-12-01T12:00:00Z"));
		assert.deepEqual(r.discovered, []);
		assert.deepEqual(await discoveredSymbols(db, new Date("2026-12-01T12:00:00Z")), []);
		await db.close();
	});

	it("keeps what it got when one quarter fails, and fetches the stretch again next time", async () => {
		const { db } = await setup();
		let n = 0;
		const sources: InsiderSources = {
			openInsider: async () => {
				if (n++ === 2) throw new Error("socket hang up");
				return [purchase({ filed: `2026-0${(n % 9) + 1}-10` })];
			},
			secTickers: async () => new Map(),
			secFilings: async () => [],
			secForm4: async () => "",
		};
		const service = new InsiderService(db, null, sources, 0);
		const r = await service.sync(new Date("2026-12-01T12:00:00Z"));
		assert.equal(r.sec, null, "no SEC_USER_AGENT: OpenInsider only");
		assert.equal(r.errors.length, 1);
		assert.ok((await db.events.series("US", "ACME", "insider_buy")).length > 0);
		assert.equal(await db.jobs.get("insiders:synced-through"), null, "incomplete backfill is retried");
		await db.close();
	});

	it("retries soon when every source failed, and a run cut short isn't counted as done", async () => {
		const { db } = await setup();
		let up = false;
		const sources: InsiderSources = {
			openInsider: async () => {
				if (!up) throw new Error("connect ETIMEDOUT");
				return [purchase({})];
			},
			secTickers: async () => new Map(),
			secFilings: async () => [],
			secForm4: async () => "",
		};
		const service = new InsiderService(db, null, sources, 0);
		const t0 = Date.parse("2026-12-01T12:00:00Z");
		const failed = await service.sync(new Date(t0));
		assert.equal(failed.openInsider, null);
		assert.ok((await service.sync(new Date(t0 + 10 * 60_000))).skipped, "not hammered straight away");
		up = true;
		const retried = await service.sync(new Date(t0 + 31 * 60_000));
		assert.equal(retried.skipped, false, "retried after 30 minutes, not 6 hours");
		assert.equal(retried.stored, 1);
		assert.ok((await service.sync(new Date(t0 + 2 * 3_600_000))).skipped, "a good run waits the usual gap");
		await db.close();
	});

	it("turns a stored CEO purchase into a backed US idea", async () => {
		const { db, bars } = await setup();
		await db.events.upsert([
			{
				exchange: "US",
				symbol: "ACME",
				kind: "insider_buy",
				date: bars.at(-1)?.date as string,
				detail: "DOE JANE A|2026-11-03|CEO/CFO",
				value: 400_000,
			},
		]);
		const ideas = await signalIdeas(db, "US");
		assert.equal(ideas.length, 1);
		assert.equal(ideas[0]?.call.rule, INSIDER_RULE.id);
		assert.equal(ideas[0]?.evidence, "backed", "a pooled rule with a proven edge doesn't need the stock's own record");
		const [insider, breakout] = await signalSummaries(db, "US");
		assert.equal(insider?.BUY.edge.status, "proven");
		assert.equal(breakout?.BUY.edge.status, "unproven");
		await db.close();
	});
});
