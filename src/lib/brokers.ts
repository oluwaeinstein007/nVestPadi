/**
 * "Trade on …" links to brokers, set by the operator (`BROKER_LINKS`). nVestPadi isn't a broker and has no partner
 * deals built in, so there are none by default: whoever runs the server lists the brokers their users can use (with
 * their own referral links if they have agreements), and the stock panel shows a button per broker for that market.
 *
 * Format: entries separated by ";", each `Name|MARKETS|URL`, where MARKETS is a comma list of NGX, US, CRYPTO and the
 * https URL contains `{symbol}`, e.g.
 *   BROKER_LINKS="Bamboo|US,NGX|https://example.com/stocks/{symbol};Trove|US|https://example.com/s/{symbol}"
 */
import { EXCHANGES, type Exchange } from "../markets/types.js";

export interface BrokerLink {
	name: string;
	exchanges: Exchange[];
	/** URL template with `{symbol}`. */
	url: string;
}

export function parseBrokerLinks(value: string | undefined): BrokerLink[] {
	if (!value?.trim()) return [];
	return value
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean)
		.map((part) => {
			const [name, markets, url, ...rest] = part.split("|").map((s) => s.trim());
			const fail = (why: string) =>
				new Error(`BROKER_LINKS: "${part}" ${why} (expected Name|NGX,US|https://…{symbol})`);
			if (!name || !markets || !url || rest.length) throw fail("has the wrong shape");
			if (name.length > 40) throw fail("has a name over 40 characters");
			const exchanges = markets.split(",").map((m) => m.trim().toUpperCase());
			const bad = exchanges.filter((m) => !EXCHANGES.includes(m as Exchange));
			if (bad.length) throw fail(`names unknown markets (${bad.join(", ")})`);
			let parsed: URL;
			try {
				parsed = new URL(url.replace("{symbol}", "X"));
			} catch {
				throw fail("has an invalid URL");
			}
			if (parsed.protocol !== "https:") throw fail("must use an https URL");
			if (!url.includes("{symbol}")) throw fail("needs {symbol} in the URL");
			return { name, exchanges: exchanges as Exchange[], url };
		});
}

/** The links for one security, with its ticker filled in. */
export function brokerLinksFor(
	links: BrokerLink[],
	exchange: Exchange,
	symbol: string,
): { name: string; url: string }[] {
	return links
		.filter((l) => l.exchanges.includes(exchange))
		.map((l) => ({ name: l.name, url: l.url.replaceAll("{symbol}", encodeURIComponent(symbol)) }));
}
