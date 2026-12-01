// Public live track record: how every logged signal has played out, per market.
import { $, $$, api, esc, setupTheme } from "./core.js";

setupTheme($("#theme"));

const VERDICT = {
	better: "better than a random entry",
	worse: "worse than a random entry",
	unclear: "not yet distinguishable from a random entry",
};
const EXIT = { target: "hit target", stop: "stopped out", time: "time limit", signal: "opposite signal" };
const signed = (v) => (v == null ? "—" : `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}%`);
const tone = (v) => (v == null ? "" : v > 0 ? "up" : v < 0 ? "down" : "");
const price = (v) => (v == null ? "—" : Number(v).toLocaleString(undefined, { maximumFractionDigits: v < 1 ? 6 : 2 }));

let data = null;
let exchange = new URLSearchParams(location.search).get("market")?.toUpperCase() || "NGX";

function sideCard(t, side) {
	const word = side === "BUY" ? "made money" : "were followed by a fall";
	if (!t?.signals)
		return `<article class="record-card"><h3>${side} signals</h3><p class="muted">None logged yet.</p></article>`;
	const body = t.trades
		? `<p class="big ${tone(t.winRate - (t.baseRate ?? 50))}">${t.winRate}%</p>
			<p>${t.wins} of ${t.trades} finished signals ${word} after costs, averaging ${signed(t.avgNetReturnPct)}
			(${t.grossWinRate}% and ${signed(t.avgReturnPct)} before costs).</p>
			<p class="muted small">A random ${side === "BUY" ? "entry" : "exit"} on the same days: ${t.baseRate ?? "—"}% · ${VERDICT[t.verdict]}${t.trades < 30 ? " (too few results to judge yet)" : ""}.</p>`
		: `<p class="big muted">—</p><p>None finished yet.</p>`;
	return `<article class="record-card"><h3>${side} signals</h3>${body}
		${t.captureTrades ? `<p class="muted small cap-note">${t.capturePct < 0 ? "Lost money instead of taking the best available move" : `Took ${t.capturePct}% of the best available move`}, pooled over ${t.captureTrades} finished signal${t.captureTrades === 1 ? "" : "s"}: what they made after costs, against the best single buy-then-sell over the same days (known only in hindsight).</p>` : ""}
		<p class="muted small">${t.signals} logged · ${t.open} open · ${t.signals - t.open - t.trades} waiting for entry</p></article>`;
}

const STATUS = {
	helps: ["helps", "up"],
	hurts: ["hurts", "down"],
	"no-clear-effect": ["no clear effect", ""],
	collecting: ["collecting evidence", "muted"],
};

function groupCell(g) {
	return g.trades ? `${g.winRate}% <span class="muted">of ${g.trades}</span>` : '<span class="muted">—</span>';
}

function factorTable(title, note, source, minPerGroup) {
	const rows = source.factors
		.map((e) => {
			const [label, cls] = STATUS[e.status];
			const lift = e.liftPts == null ? "—" : `${e.liftPts > 0 ? "+" : ""}${e.liftPts} pts`;
			return `<tr><td>${esc(e.label)}</td><td>${groupCell(e.withFactor)}</td><td>${groupCell(e.without)}</td><td>${lift}</td><td class="${cls}">${label}</td></tr>`;
		})
		.join("");
	return `<h3>${esc(title)}</h3><p class="muted small">${esc(note)} ${source.trades} finished signals.</p>
		<div class="record-table-wrap"><table class="record-table"><thead><tr><th>Feature</th><th>Succeeded with it</th><th>Without it</th><th>Gap</th><th>Verdict (needs ${minPerGroup}+ each side)</th></tr></thead><tbody>${rows || '<tr><td class="muted">Nothing to compare yet.</td></tr>'}</tbody></table></div>`;
}

async function renderFactors() {
	const box = $("#factors");
	box.innerHTML = '<p class="muted small">Loading…</p>';
	try {
		const f = await api(`/api/public/factors?exchange=${exchange}`);
		box.innerHTML = `${factorTable(
			"Live results",
			"Signals logged with their readings and scored afterwards. Only these can adjust a displayed chance, and only when a feature clears the bar.",
			f.live,
			f.minPerGroup,
		)}${factorTable(
			"Replayed on past prices",
			"The same rules run over stored price history. This is hindsight, so it only shows what is worth watching and never changes a number. News can't be replayed: there is no archive of past headlines.",
			f.replay,
			f.minPerGroup,
		)}
		<details class="how"><summary>What each feature means</summary><ul class="record-how">${f.definitions.map((d) => `<li><b>${esc(d.label)}.</b> ${esc(d.reading)} Expected: ${esc(d.hypothesis)}</li>`).join("")}</ul>
		<p class="muted small">"Helps" or "hurts" needs a gap of about 2.6 standard errors (roughly a 1% chance of luck, stricter than the usual 5% because several features are tested). A proven feature moves a chance by half the measured gap, at most 6 points.</p></details>`;
	} catch {
		box.innerHTML = '<p class="muted small">The evidence couldn\'t be loaded. Try again shortly.</p>';
	}
}

