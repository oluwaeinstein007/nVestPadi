/**
 * Which stocks a news story is about, decided from its headline and snippet.
 *
 * A story matches a security when it names the company (case-insensitive, whole words) or writes its ticker in
 * capitals. Short or everyday-word names and tickers ("Total", "CAP", "Access") would match unrelated stories, so
 * those only count in a clearly financial form: an exchange prefix ("NGX: ZENITHBANK", "NASDAQ: AAPL") or a cashtag
 * ("$BTC"). A story that names a company only in its snippet is linked as `snippet`, a weaker link than the headline.
 *
 * It is a matcher, not a reader: it won't link "the lender" to a bank. Better to miss a story than attach an
 * unrelated one to a stock.
 */
import type { Exchange, Security } from "../markets/types.js";

export interface NewsMatch {
	exchange: Exchange;
	symbol: string;
	/** The headline names it, or only the snippet does. */
	where: "headline" | "snippet";
}

/** Common-word tickers that need an exchange prefix or cashtag to count. */
const AMBIGUOUS_TICKERS = new Set([
	"CAP",
	"TOTAL",
	"TIP",
	"IMG",
	"ALEX",
	"JULI",
	"MEYER",
	"ACADEMY",
	"CHAMPION",
	"COST",
	"ONE",
	"NEAR",
	"FLOW",
	"LINK",
	"CORE",
	"SUI",
	"OP",
	"ARB",
	"ENS",
	"GAS",
	"POL",
	"SAFE",
	"JUST",
	"BEAM",
	"EDGE",
	"GAL",
]);

/** Words that don't identify a company on their own. */
const GENERIC = new Set([
	"access",
	"first",
	"united",
	"national",
	"total",
	"royal",
	"premier",
	"standard",
	"central",
	"global",
	"general",
	"international",
	"industrial",
	"african",
	"africa",
	"nigerian",
	"nigeria",
	"bank",
	"insurance",
	"assurance",
	"capital",
	"trust",
	"power",
	"energy",
	"oil",
	"gas",
	"foods",
	"sugar",
	"cement",
	"flour",
	"mills",
	"paints",
	"press",
	"academy",
	"champion",
	"meyer",
	"cosmos",
	"stellar",
	"polygon",
	"near",
	"story",
	"core",
	"flow",
	"link",
	"chain",
	"token",
	"coin",
	"network",
	"protocol",
	"finance",
	"digital",
	"institutional",
	"liquidity",
	"fund",
]);

/** Names the news uses for companies whose listed name differs. */
const KNOWN_ALIASES: Record<string, string[]> = {
	"NGX:GTCO": ["GTBank", "Guaranty Trust"],
	"NGX:ZENITHBANK": ["Zenith Bank"],
	"NGX:ACCESSCORP": ["Access Holdings", "Access Bank"],
	"NGX:FIRSTHOLDCO": ["FirstHoldCo", "FBN Holdings", "First HoldCo", "FirstBank"],
	"NGX:UBA": ["United Bank for Africa"],
	"NGX:STANBIC": ["Stanbic IBTC"],
	"NGX:MTNN": ["MTN Nigeria"],
	"NGX:AIRTELAFRI": ["Airtel Africa"],
	"NGX:DANGCEM": ["Dangote Cement"],
	"NGX:DANGSUGAR": ["Dangote Sugar"],
	"NGX:BUACEMENT": ["BUA Cement"],
	"NGX:BUAFOODS": ["BUA Foods"],
	"NGX:NB": ["Nigerian Breweries"],
	"NGX:INTBREW": ["International Breweries"],
	"NGX:SEPLAT": ["Seplat"],
	"NGX:TOTAL": ["TotalEnergies Nigeria", "Total Nigeria"],
	"NGX:NGXGROUP": ["NGX Group", "Nigerian Exchange Group"],
	"NGX:UACN": ["UAC of Nigeria"],
	"NGX:TRANSCORP": ["Transcorp"],
	"NGX:WAPCO": ["Lafarge Africa"],
	"NGX:WAPIC": ["Coronation Insurance"],
	"NGX:ETI": ["Ecobank Transnational", "Ecobank"],
	"NGX:JBERGER": ["Julius Berger"],
	"NGX:NESTLE": ["Nestle Nigeria", "Nestlé Nigeria"],
	"NGX:GUINNESS": ["Guinness Nigeria"],
	"NGX:OANDO": ["Oando"],
	"NGX:ARADEL": ["Aradel Holdings", "Aradel"],
	"US:GOOGL": ["Alphabet", "Google"],
	"US:GOOG": ["Alphabet", "Google"],
	"US:META": ["Meta Platforms", "Facebook"],
	"US:BRK-B": ["Berkshire Hathaway"],
	"US:AMZN": ["Amazon"],
	"US:TSLA": ["Tesla"],
	"CRYPTO:BTC": ["Bitcoin"],
	"CRYPTO:ETH": ["Ethereum", "Ether"],
};

