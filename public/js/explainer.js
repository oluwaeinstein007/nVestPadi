// Step-through of how the best trade is found in one pass, drawn on the stock's own recent prices.
// Blue: the cheapest close so far. Orange: the best trade so far. The counters show why one pass is enough.
import { $, esc, fmtPrice } from "./core.js";
import { trace } from "./hindsight.js";

const W = 600;
const H = 200;
const PAD = { l: 8, r: 8, t: 14, b: 14 };
const DAYS = 60;

/** Mounts the explainer into `box` using the last `DAYS` closes of `bars` (oldest first). Returns a stop() function. */
export function mountExplainer(box, bars, cur = "") {
	const data = bars.slice(-DAYS);
	if (data.length < 10) {
		box.innerHTML = '<p class="muted small">Not enough history to walk through yet.</p>';
		return () => {};
	}
	const closes = data.map((b) => b.close);
	const frames = trace(closes);
	const min = Math.min(...closes);
	const span = Math.max(...closes) - min || 1;
	const x = (i) => PAD.l + (i / (closes.length - 1)) * (W - PAD.l - PAD.r);
	const y = (v) => PAD.t + (1 - (v - min) / span) * (H - PAD.t - PAD.b);
	const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

	box.innerHTML = `<div class="explainer">
		<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Walk-through of finding the best trade in one pass"><g id="ex-svg"></g></svg>
		<div class="ex-counts" aria-live="off">
			<div><b id="ex-one">0</b><span>checks, one pass</span></div>
			<div><b id="ex-all">0</b><span>checks, every pair of days</span></div>
		</div>
		<p class="ex-caption small" id="ex-caption" aria-live="polite"></p>
		<div class="ex-controls">
			<button class="btn" type="button" id="ex-play">${reduced ? "Step" : "Pause"}</button>
			<button class="btn" type="button" id="ex-step">Next day</button>
			<button class="btn" type="button" id="ex-restart">Restart</button>
			<span class="muted small" id="ex-day"></span>
		</div>
	</div>`;

	let at = 0;
	let timer = null;
	const label = (i) => data[i].date;
	const money = (v) => `${cur}${fmtPrice(v)}`;

	function caption(f) {
		const price = money(closes[f.i]);
		if (f.event === "start")
			return `Day 1 (${esc(label(0))}): ${price}. It is the cheapest price seen so far, so remember it.`;
		if (f.event === "low")
			return `${esc(label(f.i))}: ${price} is a new cheapest price, so remember it. Selling today would only lose money, so there is nothing to compare.`;
		const cheapest = money(closes[f.low]);
		const gain = ((closes[f.i] - closes[f.low]) / closes[f.low]) * 100;
		if (f.event === "best")
			return `${esc(label(f.i))}: selling at ${price} against the cheapest ${cheapest} gains ${gain.toFixed(1)}%, the best so far. One comparison was enough: the cheapest earlier day is the only buy day worth checking.`;
		return gain > 0
			? `${esc(label(f.i))}: selling at ${price} would gain ${gain.toFixed(1)}% on the cheapest ${cheapest}, which does not beat the best so far.`
			: `${esc(label(f.i))}: ${price} is no better than the cheapest ${cheapest}, so no gain here.`;
	}

	function draw() {
		const f = frames[at];
		const upto = closes.slice(0, at + 1);
		const line = upto.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
		const lows = upto.map((_, i) => Math.min(...closes.slice(0, i + 1)));
		const lowPath = lows
			.map((v, i) =>
				i === 0
					? `M${x(0).toFixed(1)},${y(v).toFixed(1)}`
					: `L${x(i).toFixed(1)},${y(lows[i - 1]).toFixed(1)}L${x(i).toFixed(1)},${y(v).toFixed(1)}`,
			)
			.join("");
		let best = "";
		if (f.best) {
			const [bx, by, sx, sy] = [x(f.best.buy), y(closes[f.best.buy]), x(f.best.sell), y(closes[f.best.sell])];
			best = `<line class="ex-best" x1="${bx}" y1="${by}" x2="${sx}" y2="${sy}"/>
				<circle class="ex-dot best" cx="${sx}" cy="${sy}" r="4"/>
				<text x="${sx + (sx > W - 60 ? -8 : 8)}" y="${sy - 8 < PAD.t ? sy + 18 : sy - 8}" text-anchor="${sx > W - 60 ? "end" : "start"}" font-size="12" font-weight="700" fill="var(--chart-2)">+${f.best.pct.toFixed(0)}%</text>`;
		}
		$("#ex-svg", box).innerHTML = `<path class="ex-line" d="${line}"/><path class="ex-low" d="${lowPath}"/>${best}
			<circle class="ex-dot low" cx="${x(f.low)}" cy="${y(closes[f.low])}" r="4"/>
			<circle class="ex-dot now" cx="${x(at)}" cy="${y(closes[at])}" r="4"/>`;
		$("#ex-one", box).textContent = f.onePass.toLocaleString();
		$("#ex-all", box).textContent = f.everyPair.toLocaleString();
		$("#ex-caption", box).innerHTML = caption(f);
		$("#ex-day", box).textContent = `Day ${at + 1} of ${frames.length}`;
	}

	function stop() {
		clearInterval(timer);
		timer = null;
		const play = $("#ex-play", box);
		if (play) play.textContent = at >= frames.length - 1 ? "Replay" : "Play";
	}
	function step() {
		if (at < frames.length - 1) at++;
		draw();
		if (at >= frames.length - 1) stop();
	}
	function play() {
		if (at >= frames.length - 1) at = 0;
		draw();
		clearInterval(timer);
		timer = setInterval(step, 350);
		$("#ex-play", box).textContent = "Pause";
	}

	$("#ex-play", box).addEventListener("click", () => (timer ? stop() : play()));
	$("#ex-step", box).addEventListener("click", () => {
		stop();
		step();
	});
	$("#ex-restart", box).addEventListener("click", () => {
		stop();
		at = 0;
		draw();
		if (!reduced) play();
	});

	if (reduced) {
		at = frames.length - 1;
		draw();
		stop();
		$("#ex-play", box).textContent = "Replay";
	} else {
		draw();
		play();
	}
	return stop;
}