function render() {
	for (const b of $$(".record-tabs button")) b.setAttribute("aria-selected", String(b.dataset.exchange === exchange));
	const rules = data.rules?.[exchange] ?? [];
	const records = data.exchanges.filter((e) => e.exchange === exchange);
	$("#since").textContent = data.since
		? `Tracking since ${data.since.slice(0, 10)} · ${rules.length > 1 ? "rules" : "rule"}: ${rules.map((r) => r.name).join(", ")}`
		: "Tracking starts with the next market sync.";
	$("#stats").innerHTML = records.length
		? records
				.map(
					(r) =>
						`${records.length > 1 ? `<h3 class="rule-name">${esc(r.rule.name)}</h3>` : ""}${sideCard(r.BUY, "BUY")}${sideCard(r.SELL, "SELL")}`,
				)
				.join("")
		: sideCard(undefined, "BUY") + sideCard(undefined, "SELL");

	const c = data.calibration;
	const rows = c.buckets
		.map(
			(b) =>
				`<tr><td>${esc(b.label)}</td><td>${b.trades}</td><td>${b.predicted == null ? "—" : `${b.predicted}%`}</td><td>${b.actual == null ? "—" : `${b.actual}%`}</td></tr>`,
		)
		.join("");
	$("#calibration").innerHTML =
		`<thead><tr><th>Stated chance</th><th>Finished</th><th>Average stated</th><th>Actually succeeded</th></tr></thead><tbody>${rows}</tbody>`;
	$("#brier").textContent =
		c.brier == null
			? "All markets combined. No finished signals to check yet."
			: `All markets combined. Brier score ${c.brier} (lower is better) vs ${c.baselineBrier ?? "—"} for always quoting the random-entry rate.`;

	const list = data.recent.filter((s) => s.exchange === exchange);
	$("#signals").innerHTML = list.length
		? `<thead><tr><th>Signal</th><th>Fired</th><th>Stated chance</th><th>Entry</th><th>Exit</th><th>After costs</th><th>Took of best</th><th>Status</th></tr></thead><tbody>${list
				.map((s) => {
					const status =
						s.status === "closed"
							? (EXIT[s.exitReason] ?? s.exitReason)
							: s.status === "open"
								? `open · ${s.sessions} of ${s.horizon} sessions`
								: "enters next session";
					return `<tr>
						<td><span class="pill ${s.side}">${s.side}</span> <b>${esc(s.symbol)}</b></td>
						<td>${esc(s.signalDate)}</td>
						<td>${s.probability == null ? "—" : `${s.probability}% <span class="muted">(${esc(s.confidence ?? "")})</span>`}</td>
						<td>${s.entryDate ? `${price(s.entryPrice)} <span class="muted">${esc(s.entryDate)}</span>` : "—"}</td>
						<td>${s.exitDate ? `${price(s.exitPrice)} <span class="muted">${esc(s.exitDate)}</span>` : "—"}</td>
						<td class="${tone(s.netReturnPct)}">${signed(s.netReturnPct)}${s.status === "open" ? ' <span class="muted">so far</span>' : ""}</td>
						<td>${s.capture ? `${s.capture.capturePct}%` : "—"}</td>
						<td>${esc(status)}</td></tr>`;
				})
				.join("")}</tbody>`
		: `<tbody><tr><td class="muted">No ${exchange} signals logged yet.</td></tr></tbody>`;

	renderFactors();

	const cost = data.costs[exchange];
	$("#how").innerHTML = [
		...rules.map((r) => `${r.name}: ${r.summary}`),
		"A signal is logged the first time the app shows it. The trade is scored from the open of the next session, so a signal spotted late, or mid-session before the close confirmed it, counts from when you could actually have acted.",
		`It exits at the stop or target shown with the signal, on an opposite signal, or after ${rules.map((r) => `${r.horizon} sessions${rules.length > 1 ? ` (${r.name})` : ""}`).join(" or ")}, whichever comes first.`,
		`Results are after an estimated ${cost.roundTripPct}% round trip in trading costs (buy ${cost.buyPct}%, sell ${cost.sellPct}%). ${exchange === "NGX" ? "That covers 1% brokerage, SEC, NGX and CSCS fees, VAT and stamp duty." : "Naira–dollar exchange costs are not included."}`,
		"A SELL counts as a success when the price falls by more than the costs of selling and buying back.",
		'"Took of best" compares a finished signal with the best single buy-then-sell (or, for a SELL, the biggest fall) over the days it was open, after the same costs. That best trade is only knowable afterwards, so it is a ceiling, not a target. It is blank when nothing profitable was on offer.',
		"Finished signals are never edited. Stops and targets of signals still in play are shown in the app.",
	]
		.map((t) => `<li>${esc(t)}</li>`)
		.join("");
}

for (const b of $$(".record-tabs button")) {
	b.addEventListener("click", () => {
		exchange = b.dataset.exchange;
		history.replaceState(null, "", `?market=${exchange.toLowerCase()}`);
		if (data) render();
	});
}

api("/api/public/track-record")
	.then((d) => {
		data = d;
		render();
	})
	.catch(() => {
		$("#stats").innerHTML = '<p class="muted">The track record couldn\'t be loaded. Try again shortly.</p>';
	});