const LEGAL_SUFFIX = /\b(plc|inc|incorporated|corp|corporation|company|co|limited|ltd|llc|sa|nv|ag|the)\b\.?/gi;
const TRAILING_GENERIC = /\s+(holdings?|holdco|group|nigeria|international|company|co)$/i;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** "Guaranty Trust Holding" → ["Guaranty Trust Holding", "Guaranty Trust"]; drops `[MRF]`-style tags. */
export function nameAliases(name: string): string[] {
	const base = name
		.replace(/\[[^\]]*\]/g, " ")
		.replace(LEGAL_SUFFIX, " ")
		.replace(/[,]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!base || /^[A-Z0-9]+$/.test(base)) return []; // a bare ticker used as a name
	const out = new Set<string>();
	const usable = (s: string) => {
		const words = s
			.toLowerCase()
			.split(/[\s&-]+/)
			.filter(Boolean);
		if (s.length < 5 || words.every((w) => GENERIC.has(w))) return false;
		// A one-word name must be distinctive on its own.
		return words.length > 1 || !GENERIC.has(words[0] as string);
	};
	if (usable(base)) out.add(base);
	const trimmed = base.replace(TRAILING_GENERIC, "").trim();
	if (trimmed !== base && usable(trimmed)) out.add(trimmed);
	return [...out];
}

interface Compiled {
	exchange: Exchange;
	symbol: string;
	names: RegExp | null;
	ticker: RegExp | null;
	prefixed: RegExp;
}

function compile(s: Pick<Security, "exchange" | "symbol" | "name">): Compiled {
	const names = [...nameAliases(s.name), ...(KNOWN_ALIASES[`${s.exchange}:${s.symbol}`] ?? [])];
	const symbol = escapeRegex(s.symbol);
	const plainTicker = s.symbol.length >= 3 && !AMBIGUOUS_TICKERS.has(s.symbol) && /^[A-Z0-9-]+$/.test(s.symbol);
	return {
		exchange: s.exchange,
		symbol: s.symbol,
		names: names.length
			? new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...new Set(names)].map(escapeRegex).join("|")})(?![\\p{L}\\p{N}])`, "iu")
			: null,
		ticker: plainTicker ? new RegExp(`(?<![\\p{L}\\p{N}$])${symbol}(?![\\p{L}\\p{N}])`, "u") : null,
		prefixed: new RegExp(`(?:\\b(?:NGX|NGSE|NSE|NASDAQ|NYSE)\\s*:\\s*|\\$)${symbol}(?![\\p{L}\\p{N}])`, "u"),
	};
}

export class NewsMatcher {
	private readonly compiled: Compiled[];

	constructor(securities: Pick<Security, "exchange" | "symbol" | "name">[]) {
		this.compiled = securities.map(compile);
	}

	/** Securities in `market` that `title` or `snippet` is about. */
	match(market: Exchange, title: string, snippet = ""): NewsMatch[] {
		const found: (NewsMatch & { text: string })[] = [];
		for (const c of this.compiled) {
			if (c.exchange !== market) continue;
			const find = (text: string) =>
				c.names?.exec(text)?.[0] ?? c.ticker?.exec(text)?.[0] ?? c.prefixed.exec(text)?.[0] ?? null;
			const inTitle = find(title);
			const inSnippet = inTitle ? null : snippet ? find(snippet) : null;
			const text = inTitle ?? inSnippet;
			if (text) found.push({ exchange: c.exchange, symbol: c.symbol, where: inTitle ? "headline" : "snippet", text });
		}
		// "Transcorp Power" names one company, not also "Transcorp": drop a match that sits inside a longer one.
		return found
			.filter(
				(h) =>
					!found.some(
						(o) => o !== h && o.text.length > h.text.length && o.text.toLowerCase().includes(h.text.toLowerCase()),
					),
			)
			.map(({ text: _text, ...m }) => m);
	}
}

/**
 * The securities a story is *about*: those its headline names; failing that, a snippet that names one or two. A
 * market recap that lists a dozen tickers in its body is about the market, not about each of them.
 */
export function subjectsOf(matches: NewsMatch[]): NewsMatch[] {
	const headline = matches.filter((m) => m.where === "headline");
	if (headline.length > 0) return headline;
	return matches.length <= 2 ? matches : [];
}

const FINANCIAL =
	/\b(naira|cbn|inflation|stocks?|shares?|equit(?:y|ies)|ngx|nse|sec|bank|banks|banking|dividend|profit|earnings|revenue|interest rate|mpc|forex|exchange rate|crude|oil price|opec|treasury|bonds?|t-bills?|tariff|budget|economy|economic|fiscal|investors?|investment|market|markets|ipo|merger|acquisition|fintech|insurance|pension|gdp|debt|loan|credit|tax)\b/i;

/** Whether a headline or snippet is about money and markets, for feeds that also carry general news. */
export const looksFinancial = (text: string): boolean => FINANCIAL.test(text);
