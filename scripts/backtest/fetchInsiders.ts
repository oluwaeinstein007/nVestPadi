import { execFile } from "node:child_process";
/**
 * Every open-market insider purchase of $100k+ (price ≥ $5) since 2016 from OpenInsider (a mirror of SEC Form 4
 * filings), then 10 years of daily prices for each company bought into. Cached in `.backtest-cache/`.
 *   npx tsx scripts/backtest/fetchInsiders.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import * as cheerio from "cheerio";
import { fetchUsHistory } from "../../src/markets/yahoo.js";

const run = promisify(execFile);
const DIR = ".backtest-cache";
const OUT = `${DIR}/insiders.json`;
mkdirSync(`${DIR}/insider-prices`, { recursive: true });
mkdirSync(`${DIR}/insider-q`, { recursive: true });

export interface Purchase {
	filed: string;
	traded: string;
	ticker: string;
	insider: string;
	title: string;
	price: number;
	value: number;
	/** Change in the insider's holding, % (null when new or not given). */
	ownChangePct: number | null;
}

const num = (s: string) => Number(s.replace(/[$,+%]/g, ""));
const mmddyyyy = (d: Date) =>
	`${String(d.getUTCMonth() + 1).padStart(2, "0")}%2F${String(d.getUTCDate()).padStart(2, "0")}%2F${d.getUTCFullYear()}`;

async function quarter(from: Date, to: Date): Promise<Purchase[]> {
	const url = `http://openinsider.com/screener?s=&o=&pl=5&ph=&ll=&lh=&fd=-1&fdr=${mmddyyyy(from)}+-+${mmddyyyy(to)}&td=0&tdr=&fdlyl=&fdlyh=&daysago=&xp=1&vl=100&vh=&ocl=&och=&sic1=-1&sicl=100&sich=9999&grp=0&nfl=&nfh=&nil=&nih=&nol=&noh=&v2l=&v2h=&oc2l=&oc2h=&sortcol=0&cnt=5000&page=1`;
	// Node's fetch gets its connection dropped on these large pages; curl reads them fine.
	const { stdout } = await run("curl", ["-sS", "-m", "120", "-A", "Mozilla/5.0", url], { maxBuffer: 64 * 1024 * 1024 });
	const $ = cheerio.load(stdout);
	// Map cells by header: the market-wide screen has a "Company Name" column a single-ticker screen doesn't.
	const head = $("table.tinytable thead th")
		.map((_, c) => $(c).text().replace(/\s+/g, " ").trim())
		.get();
	const col = (name: string) => head.indexOf(name);
	const [FILED, TRADED, TICKER, INSIDER, TITLE, TYPE, PRICE, OWN, VALUE] = [
		"Filing Date",
		"Trade Date",
		"Ticker",
		"Insider Name",
		"Title",
		"Trade Type",
		"Price",
		"ΔOwn",
		"Value",
	].map(col);
	if ([FILED, TICKER, TYPE, VALUE].some((i) => i === undefined || i < 0))
		throw new Error(`unexpected columns: ${head}`);
	const out: Purchase[] = [];
	$("table.tinytable tbody tr").each((_, tr) => {
		const td = $(tr)
			.find("td")
			.map((_, c) => $(c).text().trim())
			.get();
		const at = (i: number | undefined) => (i === undefined || i < 0 ? "" : (td[i] ?? ""));
		if (!at(TYPE).startsWith("P")) return;
		const own = at(OWN);
		out.push({
			filed: at(FILED).slice(0, 10),
			traded: at(TRADED),
			ticker: at(TICKER).toUpperCase(),
			insider: at(INSIDER),
			title: at(TITLE),
			price: num(at(PRICE)),
			value: num(at(VALUE)),
			ownChangePct: /^[+-]?\d/.test(own) ? num(own) : null,
		});
	});
	if (out.length >= 4990) console.warn("quarter hit the 5000-row cap", from.toISOString());
	return out;
}

if (!existsSync(OUT)) {
	const all: Purchase[] = [];
	for (let y = 2016; y <= 2026; y++)
		for (const m of [0, 3, 6, 9]) {
			const from = new Date(Date.UTC(y, m, 1));
			if (from > new Date()) break;
			const to = new Date(Date.UTC(y, m + 3, 0));
			const qf = `${DIR}/insider-q/${from.toISOString().slice(0, 7)}.json`;
			let rows: Purchase[] | null = existsSync(qf) ? JSON.parse(readFileSync(qf, "utf8")) : null;
			for (let attempt = 0; !rows && attempt < 8; attempt++) {
				try {
					rows = await quarter(from, to);
					writeFileSync(qf, JSON.stringify(rows));
				} catch (err) {
					console.warn("retrying", from.toISOString().slice(0, 7), String(err));
					await new Promise((r) => setTimeout(r, 15000 * (attempt + 1)));
				}
			}
			if (!rows) throw new Error(`gave up on ${from.toISOString().slice(0, 7)}`);
			all.push(...rows);
			console.log(from.toISOString().slice(0, 7), rows.length);
			await new Promise((r) => setTimeout(r, 1500));
		}
	writeFileSync(OUT, JSON.stringify(all));
}

const purchases = JSON.parse(readFileSync(OUT, "utf8")) as Purchase[];
const tickers = [...new Set(purchases.map((p) => p.ticker))].filter((t) => /^[A-Z.]{1,6}$/.test(t));
console.log(`${purchases.length} purchases, ${tickers.length} tickers`);
let done = 0;
for (const t of tickers) {
	const file = `${DIR}/insider-prices/${t}.json`;
	if (existsSync(file)) continue;
	try {
		writeFileSync(file, JSON.stringify((await fetchUsHistory(t.replace(".", "-"), "10y")).bars));
	} catch {
		writeFileSync(file, "[]");
	}
	if (++done % 100 === 0) console.log(`prices ${done}/${tickers.length}`);
	await new Promise((r) => setTimeout(r, 250));
}
