import type { Side } from "../../src/analysis/signals.js";
import { sma } from "../../src/analysis/technicalAnalysis.js";
import { type Strat, sig } from "./research.js";

export /** Funding in the bottom (BUY) or top (SELL) `q` of its trailing `lookback`-day range; `smooth`-day average. */
const fundingRule =
	(side: Side, q: number, opts: { trend?: boolean; smooth?: number } = {}) =>
	(funding: Record<string, number>): Strat =>
	(bars) => {
		const raw = bars.map((b) => funding[b.date] ?? Number.NaN);
		const f = sma(
			raw.map((v) => (Number.isNaN(v) ? 0 : v)),
			opts.smooth ?? 3,
		);
		const s200 = sma(
			bars.map((b) => b.close),
			200,
		);
		const out = [];
		let was = false;
		for (let i = 200; i < bars.length; i++) {
			const win = f.slice(i - 180, i).filter((v, k) => !Number.isNaN(raw[i - 180 + k] as number));
			if (win.length < 150 || Number.isNaN(raw[i] as number)) continue;
			const sorted = [...win].sort((a, b) => a - b);
			const cut = sorted[Math.floor((side === "BUY" ? q : 1 - q) * (sorted.length - 1))] as number;
			const hit = side === "BUY" ? (f[i] as number) < cut : (f[i] as number) > cut;
			const trendOk = !opts.trend || (side === "BUY" ? bars[i]!.close > s200[i]! : bars[i]!.close < s200[i]!);
			if (hit && !was && trendOk) out.push(sig(bars, i, side));
			was = hit;
		}
		return out;
	};
