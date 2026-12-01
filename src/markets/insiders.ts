/**
 * Open-market insider purchases (SEC Form 4, transaction code "P") from two sources, used by the US insider signal
 * rule (`analysis/rules.ts`):
 *
 * - SEC EDGAR, the official record: each tracked company's recent filings, then each new Form 4. The SEC requires a
 *   User-Agent naming who is asking, with a contact email (`SEC_USER_AGENT`), and allows 10 requests a second.
 * - OpenInsider, a free site that republishes the same filings: one page lists every recent purchase in the market.
 *   It needs no setup, so it's the backup when EDGAR isn't configured or fails, and fills gaps either way.
 *
 * Both are reduced to the same shape so a purchase reported by both is stored once.
 */
import * as cheerio from "cheerio";
import { getJson, getText } from "../lib/http.js";

export interface InsiderPurchase {
	symbol: string;
	/** When the filing became public (ISO date). */
	filed: string;
	/** When the shares were bought (ISO date). */
	traded: string;
	insider: string;
	/** As reported: "CEO", "Pres, CEO", "Chief Financial Officer", "Director"… */
	title: string;
	/** Dollars spent in the filing's open-market purchases. */
	value: number;
	/** Average price paid per share (null when not given). */
	price: number | null;
}

// ---------------------------------------------------------------------------
// SEC EDGAR
// ---------------------------------------------------------------------------

const SEC_TICKERS = "https://www.sec.gov/files/company_tickers.json";
const SEC_SUBMISSIONS = "https://data.sec.gov/submissions";
const SEC_ARCHIVES = "https://www.sec.gov/Archives/edgar/data";

export interface SecFiling {
	accession: string;
	filed: string;
	/** Path of the filing's XML document within the filing folder. */
	document: string;
}

/** Ticker → CIK for every SEC-registered company with a ticker. */
export async function fetchSecTickers(userAgent: string): Promise<Map<string, number>> {
	const data = await getJson<Record<string, { cik_str: number; ticker: string }>>(SEC_TICKERS, {
		headers: { "User-Agent": userAgent },
	});
	return new Map(Object.values(data).map((r) => [r.ticker.toUpperCase(), r.cik_str]));
}

