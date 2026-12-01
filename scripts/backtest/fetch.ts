/**
 * Download ~10 years of daily history for the backtest universe into `.backtest-cache/` (gitignored).
 *   pnpm tsx scripts/backtest/fetch.ts
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fetchNgxHistory } from "../../src/markets/ngx.js";
import { fetchCryptoHistory, fetchUsHistory } from "../../src/markets/yahoo.js";
import { UNIVERSE } from "./universe.js";

const DIR = ".backtest-cache";
mkdirSync(DIR, { recursive: true });

for (const [market, symbols] of Object.entries(UNIVERSE)) {
	for (const s of symbols) {
		const file = `${DIR}/${market}-${s}.json`;
		if (existsSync(file)) continue;
		try {
			const snap =
				market === "NGX"
					? await fetchNgxHistory(s, 5000)
					: market === "US"
						? await fetchUsHistory(s, "10y")
						: await fetchCryptoHistory(s, "10y");
			writeFileSync(file, JSON.stringify(snap.bars));
			console.log(market, s, snap.bars.length, snap.bars[0]?.date);
		} catch (err) {
			console.log(market, s, "FAILED", String(err));
		}
		await new Promise((r) => setTimeout(r, 400));
	}
}
