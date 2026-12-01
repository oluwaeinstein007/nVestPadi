/**
 * The long-run evidence stored with each rule in `src/analysis/rules.ts`, measured with the app's own engine and
 * edge check on the full research history.
 *   npx tsx scripts/backtest/evidence.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { clusteredEdge } from "../../src/analysis/edge.js";
import { BREAKOUT_RULE, FUNDING_RULE, type SignalContext, type SignalRule } from "../../src/analysis/rules.js";
import { type BacktestTrade, type Side, analyzeSignals } from "../../src/analysis/signals.js";
import type { PriceBar } from "../../src/markets/types.js";
import { load } from "./research.js";

const DIR = ".backtest-cache";

function measure(label: string, rule: SignalRule, histories: { bars: PriceBar[]; context: SignalContext }[]) {
	for (const side of ["BUY", "SELL"] as Side[]) {
		const trades: BacktestTrade[] = [];
		const random: BacktestTrade[] = [];
		for (const { bars, context } of histories) {
			const a = analyzeSignals(bars, { rule, context, maxTrades: Number.POSITIVE_INFINITY });
			trades.push(...a.trades.filter((t) => t.side === side));
			random.push(...a.baseline[side]);
		}
		const e = clusteredEdge(trades, random);
		const first = trades.map((t) => t.entryDate).sort()[0];
		console.log(`${label} ${rule.id} ${side}`, e, `from ${first}`);
	}
}

const coin = (f: string) => f.replace(/^CRYPTO-|\.json$/g, "");
measure(
	"NGX",
	BREAKOUT_RULE,
	load("NGX").map((bars) => ({ bars, context: {} })),
);
measure(
	"US",
	BREAKOUT_RULE,
	load("US").map((bars) => ({ bars, context: {} })),
);
measure(
	"CRYPTO",
	BREAKOUT_RULE,
	load("CRYPTO").map((bars) => ({ bars, context: {} })),
);
measure(
	"CRYPTO",
	FUNDING_RULE,
	load("CRYPTO")
		.map((bars) => {
			const file = `${DIR}/funding-${coin(`CRYPTO-${bars[0]?.symbol}.json`)}.json`;
			const funding = existsSync(file)
				? new Map(Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, number>))
				: undefined;
			return { bars, context: { funding } };
		})
		.filter((h) => h.context.funding),
);
