// The one-pass "best trade" idea, in the browser: carry the cheapest close so far, and each new day needs a single
// comparison against it. Mirrors src/analysis/hindsight.ts (a test keeps the two in step).

/** The buy-then-sell with the largest % gain, as indexes into `closes`, or null when prices only fell. */
export function bestTrade(closes) {
	let low = 0;
	let best = null;
	for (let i = 1; i < closes.length; i++) {
		const gain = closes[i] - closes[low];
		if (gain > 0 && (best === null || gain / closes[low] > best.gain / closes[best.buy])) {
			best = { buy: low, sell: i, gain };
		}
		if (closes[i] < closes[low]) low = i;
	}
	return best && { buy: best.buy, sell: best.sell, pct: (best.gain / closes[best.buy]) * 100 };
}

/** The cheapest close so far at every position. */
export function runningLow(closes) {
	let low = Number.POSITIVE_INFINITY;
	return closes.map((c) => {
		low = Math.min(low, c);
		return low;
	});
}

/**
 * Everything the explainer shows after each day: the cheapest close so far, the best trade so far, and how many
 * comparisons the one-pass method has made against checking every pair of days.
 */
export function trace(closes) {
	const frames = [];
	let low = 0;
	let best = null;
	for (let i = 0; i < closes.length; i++) {
		let event = i === 0 ? "start" : "nothing";
		if (i > 0) {
			const gain = closes[i] - closes[low];
			if (gain > 0 && (best === null || gain / closes[low] > best.gain / closes[best.buy])) {
				best = { buy: low, sell: i, gain };
				event = "best";
			}
			if (closes[i] < closes[low]) {
				low = i;
				event = "low";
			}
		}
		frames.push({
			i,
			low,
			best: best && { buy: best.buy, sell: best.sell, pct: (best.gain / closes[best.buy]) * 100 },
			event,
			onePass: i,
			everyPair: (i * (i + 1)) / 2,
		});
	}
	return frames;
}