/** A company's Form 4 filings since `since` (ISO date), newest first, from its recent-submissions list. */
export async function fetchForm4Filings(cik: number, since: string, userAgent: string): Promise<SecFiling[]> {
	const data = await getJson<{
		filings?: {
			recent?: { accessionNumber: string[]; filingDate: string[]; form: string[]; primaryDocument: string[] };
		};
	}>(`${SEC_SUBMISSIONS}/CIK${String(cik).padStart(10, "0")}.json`, { headers: { "User-Agent": userAgent } });
	const r = data.filings?.recent;
	if (!r) return [];
	const out: SecFiling[] = [];
	for (let i = 0; i < r.form.length; i++) {
		if (r.form[i] !== "4" || (r.filingDate[i] ?? "") < since) continue;
		// The listed document is the human-readable rendering ("xslF345X05/form4.xml"); the raw XML drops the prefix.
		const document = (r.primaryDocument[i] ?? "").replace(/^xslF345X\d+\//, "");
		out.push({ accession: r.accessionNumber[i] as string, filed: r.filingDate[i] as string, document });
	}
	return out;
}

export async function fetchForm4(cik: number, filing: SecFiling, userAgent: string): Promise<string> {
	return getText(`${SEC_ARCHIVES}/${cik}/${filing.accession.replace(/-/g, "")}/${filing.document}`, {
		headers: { "User-Agent": userAgent },
	});
}

/** The open-market purchases in a Form 4 (null when it has none). Exported for tests. */
export function parseForm4(xml: string, filed: string): InsiderPurchase | null {
	const $ = cheerio.load(xml, { xml: true });
	const text = (el: ReturnType<typeof $>, sel: string) => el.find(sel).first().text().trim();
	const symbol = $("issuer issuerTradingSymbol").first().text().trim().toUpperCase();
	const owners = $("reportingOwner");
	const insider = owners
		.map((_, o) => $(o).find("rptOwnerName").first().text().trim())
		.get()
		.filter(Boolean)
		.join(" & ");
	const rel = owners.first().find("reportingOwnerRelationship");
	const flag = (sel: string) => ["1", "true"].includes(text(rel, sel).toLowerCase());
	const title =
		text(rel, "officerTitle") ||
		[flag("isDirector") ? "Director" : "", flag("isTenPercentOwner") ? "10%" : ""].filter(Boolean).join(", ");
	let value = 0;
	let shareCount = 0;
	let traded = "";
	$("nonDerivativeTable nonDerivativeTransaction").each((_, t) => {
		const tx = $(t);
		if (text(tx, "transactionCoding transactionCode") !== "P") return;
		if (text(tx, "transactionAcquiredDisposedCode value") === "D") return;
		const shares = Number(text(tx, "transactionShares value"));
		const price = Number(text(tx, "transactionPricePerShare value"));
		if (!(shares > 0 && price > 0)) return;
		value += shares * price;
		shareCount += shares;
		const date = text(tx, "transactionDate value").slice(0, 10);
		if (date > traded) traded = date;
	});
	if (!symbol || value <= 0) return null;
	return {
		symbol,
		filed,
		traded: traded || filed,
		insider,
		title,
		value: Math.round(value),
		price: Math.round((value / shareCount) * 100) / 100,
	};
}

// ---------------------------------------------------------------------------
// OpenInsider
// ---------------------------------------------------------------------------

const OPENINSIDER = "http://openinsider.com/screener";

/** mm/dd/yyyy, URL-encoded, as OpenInsider's date-range filter wants it. */
const usDate = (iso: string) => `${iso.slice(5, 7)}%2F${iso.slice(8, 10)}%2F${iso.slice(0, 4)}`;

/**
 * Open-market purchases of at least `minValue` dollars filed between `from` and `to` (ISO dates, inclusive), across
 * the whole market. OpenInsider returns at most 5,000 rows a page, so callers keep ranges to a quarter or less.
 */
export async function fetchOpenInsiderPurchases(
	from: string,
	to: string,
	minValue = 100_000,
): Promise<InsiderPurchase[]> {
	const url = `${OPENINSIDER}?s=&o=&pl=&ph=&ll=&lh=&fd=-1&fdr=${usDate(from)}+-+${usDate(to)}&td=0&tdr=&fdlyl=&fdlyh=&daysago=&xp=1&vl=${Math.round(minValue / 1000)}&vh=&ocl=&och=&sic1=-1&sicl=100&sich=9999&grp=0&nfl=&nfh=&nil=&nih=&nol=&noh=&v2l=&v2h=&oc2l=&oc2h=&sortcol=0&cnt=5000&page=1`;
	return parseOpenInsider(await getText(url, { headers: { "User-Agent": "Mozilla/5.0" }, timeoutMs: 90_000 }));
}

/** Rows of an OpenInsider screener page. Cells are found by header, since screens differ in their columns. */
export function parseOpenInsider(html: string): InsiderPurchase[] {
	const $ = cheerio.load(html);
	const head = $("table.tinytable thead th")
		.map((_, c) => $(c).text().replace(/\s+/g, " ").trim())
		.get();
	const col = (name: string) => head.indexOf(name);
	const [FILED, TRADED, TICKER, INSIDER, TITLE, TYPE, VALUE, PRICE] = [
		"Filing Date",
		"Trade Date",
		"Ticker",
		"Insider Name",
		"Title",
		"Trade Type",
		"Value",
		"Price",
	].map(col);
	if ([FILED, TICKER, TYPE, VALUE].some((i) => i === undefined || i < 0)) return [];
	const out: InsiderPurchase[] = [];
	$("table.tinytable tbody tr").each((_, tr) => {
		const td = $(tr)
			.find("td")
			.map((_, c) => $(c).text().trim())
			.get();
		const at = (i: number | undefined) => (i === undefined || i < 0 ? "" : (td[i] ?? ""));
		if (!at(TYPE).startsWith("P")) return;
		const value = Number(at(VALUE).replace(/[$,+]/g, ""));
		const price = Number(at(PRICE).replace(/[$,+]/g, ""));
		const symbol = at(TICKER).toUpperCase();
		if (!symbol || !(value > 0)) return;
		out.push({
			symbol,
			filed: at(FILED).slice(0, 10),
			traded: at(TRADED).slice(0, 10),
			insider: at(INSIDER),
			title: at(TITLE),
			value,
			price: price > 0 ? price : null,
		});
	});
	return out;
}
