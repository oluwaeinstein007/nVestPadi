// nVestPadi dashboard. Talks to the REST API in src/server/routes/.
import { renderChart, sparkSvg } from "./chart.js";
import { loadTrending, mountCommunity } from "./community.js";
import {
	$,
	$$,
	api,
	chg,
	debounce,
	esc,
	fmtCompact,
	fmtDate,
	fmtPrice,
	setupTheme,
	setupUserMenu,
	showVerifyBanner,
	store,
	toast,
	toastError,
} from "./core.js";
import { mountExplainer } from "./explainer.js";
import { loadNewsCard, mountSecurityNews } from "./news.js";

const state = {
	exchange: store.get("nvest.exchange", null),
	movers: "gainers",
	signalSide: "BUY",
	market: null,
	status: null,
	account: null,
	watchlist: [],
	newsScope: "all",
};

const currency = () => (state.exchange === "NGX" ? "₦" : "$");
const curOf = (c) => (c === "NGN" ? "₦" : c === "USD" ? "$" : c ? `${c} ` : "");
const isCrypto = () => state.exchange === "CRYPTO";
/** NYSE / Nasdaq badge for US listings (other markets have a single venue). */
const venue = (q) => (q.exchange === "US" && q.venue ? `<span class="venue">${esc(q.venue)}</span>` : "");
/** Chart windows in sessions; crypto trades 7 days a week, so a year is 365 bars. */
const RANGES = { "1M": 21, "3M": 63, "6M": 126, "1Y": 252, "2Y": 520 };

// ---------------------------------------------------------------------------
// Market overview
// ---------------------------------------------------------------------------

async function loadMarket() {
	const m = await api(`/api/market?exchange=${state.exchange}&top=8`);
	state.market = m;
	// Signals can arrive before the market does; redraw them now that "no data yet" can be told from "no signals".
	const cached = signalCache.get(state.exchange);
	if (cached) renderSignals(cached.data);
	$("#session").textContent = m.date ? (isCrypto() ? `24h · ${m.date}` : `Session ${m.date}`) : "";
	$("#page-sub").textContent = m.date
		? isCrypto()
			? `Rolling 24-hour change · updated ${m.date}`
			: `Session ${m.date} · ${state.exchange === "NGX" ? "prices delayed" : "near-live prices"}`
		: "";
	$("#session").title = isCrypto()
		? "Rolling 24-hour change, refreshed every few minutes"
		: state.exchange === "NGX"
			? "Latest NGX session; refreshed every few minutes during trading hours (delayed)"
			: "Latest US session; refreshed every few minutes during trading hours";

	const total = m.count || 1;
	const [up, flat, down] = $$("#breadth-bar span");
	up.style.flexGrow = m.advancers / total;
	flat.style.flexGrow = m.unchanged / total;
	down.style.flexGrow = m.decliners / total;
	$("#adv").textContent = `▲ ${m.advancers}`;
	$("#unch").textContent = `■ ${m.unchanged}`;
	$("#dec").textContent = `▼ ${m.decliners}`;
	$("#value").textContent = m.count ? `${currency()}${fmtCompact(m.totalValue)}` : "—";
	$("#value-label").textContent = isCrypto() ? "24h volume" : "Value traded";
	$("#volume").textContent = m.count
		? isCrypto()
			? `${m.count} coins tracked`
			: `${fmtCompact(m.totalVolume)} shares`
		: "";

	// "Other" is stocks without a sector yet (e.g. just added), not a sector, so it isn't ranked.
	const traded = m.sectors.filter((s) => s.advancers + s.decliners > 0 && s.sector !== "Other");
	const best = traded[0];
	const worst = traded.at(-1);
	$("#best-sector").textContent = best?.sector ?? "—";
	$("#best-sector-chg").innerHTML = best ? chg(best.avgChangePct) : "";
	$("#worst-sector").textContent = worst?.sector ?? "—";
	$("#worst-sector-chg").innerHTML = worst ? chg(worst.avgChangePct) : "";

	renderMovers();
	renderSectors();
	fillSectorFilter();
}

function emptyMarket() {
	return state.account?.user.role === "admin"
		? `<div class="empty">No ${state.exchange} data yet. Click <b>Sync</b> to load the latest session.</div>`
		: `<div class="empty">No ${state.exchange} data yet. It appears after the next market sync.</div>`;
}

function renderMovers() {
	const box = $("#movers");
	if (state.movers === "heatmap") return renderHeatmap(box);
	box.className = "movers";
	const list = state.market?.[state.movers] ?? [];
	box.innerHTML = list.length
		? list
				.map(
					(q) => `<li><button type="button" data-open="${esc(q.exchange)}:${esc(q.symbol)}">
						<b>${esc(q.symbol)}${venue(q)}</b>${chg(q.changePct)}
						<span class="name">${esc(q.name)} · ${currency()}${fmtPrice(q.close)}</span>
					</button></li>`,
				)
				.join("")
		: `<li style="grid-column:1/-1">${emptyMarket()}</li>`;
}

/** Most-traded names as tiles sized by traded value and coloured by the day's move. */
async function renderHeatmap(box) {
	box.className = "heatmap";
	box.innerHTML = '<li class="skeleton" style="grid-column:1/-1;height:160px"></li>';
	const rows = await api(`/api/screen?exchange=${state.exchange}&sort=active&limit=40`).catch(() => []);
	if (state.movers !== "heatmap") return;
	if (!rows.length) {
		box.innerHTML = `<li style="grid-column:1/-1">${emptyMarket()}</li>`;
		return;
	}
	const maxValue = Math.max(...rows.map((r) => r.tradedValue || 0), 1);
	box.innerHTML = rows
		.map((r) => {
			const c = r.changePct ?? 0;
			const strength = Math.min(1, Math.abs(c) / 5);
			const tone = c > 0 ? "up" : c < 0 ? "down" : "flat";
			// Bigger tiles for the most traded names: span 1–3 columns.
			const span = 1 + Math.round(((r.tradedValue || 0) / maxValue) * 2);
			return `<li style="grid-column:span ${span};--s:${(0.15 + strength * 0.85).toFixed(2)}" class="tile ${tone}">
				<button type="button" data-open="${esc(r.exchange)}:${esc(r.symbol)}" title="${esc(r.name)}">
					<b>${esc(r.symbol)}</b><span>${c > 0 ? "+" : ""}${c.toFixed(2)}%</span>
				</button></li>`;
		})
		.join("");
}

function renderSectors() {
	const sectors = state.market?.sectors ?? [];
	const maxAbs = Math.max(0.5, ...sectors.map((s) => Math.abs(s.avgChangePct)));
	$("#sectors").innerHTML = sectors.length
		? sectors
				.map((s) => {
					const width = (Math.abs(s.avgChangePct) / maxAbs) * 50;
					const cls = s.avgChangePct >= 0 ? "up" : "down";
					return `<div class="sector-row" title="${s.advancers} up · ${s.decliners} down · ${s.count} stocks">
						<span class="label">${esc(s.sector)}</span>
						<div class="bar-track"><div class="bar ${cls}" style="width:${width}%"></div></div>
						<span class="num ${cls}" style="text-align:right">${s.avgChangePct > 0 ? "+" : ""}${s.avgChangePct.toFixed(2)}%</span>
					</div>`;
				})
				.join("")
		: emptyMarket();
}

function fillSectorFilter() {
	const select = $('#screen-form [name="sector"]');
	const current = select.value;
	const sectors = (state.market?.sectors ?? []).map((s) => s.sector).sort();
	select.innerHTML = `<option value="">All sectors</option>${sectors.map((s) => `<option${s === current ? " selected" : ""}>${esc(s)}</option>`).join("")}`;
}

const SCAN_NOTE = {
	best: "Biggest gain from one buy followed by a later sell. Hindsight: a ceiling, not a strategy.",
	drawdown: "Worst fall from a high to a later low.",
	"current-drawdown": "How far below its highest close each stock is now.",
	hold: "Plain buy-and-hold over the window.",
	"near-low": "Closest to its lowest close of the window right now. A low price is not a reason to buy.",
};

async function loadHindsightScan() {
	const form = $("#scan-form");
	const body = $("#scan-body");
	const params = new URLSearchParams({
		exchange: state.exchange,
		window: form.window.value,
		sort: form.sort.value,
		limit: "25",
	});
	body.innerHTML = '<tr><td colspan="6"><div class="skeleton"></div></td></tr>';
	try {
		const r = await api(`/api/hindsight/scan?${params}`);
		$("#scan-count").textContent = r.rows.length ? `${r.rows.length} shown · ${r.label} to ${r.date ?? "—"}` : "";
		$("#scan-note").textContent = SCAN_NOTE[form.sort.value] ?? "";
		body.innerHTML = r.rows.length
			? r.rows
					.map(
						(x) => `<tr data-open="${esc(x.exchange)}:${esc(x.symbol)}" tabindex="0">
							<td class="sym"><b>${esc(x.symbol)}</b><span>${esc(x.name)}</span></td>
							<td class="num">${x.bestTradePct == null ? '<span class="muted">—</span>' : `<b class="up">${signed(x.bestTradePct, 0)}</b><small class="muted block">${esc(shortDay(x.buyDate))} → ${esc(shortDay(x.sellDate))}</small>`}</td>
							<td class="num ${x.holdPct >= 0 ? "up" : "down"}">${signed(x.holdPct)}</td>
							<td class="num hide-sm">${x.maxDrawdownPct ? `<span class="down">−${x.maxDrawdownPct}%</span>` : "—"}</td>
							<td class="num hide-sm">${x.currentDrawdownPct ? `<span class="down">−${x.currentDrawdownPct}%</span>` : '<span class="muted">at high</span>'}</td>
							<td class="num hide-sm">${x.aboveLowPct ? `+${x.aboveLowPct}%` : '<span class="muted">at low</span>'}</td>
						</tr>`,
					)
					.join("")
			: `<tr><td colspan="6" class="muted">Not enough stored history in this market yet.</td></tr>`;
	} catch (err) {
		body.innerHTML = `<tr><td colspan="6" class="muted">${esc(err.message)}</td></tr>`;
	}
}

async function loadScreen() {
	const form = new FormData($("#screen-form"));
	const params = new URLSearchParams({ exchange: state.exchange, limit: "200" });
	for (const [k, v] of form) if (v) params.set(k, v);
	const rows = await api(`/api/screen?${params}`);
	const showRsi = rows.some((r) => r.rsi14 != null);
	const showCap = rows.some((r) => r.marketCap != null);
	$("#rsi-col").hidden = !showRsi;
	$("#mcap-col").hidden = !showCap;
	$("#screen-count").textContent = `${rows.length} result${rows.length === 1 ? "" : "s"}`;
	$("#screen-body").innerHTML = rows.length
		? rows
				.map(
					(r) => `<tr tabindex="0" data-open="${esc(r.exchange)}:${esc(r.symbol)}">
						<td class="sym"><b>${esc(r.symbol)}${venue(r)}</b><span>${esc(r.name)}</span></td>
						<td class="hide-sm muted">${esc(r.sector ?? "")}</td>
						<td class="num">${fmtPrice(r.close)}</td>
						<td class="num">${chg(r.changePct)}</td>
						<td class="num hide-sm">${fmtCompact(r.tradedValue)}</td>
						${showCap ? `<td class="num hide-sm">${fmtCompact(r.marketCap)}</td>` : ""}
						${showRsi ? `<td class="num">${r.rsi14 ?? "—"}</td>` : ""}
					</tr>`,
				)
				.join("")
		: `<tr><td colspan="7">${state.market?.count ? '<div class="empty">Nothing matches these filters.</div>' : emptyMarket()}</td></tr>`;
}

let lastFocus = null;

async function openSecurity(exchange, symbol) {
	lastFocus = document.activeElement;
	history.replaceState(null, "", `#${exchange}:${symbol}`); // shareable deep link
	const drawer = $("#drawer");
	drawer.hidden = false;
	document.body.style.overflow = "hidden";
	$("#drawer-body").innerHTML =
		'<div class="skeleton" style="width:40%;height:20px"></div><div class="skeleton"></div><div class="skeleton" style="height:200px"></div>';
	$(".drawer-close").focus();
	try {
		const data = await api(`/api/securities/${encodeURIComponent(exchange)}/${encodeURIComponent(symbol)}`);
		renderSecurity(data);
	} catch (err) {
		$("#drawer-body").innerHTML = `<div class="empty">${esc(err.message)}</div>`;
	}
}

function closeDrawer() {
	stopLive();
	$("#drawer").hidden = true;
	history.replaceState(null, "", location.pathname + location.search);
	document.body.style.overflow = "";
	lastFocus?.focus?.();
}

const EXPLAIN = {
	rsi: (v) =>
		v >= 70
			? "Overbought — momentum may be stretched"
			: v <= 30
				? "Oversold — selling may be exhausted"
				: "Neutral momentum",
	macd: (h) => (h >= 0 ? "Bullish momentum (MACD above signal)" : "Bearish momentum (MACD below signal)"),
	vol: () => "Annualised, from the last 21 sessions",
	atr: () => "Average daily price range (14 sessions)",
};

const signed = (v, digits = 1) => (v == null ? "—" : `${v > 0 ? "+" : ""}${Number(v).toFixed(digits)}%`);

/** "64% · 14 of 22" with a warning tone when there are too few past signals to trust. */
function successBadge(track, minTrades) {
	if (!track || track.trades === 0)
		return '<span class="rate none" title="No completed past signals yet">no record</span>';
	const thin = track.trades < minTrades;
	const beats = track.baseRate != null && track.winRate > track.baseRate;
	const cls = thin ? "thin" : beats ? "good" : "weak";
	const title = `${track.wins} of ${track.trades} past ${track.side} signals ${track.side === "BUY" ? "made money" : "saw the price fall"} after costs${track.baseRate == null ? "" : `; a random ${track.side === "BUY" ? "entry" : "exit"} worked ${track.baseRate}% of the time`}${thin ? ". Too few signals to rely on." : ""}`;
	return `<span class="rate ${cls}" title="${esc(title)}">${track.winRate}% <small>of ${track.trades}</small></span>`;
}

/** "62% chance" coloured by confidence: green = likely beats a random entry, amber = maybe, red = no evidence it does. */
function confidenceBadge(c) {
	if (!c) return "";
	const cls = { high: "good", medium: "thin", low: "weak" }[c.level];
	return `<span class="rate ${cls}" title="${esc(confidenceTitle(c))}">${c.probability}% <small>${c.level}</small></span>`;
}

function confidenceSentence(c) {
	if (!c) return "";
	const level = {
		high: "the whole range is above a random entry",
		medium: "above a random entry, but the range overlaps it",
		low: "no better than a random entry on the evidence so far",
	}[c.level];
	return `Estimated chance of a profit after costs: ${c.probability}% (likely between ${c.low}% and ${c.high}%; a random entry: ${c.baseRate ?? "—"}%). ${c.level[0].toUpperCase()}${c.level.slice(1)} confidence: ${level}.`;
}

function planText(plan, cur) {
	if (!plan) return '<p class="muted small">Not enough range history to size a stop and target yet.</p>';
	const row = (label, value, note) =>
		`<div><span>${label}</span><b>${value}</b>${note ? `<small>${note}</small>` : ""}</div>`;
	return plan.side === "BUY"
		? `<div class="trade-plan">
				${row("Buy near", `${cur}${fmtPrice(plan.entry)}`, "latest price")}
				${row("Stop loss", `${cur}${fmtPrice(plan.stop)}`, `−${plan.riskPct}%`)}
				${row("Target", `${cur}${fmtPrice(plan.target)}`, `+${plan.rewardPct}%`)}
				${row("Time frame", `~${plan.horizon} sessions`, "then reassess")}
			</div>`
		: `<div class="trade-plan">
				${row("Sell / trim near", `${cur}${fmtPrice(plan.entry)}`, "if you hold it")}
				${row("Wrong above", `${cur}${fmtPrice(plan.stop)}`, `+${plan.riskPct}%`)}
				${row("Downside to", `${cur}${fmtPrice(plan.target)}`, `−${plan.rewardPct}%`)}
				${row("Time frame", `~${plan.horizon} sessions`, "then reassess")}
			</div>`;
}

function trackSentence(t) {
	if (!t || t.trades === 0) return `No completed ${t?.side ?? ""} signals in this history yet.`;
	const verb = t.side === "BUY" ? "made money" : "were followed by a fall";
	return `${t.wins} of ${t.trades} past ${t.side} signals ${verb} after costs (avg ${signed(t.avgReturnPct)}, ${signed(t.grossAvgReturnPct)} before costs, over ~${Math.round(t.avgSessions)} sessions; ${[t.avgWinPct == null ? "" : `wins ${signed(t.avgWinPct)}`, t.avgLossPct == null ? "" : `losses ${signed(t.avgLossPct)}`].filter(Boolean).join(", ")}).${t.baseRate == null ? " Too little history for this one's own random-entry baseline." : ` A random ${t.side === "BUY" ? "entry" : "exit"} worked ${t.baseRate}% of the time.`}`;
}

/** What was read about volume, the market's trend and the news, and whether any of it has been shown to matter. */
function outlookSection(notes, confidence) {
	if (!notes?.length) return "";
	const mark = { supports: "✓", cautions: "⚠", info: "•" };
	const adj = confidence?.adjustment;
	const adjusted = adj
		? `<p class="small">Adjusted ${adj.points > 0 ? "+" : ""}${adj.points} points for ${adj.factors.map((f) => esc(f.label.toLowerCase())).join(" and ")}, because live results have shown ${adj.factors.length > 1 ? "them" : "it"} to matter.</p>`
		: "";
	return `<div class="outlook"><b class="small">Context</b>
		<ul>${notes
			.map(
				(n) =>
					`<li class="${n.lean}"><span aria-hidden="true">${mark[n.lean]}</span> ${esc(n.text)}${n.proven ? ` <span class="rate ${n.proven === "helps" ? "good" : "weak"}">${n.proven === "helps" ? "has helped" : "has hurt"} in live results</span>` : ""}</li>`,
			)
			.join("")}</ul>
		${adjusted}
		<p class="muted small">These readings don't change the estimate until live results show they matter. <a href="/track-record" target="_blank" rel="noopener">See the evidence</a>.</p></div>`;
}

function signalSection(r, cur, confidence, edge, outlook = []) {
	const rules = r.rules;
	const cost = r.call?.track.costPct ?? r.track.BUY.costPct;
	const how = `<details class="how"><summary>How signals and success rates work</summary>
		<p>${edge ? `${esc(edge.rule.name)}: ${esc(edge.rule.summary)} ` : ""}Signals from the last 3 sessions are shown.</p>
		<p>We tested about 30 rule sets per market on about 10 years of data, each against a random entry held to the same stop, target and time limit, with results grouped by month so stocks or coins moving together don't count twice. The app keeps re-running that check on recent history and on its own live results, and says so when a rule stops beating chance.</p>
		<p>The success rate replays every past signal of the same kind on this ${r.security.exchange === "CRYPTO" ? "coin" : "stock"} with the same rules: buy at the next session's open, exit at the stop (${rules.stopAtr}× ATR), the target (${rules.targetAtr}× ATR), an opposite signal, or after ${rules.horizon} sessions. A success means a profit after an estimated ${cost}% round trip in trading costs${r.security.exchange === "NGX" ? " (brokerage, SEC, NGX and CSCS fees, VAT and stamp duty)" : ""}. Fewer than ${rules.minTrades} past signals is too few to rely on.</p>
		<p>The chance of profit blends this ${r.security.exchange === "CRYPTO" ? "coin" : "stock"}'s own record with the rule's record across the market and live results, so one lucky past signal doesn't read as a sure thing. Every signal shown is logged and scored: see the <a href="/track-record?market=${r.security.exchange.toLowerCase()}" target="_blank" rel="noopener">live track record</a>. Past results don't guarantee future ones.</p>
	</details>`;
	if (!r.call) {
		return `<div class="call none">
			<p><b>No buy or sell signal right now.</b> <span class="muted small">Hold / wait for a setup.</span></p>
			<p class="small muted">Track record on this ${r.security.exchange === "CRYPTO" ? "coin" : "stock"}: BUY ${successBadge(r.track.BUY, rules.minTrades)} · SELL ${successBadge(r.track.SELL, rules.minTrades)}</p>
			${edge ? `<p class="small">BUY: ${edgeLine(edge.BUY)}</p><p class="small">SELL: ${edgeLine(edge.SELL)}</p>` : ""}
			${how}
		</div>`;
	}
	const c = r.call;
	return `<div class="call ${c.side}">
		<div class="call-head">
			<span class="signal ${c.side}">${c.strength.toUpperCase()} ${c.side}</span>
			<span class="muted small">signal on ${esc(c.date)}</span>
			<span class="grow"></span>
			<span class="muted small">Chance of profit</span> ${confidenceBadge(confidence)}
			<span class="muted small">Past record</span> ${successBadge(c.track, rules.minTrades)}
		</div>
		<p class="small">${esc(c.reason)}</p>
		${edge ? `<p class="small">${edgeLine(edge[c.side])}</p>` : ""}
		${planText(c.plan, cur)}
		<p class="small">${esc(confidenceSentence(confidence))}</p>
		${outlookSection(outlook, confidence)}
		<p class="small muted">${esc(trackSentence(c.track))}</p>
		${how}
	</div>`;
}

/** Position sizer: units such that hitting the stop loses the chosen share of capital, after fees. */
const shortDay = (d) => fmtDate(d, false);

/** The best trade, the worst fall and a "what did I miss?" check, all in hindsight. */
function hindsightSection(h, cur) {
	const money = (v) => `${cur}${fmtPrice(v)}`;
	if (!h?.windows.length) return '<p class="muted small">Needs about three months of price history.</p>';
	const rows = h.windows
		.map((w) => {
			const b = w.best;
			const d = w.drawdown;
			return `<tr>
				<td><b>${w.label}</b></td>
				<td class="${w.holdPct >= 0 ? "up" : "down"}">${signed(w.holdPct)}</td>
				<td>${b ? `<b class="up">${signed(b.returnPct, 0)}</b><small>${money(b.buyPrice)} ${esc(shortDay(b.buyDate))} → ${money(b.sellPrice)} ${esc(shortDay(b.sellDate))}</small>` : '<span class="muted">no gain was possible</span>'}</td>
				<td>${w.bestNetPct == null ? '<span class="muted">none</span>' : signed(w.bestNetPct, 0)}</td>
				<td>${d.maxPct ? `<b class="down">−${d.maxPct}%</b><small>${esc(shortDay(d.peakDate))} → ${esc(shortDay(d.troughDate))}${d.recoveredDate ? ", recovered" : ", not recovered"}</small>` : '<span class="muted">none</span>'}</td>
			</tr>`;
		})
		.join("");
	const g = h.range;
	const gap = g
		? g.highBeforeLow
			? `<p class="hs-note warn small">⚠ Over the last year the high came <b>before</b> the low, so the ${g.rangePct}% gap between them was never available as a gain. The best buy-then-sell was ${signed(g.tradablePct, 0)}.</p>`
			: `<p class="hs-note muted small">The year's high-to-low gap is ${g.rangePct}%; the best buy-then-sell, which has to sell after it buys, was ${signed(g.tradablePct, 0)}.</p>`
		: "";
	return `<table class="hs-table"><thead><tr><th>Window</th><th>Held</th><th>Best trade</th><th>After costs</th><th>Worst fall</th></tr></thead><tbody>${rows}</tbody></table>
		${gap}
		<p class="muted small hs-note">The best trade is a ceiling seen in hindsight: nobody could have known it, and it is not a strategy. Use it to judge how much of a move a trade took.</p>
		<form id="vs-form" class="vs-form" novalidate>
			<label><span>Price you paid (${esc(cur.trim())})</span><input name="entry" type="number" step="any" min="0" inputmode="decimal" required placeholder="e.g. 52.5" /></label>
			<label><span>Sold at (optional)</span><input name="exit" type="number" step="any" min="0" inputmode="decimal" placeholder="now" /></label>
			<label><span>Over</span><select name="window">${h.windows.map((w) => `<option value="${w.label}"${w.label === "1Y" ? " selected" : ""}>${w.label}</option>`).join("")}</select></label>
			<button class="btn" type="submit">Compare</button>
		</form>
		<div id="vs-out" class="vs-out" aria-live="polite"></div>
		<p><button class="btn" type="button" id="d-explain">▶ See how the best trade is found</button></p>
		<div id="d-explainer"></div>`;
}

async function runVsIdeal(form, s, cur) {
	const out = $("#vs-out");
	const entry = Number(form.entry.value);
	if (!(entry > 0)) {
		out.innerHTML = '<p class="small down">Enter the price you paid.</p>';
		return;
	}
	const params = new URLSearchParams({ entry: String(entry), window: form.window.value });
	if (Number(form.exit.value) > 0) params.set("exit", form.exit.value);
	try {
		const v = await api(`/api/securities/${s.exchange}/${encodeURIComponent(s.symbol)}/vs-ideal?${params}`);
		const money = (n) => `${cur}${fmtPrice(n)}`;
		const span = v.high.price - v.low.price || 1;
		const at = Math.max(0, Math.min(100, ((v.entry - v.low.price) / span) * 100));
		const c = v.capture;
		const took = !c
			? `No profitable buy-then-sell was on offer over ${esc(v.window)} once costs are paid.`
			: c.capturePct < 0
				? `The best buy-then-sell over ${esc(v.window)} made ${signed(c.bestPct, 0)} after costs, and this lost money instead.`
				: `The best buy-then-sell over ${esc(v.window)} made ${signed(c.bestPct, 0)} after costs (${esc(shortDay(v.best.buyDate))} → ${esc(shortDay(v.best.sellDate))}). This took <b>${c.capturePct}%</b> of it.`;
		out.innerHTML = `<p class="small">Paid ${money(v.entry)}, ${form.exit.value ? `sold at ${money(v.exit)}` : `now ${money(v.exit)}`}: <b class="${v.netPct >= 0 ? "up" : "down"}">${signed(v.netPct)}</b> after costs (${signed(v.grossPct)} before).</p>
			<p class="small">${took}</p>
			<div class="meter" role="img" aria-label="Entry price within the ${esc(v.window)} range"><i style="left:calc(${at.toFixed(0)}% - 1px)"></i></div>
			<p class="muted small">${money(v.low.price)} lowest close (${esc(shortDay(v.low.date))}) · ${money(v.high.price)} highest (${esc(shortDay(v.high.date))}). The entry was ${v.entryAboveLowPct <= 0 ? "at or below the window's lowest close" : `${v.entryAboveLowPct}% above the lowest close`}. You paid less than the close on ${v.cheaperThanPct}% of the days.</p>`;
	} catch (err) {
		out.innerHTML = `<p class="small down">${esc(err.message)}</p>`;
	}
}

function sizerSection(r) {
	const plan = r.call?.side === "BUY" ? r.call.plan : null;
	const level = (v) =>
		v == null ? "" : Number(v.toPrecision(v >= 1 ? Math.max(4, String(Math.trunc(v)).length + 2) : 4));
	const field = (name, label, value, extra = "") =>
		`<label><span>${label}</span><input name="${name}" type="number" step="any" min="0" inputmode="decimal" value="${value ?? ""}" ${extra} /></label>`;
	return `<form id="sizer" class="sizer" novalidate>
		<div class="sizer-fields">
			${field("capital", `Capital (${esc(r.security.currency)})`, store.get("nvest.sizer.capital", ""), 'required placeholder="e.g. 1000000"')}
			${field("riskPct", "Risk per trade %", store.get("nvest.sizer.riskPct", "1"), 'max="100"')}
			${field("stop", "Stop", plan ? level(plan.stop) : "", plan ? "" : 'placeholder="your stop"')}
			${field("target", "Target", plan ? level(plan.target) : "", 'placeholder="optional"')}
		</div>
		<button class="btn" type="submit">Calculate</button>
		<div id="sizer-out" class="sizer-out" aria-live="polite"></div>
		<p class="muted small">${plan ? "Stop and target come from the BUY signal; change them to use your own." : "No BUY signal right now, so enter the price where you'd admit you're wrong."} Sized so being stopped out loses your chosen share of capital, fees included. A price can gap through a stop, so losses can be bigger.</p>
	</form>`;
}

async function runSizer(form, s) {
	const out = $("#sizer-out");
	const v = (name) => form[name].value.trim();
	if (!(Number(v("capital")) > 0)) {
		out.innerHTML = '<p class="small down">Enter your capital first.</p>';
		return;
	}
	store.set("nvest.sizer.capital", v("capital"));
	store.set("nvest.sizer.riskPct", v("riskPct") || "1");
	const params = new URLSearchParams({ symbol: s.symbol, exchange: s.exchange, capital: v("capital") });
	for (const name of ["riskPct", "stop", "target"]) if (v(name)) params.set(name, v(name));
	try {
		const r = await api(`/api/sizing?${params}`);
		const z = r.sizing;
		const cur = r.currency === "NGN" ? "₦" : r.currency === "USD" ? "$" : `${r.currency} `;
		const money = (n) => `${cur}${fmtPrice(n)}`;
		const cell = (label, value, note) =>
			`<div><span>${label}</span><b>${value}</b>${note ? `<small>${note}</small>` : ""}</div>`;
		out.innerHTML = `<div class="trade-plan">
				${cell("Buy", z.units > 0 ? `${z.units.toLocaleString()} units` : "nothing", z.units > 0 ? `${money(z.outlay)} · ${z.positionPct}% of capital` : "")}
				${cell("If stopped", `−${money(z.lossAtStop)}`, `${z.lossAtStopPct}% of capital`)}
				${cell("At target", z.gainAtTarget == null ? "—" : `+${money(z.gainAtTarget)}`, z.rewardRisk == null ? "" : `reward/risk ${z.rewardRisk}`)}
				${cell("Turnover", z.shareOfDailyValue == null ? "—" : z.shareOfDailyValue < 0.1 ? "<0.1%" : `${z.shareOfDailyValue}%`, "of a typical day")}
			</div>
			${z.warnings.map((w) => `<p class="small warn">⚠ ${esc(w)}</p>`).join("")}
			<p class="muted small">Fees: buy ${r.costs.buyPct}%, sell ${r.costs.sellPct}%. Limited by ${esc(z.limitedBy.replace("-", " "))}.</p>`;
	} catch (err) {
		out.innerHTML = `<p class="small down">${esc(err.message)}</p>`;
	}
}

let live = { timer: null, symbol: null };

let stopExplainer = () => {};

function stopLive() {
	stopExplainer();
	stopExplainer = () => {};
	clearTimeout(live.timer);
	live = { timer: null, symbol: null };
}

function liveLabel(q) {
	const time = q.asOf
		? new Date(q.asOf).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
		: "";
	if (q.freshness === "live")
		return { cls: "live", text: `● Live${time ? ` · ${time}` : ""}`, title: `${q.source} · ${q.session}` };
	if (q.freshness === "delayed") return { cls: "delayed", text: "Delayed", title: `${q.source} · ${q.session}` };
	return { cls: "closed", text: "Market closed", title: `Showing the last close · ${q.session}` };
}

/** The stock's windows in naira, in dollars, after inflation and against a T-bill (see analysis/naira.ts). */
function nairaSection(windows, currency) {
	if (!windows?.length)
		return '<p class="muted small">Needs about three months of price history and the naira data (exchange rate, inflation, T-bills).</p>';
	const naira = currency === "NGN";
	const cell = (v) =>
		v == null ? '<span class="muted">—</span>' : `<b class="${v >= 0 ? "up" : "down"}">${signed(v)}</b>`;
	const rows = windows
		.map(
			(
				w,
			) => `<tr><th scope="row">${esc(w.label)}</th><td>${cell(w.localPct)}</td><td>${cell(w.convertedPct)}</td><td>${cell(w.realPct)}</td>
				<td>${w.tbill ? `${signed(w.tbill.returnPct)}<small>${w.tbill.tenor}-day bill at ${w.tbill.rate}%</small>` : '<span class="muted">—</span>'}</td>
				<td>${w.vsTbillPts == null ? '<span class="muted">—</span>' : `<b class="${w.vsTbillPts >= 0 ? "up" : "down"}">${w.vsTbillPts > 0 ? "+" : ""}${w.vsTbillPts} pts</b>`}</td></tr>`,
		)
		.join("");
	const y = windows.at(-1);
	const verdict =
		y.realPct == null
			? ""
			: `<p class="small hs-note">Over the last ${esc(y.label === "1Y" ? "year" : y.label)}, ${y.realPct >= 0 ? "it kept ahead of" : "it lost buying power against"} Nigerian inflation (${signed(y.inflationPct)})${y.vsTbillPts == null ? "" : ` and ${y.vsTbillPts >= 0 ? "beat" : "trailed"} a risk-free T-bill`}.</p>`;
	return `<table class="hs-table naira-table"><thead><tr><th>Window</th><th>${naira ? "In naira" : "In dollars"}</th><th>${naira ? "In dollars" : "In naira"}</th><th>After inflation</th><th>T-bill</th><th>vs T-bill</th></tr></thead><tbody>${rows}</tbody></table>
		${verdict}
		<p class="muted small hs-note">Before costs and taxes. ${naira ? "Dollars" : "Naira"} use the USD/NGN rate at each end; inflation is Nigeria's headline CPI; the T-bill is the one of matching tenor auctioned before the window began.</p>`;
}

function renderSecurity({ report: r, history, watched, confidence, outlook, hindsight, edge, naira, brokers }) {
	const s = r.security;
	const i = r.indicators;
	const cur = s.currency === "NGN" ? "₦" : s.currency === "USD" ? "$" : `${s.currency} `;
	const perf = ["1W", "1M", "3M", "6M", "1Y"]
		.map(
			(k) =>
				`<div><span>${k}</span><b class="${(r.performance[k] ?? 0) >= 0 ? "up" : "down"}">${r.performance[k] == null ? '<span class="muted">—</span>' : `${r.performance[k] > 0 ? "+" : ""}${r.performance[k].toFixed(1)}%`}</b></div>`,
		)
		.join("");
	const ind = (label, value, note, extra = "") =>
		`<div class="ind"><span>${label}</span><b>${value}</b>${note ? `<small>${note}</small>` : ""}${extra}</div>`;
	const ranges = s.exchange === "NGX" ? Object.keys(RANGES) : ["1D", ...Object.keys(RANGES)];
	let mode = store.get("nvest.chartMode", "candles");
	let range = "6M";
	let intraday = [];
	let showBest = store.get("nvest.chartBest", false);
	let showLow = store.get("nvest.chartLow", false);

	const meta = [s.exchange === "US" ? s.venue : s.exchange, s.symbol, s.sector, s.industry].filter(Boolean);
	$("#drawer-body").innerHTML = `
		<div class="d-head">
			<p class="muted small">${meta.map(esc).join(" · ")}</p>
			<h2 id="drawer-title">${esc(s.name)}</h2>
			${s.marketCap ? `<p class="muted small">Market cap ${cur}${fmtCompact(s.marketCap)}</p>` : ""}
		</div>
		<div class="d-price">
			<span class="big" id="d-last">${cur}${fmtPrice(r.latest.close)}</span><span id="d-chg">${chg(r.latest.changePct)}</span>
			<span class="muted small" id="d-asof">${esc(r.latest.date)}</span>
			<span class="live-pill" id="d-live" hidden></span>
			${r.call ? `<span class="signal ${r.call.side}" title="${esc(r.call.reason)}">${r.call.strength.toUpperCase()} ${r.call.side}</span>` : ""}
		</div>
		<div class="d-actions">
			<button class="btn" type="button" id="d-watch">${watched ? "★ Watching" : "☆ Add to watchlist"}</button>
			<button class="btn" type="button" id="d-alert">🔔 Alert</button>
			<button class="btn" type="button" id="d-hold">+ Portfolio</button>
			<button class="btn" type="button" id="d-ask">Ask AI about ${esc(s.symbol)}</button>
		</div>
		${
			brokers?.length
				? `<p class="d-brokers small">${brokers.map((b) => `<a class="btn" href="${esc(b.url)}" target="_blank" rel="noopener noreferrer nofollow">Trade on ${esc(b.name)} ↗</a>`).join("")}<span class="muted">Opens the broker's site; nVestPadi isn't a broker, and these may be referral links.</span></p>`
				: ""
		}
		<div class="chart-bar">
			<div class="tabs ranges" role="tablist" aria-label="Chart range">${ranges
				.map((k) => `<button role="tab" type="button" data-range="${k}" aria-selected="${k === range}">${k}</button>`)
				.join("")}</div>
			<div class="tabs" role="tablist" aria-label="Chart type">
				<button role="tab" type="button" data-mode="candles" aria-selected="${mode === "candles"}">Candles</button>
				<button role="tab" type="button" data-mode="line" aria-selected="${mode === "line"}">Line</button>
			</div>
		</div>
		<div class="chart-wrap" id="chart"></div>
		<div class="chart-toggles">
			<button class="toggle" type="button" id="t-best" aria-pressed="${showBest}" title="Mark the best buy-then-sell in view, seen in hindsight">Best trade</button>
			<button class="toggle low" type="button" id="t-low" aria-pressed="${showLow}" title="The cheapest close so far, which only ever steps down">Cheapest so far</button>
		</div>
		<p class="bt-caption muted small" id="bt-caption"></p>
		<div class="legend" id="legend"></div>
		<div class="perf">${perf}</div>
		<h3>Signal</h3>
		${signalSection(r, cur, confidence, edge, outlook)}
		<h3>News</h3>
		<div id="d-news"><div class="skeleton"></div></div>
		<h3>Community</h3>
		<div id="d-community"></div>
		<h3>Hindsight: best trade &amp; worst fall</h3>
		${hindsightSection(hindsight, cur)}
		<h3>Naira reality</h3>
		${nairaSection(naira, s.currency)}
		<h3>How much to buy?</h3>
		${sizerSection(r)}
		${s.exchange === "NGX" || s.exchange === "US" ? '<h3>Dividends</h3><div id="d-dividends"><div class="skeleton"></div></div>' : ""}
		${s.exchange === "NGX" ? '<h3>Filings</h3><div id="d-filings"><div class="skeleton"></div></div>' : ""}
		<h3>Indicators</h3>
		<div class="indicators">
			${ind("Trend", esc(r.trend), "From 20/50-day moving averages")}
			${ind("RSI (14)", i.rsi14 ?? "—", i.rsi14 == null ? "Needs 15+ sessions" : EXPLAIN.rsi(i.rsi14), i.rsi14 == null ? "" : `<div class="gauge"><i style="left:${i.rsi14}%"></i></div>`)}
			${ind("MACD histogram", i.macd ? i.macd.histogram : "—", i.macd ? EXPLAIN.macd(i.macd.histogram) : "Needs 26+ sessions")}
			${ind("SMA 20 / 50 / 200", [i.sma20, i.sma50, i.sma200].map(fmtPrice).join(" / "), "")}
			${ind("Bollinger (20, 2)", i.bollinger ? `${fmtPrice(i.bollinger.lower)} – ${fmtPrice(i.bollinger.upper)}` : "—", "Typical trading band")}
			${ind("52-week range", r.range52w ? `${fmtPrice(r.range52w.low)} – ${fmtPrice(r.range52w.high)}` : "—", r.range52w ? `Price at ${r.range52w.positionPct}% of range · a range, not a gain you could have made` : "")}
			${ind("Volatility", i.volatilityPct == null ? "—" : `${i.volatilityPct}%`, EXPLAIN.vol())}
			${ind("ATR (14)", fmtPrice(i.atr14), EXPLAIN.atr())}
		</div>
		<h3>Summary</h3>
		<ul class="highlights">${r.highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul>
		<p class="muted small" style="margin-top:16px">Educational analysis based on ${r.bars} sessions. Signals and success rates describe the past, not the future. Not investment advice.</p>`;

	const draw = () => {
		for (const b of $$("[data-range]")) b.setAttribute("aria-selected", String(b.dataset.range === range));
		for (const b of $$("[data-mode]")) b.setAttribute("aria-selected", String(b.dataset.mode === mode));
		let weekly = false;
		if (range === "1D") {
			const bars = intraday.map((c) => ({
				...c,
				date: c.time,
				label: new Date(c.time).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
				changePct: null,
			}));
			renderChart($("#chart"), bars, { mode, intraday: true });
		} else {
			// Crypto trades daily: scale session counts to calendar days.
			const window = s.exchange === "CRYPTO" ? Math.round((RANGES[range] * 365) / 252) : RANGES[range];
			const drawn = renderChart($("#chart"), history, {
				window,
				mode,
				markers: r.trades,
				bestTrade: showBest,
				runningLow: showLow,
			});
			weekly = drawn?.weekly ?? false;
			const b = drawn?.best;
			$("#bt-caption").textContent =
				showBest && b
					? `Best buy-then-sell in view: buy ${cur}${fmtPrice(b.buyPrice)} on ${shortDay(b.buyDate)}, sell ${cur}${fmtPrice(b.sellPrice)} on ${shortDay(b.sellDate)}, ${signed(b.pct, 0)} before costs. Seen in hindsight; nobody could have known.`
					: showBest
						? "Prices only fell in this view, so no buy-then-sell would have made money."
						: "";
		}
		if (range === "1D") $("#bt-caption").textContent = "";
		for (const id of ["t-best", "t-low"]) $(`#${id}`).disabled = range === "1D";
		const closeOnly = mode === "candles" && range !== "1D" && history.slice(-RANGES[range]).some((b) => b.high == null);
		$("#legend").innerHTML = [
			mode === "candles"
				? `<span><i style="background:var(--up)"></i>${weekly ? "Weekly" : range === "1D" ? "5-min" : "Daily"} candles</span>`
				: `<span><i style="background:var(--${(history.at(-1)?.close ?? 0) >= (history[0]?.close ?? 0) ? "up" : "down"})"></i>Close</span>`,
			range === "1D"
				? ""
				: '<span><i style="background:var(--chart-1)"></i>SMA 20</span><span><i style="background:var(--chart-2)"></i>SMA 50</span>',
			range === "1D"
				? ""
				: '<span class="up">▲</span><span>past BUY</span><span class="down">▼</span><span>past SELL</span>',
			closeOnly
				? '<span class="muted" title="The price source only has closing prices for older sessions: those candles open at the previous close and have no wicks">no wicks = close-only history</span>'
				: "",
		].join("");
	};
	for (const b of $$("[data-range]"))
		b.addEventListener("click", () => {
			range = b.dataset.range;
			draw();
		});
	for (const b of $$("[data-mode]"))
		b.addEventListener("click", () => {
			mode = b.dataset.mode;
			store.set("nvest.chartMode", mode);
			draw();
		});
	const toggle = (id, key, read, write) =>
		$(`#${id}`).addEventListener("click", (e) => {
			const on = !read();
			e.currentTarget.setAttribute("aria-pressed", String(on));
			write(on);
			store.set(key, on);
			draw();
		});
	toggle(
		"t-best",
		"nvest.chartBest",
		() => showBest,
		(v) => {
			showBest = v;
		},
	);
	toggle(
		"t-low",
		"nvest.chartLow",
		() => showLow,
		(v) => {
			showLow = v;
		},
	);
	draw();

	// Live price: poll while the drawer is open and the market is trading.
	stopLive();
	live.symbol = `${s.exchange}:${s.symbol}`;
	const key = live.symbol;
	const poll = async () => {
		if (live.symbol !== key) return;
		let q = null;
		if (document.visibilityState === "visible") {
			try {
				q = await api(`/api/securities/${s.exchange}/${encodeURIComponent(s.symbol)}/live`);
			} catch {
				/* keep showing the last price */
			}
		}
		if (live.symbol !== key) return;
		if (q) {
			const label = liveLabel(q);
			const pill = $("#d-live");
			pill.hidden = false;
			pill.className = `live-pill ${label.cls}`;
			pill.textContent = label.text;
			pill.title = label.title;
			$("#d-last").textContent = `${cur}${fmtPrice(q.price)}`;
			$("#d-chg").innerHTML = chg(q.changePct);
			if (q.asOf) $("#d-asof").textContent = fmtDate(q.asOf);
			intraday = q.candles ?? [];
			// Fold the live price into today's daily candle.
			const day = q.asOf?.slice(0, 10);
			const last = history.at(-1);
			if (q.freshness === "live" && day && last) {
				if (day === last.date) {
					last.close = q.price;
					if (q.dayHigh != null) last.high = Math.max(last.high ?? q.dayHigh, q.dayHigh);
					if (q.dayLow != null) last.low = Math.min(last.low ?? q.dayLow, q.dayLow);
					last.changePct = q.changePct;
				} else if (day > last.date) {
					history.push({
						...last,
						date: day,
						open: intraday[0]?.open ?? last.close,
						high: q.dayHigh ?? q.price,
						low: q.dayLow ?? q.price,
						close: q.price,
						volume: q.volume,
						changePct: q.changePct,
					});
				}
			}
			draw();
		}
		const open = q ? q.marketOpen : true;
		live.timer = setTimeout(poll, open ? 30_000 : 5 * 60_000);
	};
	poll();

	loadSecurityExtras(s).catch(() => undefined);
	mountSecurityNews($("#d-news"), s.exchange, s.symbol);
	mountCommunity($("#d-community"), { exchange: s.exchange, symbol: s.symbol, account: state.account });
	const sizer = $("#sizer");
	sizer.addEventListener("submit", (e) => {
		e.preventDefault();
		runSizer(sizer, s);
	});
	if (sizer.capital.value) runSizer(sizer, s);
	const vs = $("#vs-form");
	if (vs) {
		vs.addEventListener("submit", (e) => {
			e.preventDefault();
			runVsIdeal(vs, s, cur);
		});
		$("#d-explain").addEventListener("click", () => {
			stopExplainer();
			stopExplainer = mountExplainer($("#d-explainer"), history, cur);
		});
	}

	$("#d-hold").addEventListener("click", () => {
		closeDrawer();
		const form = $("#portfolio-form");
		form.symbol.value = s.symbol;
		form.dataset.exchange = s.exchange;
		form.avgCost.value = r.latest.close;
		form.quantity.focus();
		form.scrollIntoView({ behavior: "smooth", block: "center" });
	});

	$("#d-watch").addEventListener("click", async (e) => {
		try {
			if (watched) await api(`/api/watchlist/${s.exchange}/${encodeURIComponent(s.symbol)}`, { method: "DELETE" });
			else await api("/api/watchlist", { method: "POST", body: { symbol: s.symbol, exchange: s.exchange } });
			watched = !watched;
			e.target.textContent = watched ? "★ Watching" : "☆ Add to watchlist";
			loadWatchlist();
		} catch (err) {
			toastError(err);
		}
	});
	$("#d-alert").addEventListener("click", () => {
		closeDrawer();
		const form = $("#alert-form");
		form.symbol.value = s.symbol;
		form.dataset.exchange = s.exchange;
		form.condition.value = "signal-buy";
		form.condition.dispatchEvent(new Event("change"));
		form.threshold.focus();
		form.scrollIntoView({ behavior: "smooth", block: "center" });
	});
	$("#d-ask").addEventListener("click", () => {
		closeDrawer();
		ask(`Give me a quick read on ${s.name} (${s.symbol}): trend, momentum, the current signal and key levels.`);
	});
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

/** A cached response younger than this isn't re-fetched when its market or side is shown again. */
const SIGNAL_FRESH_MS = 60_000;
/** Ideas per group before "Show N more". */
const GROUP_LIMIT = 20;
/** Per market: the last response. Switching side or market paints from it at once, then refreshes behind it. */
const signalCache = new Map();
const expandedGroups = new Set();

/** A small warning on a signal list row when something in its context cuts against the call. */
function caution(i) {
	const notes = (i.outlook ?? []).filter((n) => n.lean === "cautions");
	return notes.length
		? `<span class="ctx-flag" title="${esc(notes.map((n) => n.text).join(" "))}">⚠ ${notes.length}</span>`
		: "";
}

/** Stop, price and target on one bar: red where the trade loses, green where it wins. */
function ladder(i, side, cur) {
	const p = i.call.plan;
	if (!p) return '<span class="muted small">No stop or target yet</span>';
	const lo = Math.min(p.stop, p.target, i.close);
	const span = Math.max(p.stop, p.target, i.close) - lo || 1;
	const now = ((i.close - lo) / span) * 100;
	const [leftCls, rightCls] = side === "BUY" ? ["risk", "reward"] : ["reward", "risk"];
	const [left, right] = side === "BUY" ? [p.stop, p.target] : [p.target, p.stop];
	const risk = Math.abs(i.close - p.stop);
	const reward = Math.abs(p.target - i.close);
	const ratio = risk > 0 ? reward / risk : null;
	const title = `Entry ${cur}${fmtPrice(i.close)} · stop ${cur}${fmtPrice(p.stop)} · target ${cur}${fmtPrice(p.target)}${ratio ? ` · wins ${ratio.toFixed(1)}× what it risks` : ""}`;
	return `<span class="ladder" title="${esc(title)}">
		<span class="ladder-bar"><i class="${leftCls}" style="width:${now}%"></i><i class="${rightCls}" style="width:${100 - now}%"></i><b style="left:${now}%"></b></span>
		<span class="ladder-labels"><span>${side === "BUY" ? "stop" : "target"} ${cur}${fmtPrice(left)}</span>${ratio ? `<span class="ratio">1 : ${ratio.toFixed(1)}</span>` : ""}<span>${side === "BUY" ? "target" : "stop"} ${cur}${fmtPrice(right)}</span></span>
	</span>`;
}

function confidenceTitle(c) {
	return `Estimated ${c.probability}% chance of a profit after trading costs (90% range ${c.low}–${c.high}%; a random entry: ${c.baseRate ?? "—"}%). ${c.level[0].toUpperCase()}${c.level.slice(1)} confidence, from ${c.basis.own} past signals on this one, ${c.basis.market} across the market and ${c.basis.live} live results.`;
}

/** The chance of profit as a bar; the tick marks what a random entry achieves. */
function chanceMeter(c) {
	if (!c) return '<span class="chance none"><small>no estimate</small></span>';
	const cls = { high: "good", medium: "thin", low: "weak" }[c.level];
	return `<span class="chance ${cls}" title="${esc(confidenceTitle(c))}">
		<span class="chance-top"><b>${c.probability}%</b><small>${c.level} confidence</small></span>
		<span class="chance-bar"><i style="width:${Math.min(100, c.probability)}%"></i>${c.baseRate == null ? "" : `<u style="left:${Math.min(100, c.baseRate)}%"></u>`}</span>
	</span>`;
}

function evidenceTag(i) {
	const t = i.call.track;
	if (i.evidence === "backed")
		return '<span class="ev good" title="The rule beats a random entry and this one has the record to show it">Beats chance</span>';
	if (i.evidence === "thin")
		return `<span class="ev thin" title="Too few past signals on this one to judge it">${t.trades ? `${t.trades} past signal${t.trades === 1 ? "" : "s"}` : "No past signals"}</span>`;
	return '<span class="ev weak" title="The rule has no proven edge over a random entry, or this one has done no better">Not better than chance</span>';
}

function signalRow(i, side, cur, ruleNames) {
	const rule = ruleNames.size > 1 && ruleNames.has(i.call.rule) ? ruleNames.get(i.call.rule) : "";
	return `<li class="sig ev-${i.evidence}"><button type="button" class="sig-btn" data-open="${esc(i.exchange)}:${esc(i.symbol)}" title="${esc(i.call.reason)}">
		<span class="sig-id">
			<span class="sig-top"><b>${esc(i.symbol)}</b><span class="signal ${side} small">${esc(i.call.strength)}</span>${caution(i)}</span>
			<span class="name">${esc(i.name)}</span>
			<span class="sig-meta">${evidenceTag(i)}${rule ? `<span class="muted small">${esc(rule)}</span>` : ""}</span>
		</span>
		<span class="sig-px"><b>${cur}${fmtPrice(i.close)}</b>${chg(i.changePct)}</span>
		${ladder(i, side, cur)}
		${chanceMeter(i.confidence)}
	</button></li>`;
}

function signalGroup(key, title, hint, rows, side, cur, ruleNames) {
	if (!rows.length) return "";
	const open = expandedGroups.has(key);
	const shown = open ? rows : rows.slice(0, GROUP_LIMIT);
	return `<section class="sig-group sig-${key}">
		<header><h3>${title} <span class="count">${rows.length}</span></h3><p class="muted small">${hint}</p></header>
		<ul class="sig-list">${shown.map((i) => signalRow(i, side, cur, ruleNames)).join("")}</ul>
		${rows.length > GROUP_LIMIT && !open ? `<button type="button" class="link more" data-expand="${key}">Show ${rows.length - GROUP_LIMIT} more</button>` : ""}
	</section>`;
}

function signalsSkeleton() {
	return `<div class="sig-skel" aria-hidden="true">${'<div class="skeleton"></div>'.repeat(3)}</div>`;
}

function renderSignals(data) {
	const side = state.signalSide;
	const { ideas, rules, markets, market } = data;
	const cur = currency();
	const word = side === "BUY" ? "buy" : "sell";
	const ruleNames = new Map((rules.all ?? []).map((r) => [r.id, r.name]));
	const bySide = (s) => ideas.filter((i) => i.call.side === s);
	const mine = bySide(side);
	$("#count-buy").textContent = bySide("BUY").length || "";
	$("#count-sell").textContent = bySide("SELL").length || "";

	const records = (markets?.length ? markets : [market]).map((m) => recordRow(m[side])).filter(Boolean);
	$("#signals-record").innerHTML = records.join("");

	const backed = mine.filter((i) => i.evidence === "backed");
	const others = mine.filter((i) => i.evidence !== "backed");
	let html = "";
	if (state.market && !state.market.count) html = emptyMarket();
	else if (!mine.length) {
		const other = bySide(side === "BUY" ? "SELL" : "BUY").length;
		html = `<div class="sig-empty">
			<b>No fresh ${word} signal in this market right now</b>
			<p class="muted small">A signal appears when a stock's latest session triggers the rule. The list refreshes after every market sync.</p>
			${other ? `<button type="button" class="btn" data-switch-side="${side === "BUY" ? "SELL" : "BUY"}">See the ${other} ${side === "BUY" ? "sell" : "buy"} signal${other === 1 ? "" : "s"}</button>` : ""}
		</div>`;
	} else {
		if (!backed.length) {
			html += `<p class="sig-flag">None of these ${word} signals has a track record that beats chance yet, so treat them as ideas to research, not recommendations.</p>`;
		}
		html += signalGroup(
			"backed",
			"Backed by evidence",
			"The rule beats a random entry and this stock has the record to show it.",
			backed,
			side,
			cur,
			ruleNames,
		);
		html += signalGroup(
			"others",
			backed.length ? "Thin or unproven record" : "Ideas to research",
			"Too few past signals, or no better than a random entry. Information, not an edge.",
			others,
			side,
			cur,
			ruleNames,
		);
	}
	$("#signals").innerHTML = html;
	$("#signals-note").innerHTML = mine.length
		? `Bar = estimated chance the signal ${side === "BUY" ? "makes money" : "is followed by a fall"} within ${rules.horizon} sessions after ~${rules.costPct}% trading costs; the tick marks what a random entry achieves. Based on past results, not a forecast. <a href="/track-record?market=${state.exchange.toLowerCase()}" target="_blank" rel="noopener">Live track record</a>.`
		: "";
}

/** Both sides, asked for separately so the server's limit applies to each (a combined list could cut one side). */
async function fetchSignals(exchange) {
	const [buy, sell] = await Promise.all(
		["BUY", "SELL"].map((side) => api(`/api/signals?exchange=${exchange}&side=${side}&limit=100`)),
	);
	const data = { ...buy, ideas: [...buy.ideas, ...sell.ideas] };
	signalCache.set(exchange, { at: Date.now(), data });
	return data;
}

async function loadSignals() {
	const exchange = state.exchange;
	const hit = signalCache.get(exchange);
	if (hit) renderSignals(hit.data);
	else $("#signals").innerHTML = signalsSkeleton();
	if (hit && Date.now() - hit.at < SIGNAL_FRESH_MS) return;
	const data = await fetchSignals(exchange);
	if (state.exchange === exchange) renderSignals(data);
}

/** Warm a market's signals when the pointer or focus reaches its tab, so the switch itself is instant. */
function prefetchSignals(exchange) {
	const hit = signalCache.get(exchange);
	if (exchange !== state.exchange && (!hit || Date.now() - hit.at > SIGNAL_FRESH_MS)) {
		fetchSignals(exchange).catch(() => undefined);
	}
}

const EDGE_LABELS = {
	proven: ["Proven edge", "up"],
	fading: ["Edge fading", "warn"],
	promising: ["Promising, not proven", "warn"],
	suspended: ["Edge suspended", "down"],
	unproven: ["No proven edge", "down"],
};

/** Whether the market's rule beats a random entry for this side, kept up to date by the app's edge check. */
function edgeLine(edge) {
	if (!edge) return "";
	const [label, cls] = EDGE_LABELS[edge.status] ?? EDGE_LABELS.unproven;
	return `<b class="${cls}">${label}.</b> ${esc(edge.note)}`;
}

/** How the rule did over the history held here, next to a random entry, in one honest sentence. */
function historyLine(m) {
	if (!m?.trades) return "";
	const what = m.side === "BUY" ? "made money" : "were followed by a fall";
	const random = `a random ${m.side === "BUY" ? "entry" : "exit"} (${m.baseRate}%)`;
	const verdict = {
		better: `<b class="up">better than ${random}</b>, by more than luck would explain.`,
		worse: `<b class="down">worse than ${random}</b>, so treat these as ideas to research, not recommendations.`,
		unclear: `<b class="down">not clearly better than ${random}</b>, so treat these as ideas to research, not recommendations.`,
	}[m.verdict];
	return `Over the history held here, ${m.trades} past ${m.side} signals across ${m.symbols} ${isCrypto() ? "coins" : "stocks"} ${what} after costs ${m.winRate}% of the time (${m.grossWinRate}% before costs): ${verdict}`;
}

/** One rule's standing: a verdict chip and the reason, with the app's own replay of it one click away. */
function recordRow(m) {
	if (!m) return "";
	const [label, cls] = EDGE_LABELS[m.edge.status] ?? EDGE_LABELS.unproven;
	const detail = historyLine(m);
	return `<div class="record ${cls}">
		<span class="verdict ${cls}">${label}</span>
		<div class="record-body">
			<b>${esc(m.rule.name)}</b>
			<p class="small">${esc(m.edge.note)}</p>
			${detail ? `<details class="record-more"><summary class="small">This rule on the history held here</summary><p class="small">${detail}</p></details>` : ""}
		</div>
	</div>`;
}

// ---------------------------------------------------------------------------
// Dividends (NGX notices, US ex-dividend dates), crypto staking, and NGX filings
// ---------------------------------------------------------------------------

/** A calendar date (YYYY-MM-DD…) as "27 Nov 2026", the same day in every time zone. */
const fmtDay = (iso) =>
	iso
		? new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString(undefined, {
				day: "numeric",
				month: "short",
				year: "numeric",
				timeZone: "UTC",
			})
		: "—";

const DIVIDEND_STATUS = { open: "buy by", qualified: "qualified", paid: "paid", unknown: "dates TBA" };
const US_DIVIDEND_STATUS = { open: "buy by", qualified: "went ex", paid: "paid", unknown: "dates TBA" };
const dividendStatus = (d) => (d.exchange === "US" ? US_DIVIDEND_STATUS : DIVIDEND_STATUS)[d.status];
/** "1 Dec" / "Dec 1": a date without its year, for chips. */
const fmtShortDay = (iso) => fmtDay(iso).replace(/\s*,?\s*\d{4}$/, "");
const dividendAmount = (d) => `${d.currency === "NGN" ? "₦" : "$"}${fmtPrice(d.amount)}`;

const PAYOUT_COPY = {
	NGX: {
		title: "Dividend calendar",
		intro:
			"NGX payouts you can still qualify for first, then ones waiting to be paid. Read from companies' notices to NGX.",
		foot: "Buy by = 2 trading days before the qualification date (T+2 settlement), public holidays not counted, so confirm with your broker. Yield = this payout ÷ the latest price.",
		empty: "No upcoming dividends on record right now.",
	},
	US: {
		title: "Dividend calendar",
		intro:
			"US dividends going ex soon, then ones waiting to be paid. From Nasdaq's dividend calendar, for the stocks tracked here.",
		foot: "Own the stock before its ex-dividend date to receive the dividend. Buy by = the trading day before it (US settlement is T+1), market holidays not counted, so confirm with your broker. Yield = this payout ÷ the latest price; the annual figure assumes the company keeps paying at this rate.",
		empty: "No upcoming dividends on record yet. The calendar fills in after the next market sync.",
	},
	CRYPTO: {
		title: "Staking yields",
		intro:
			"Coins don't pay dividends. The nearest thing is staking: locking a coin to help run its network and earning more of it.",
		foot: "Annual yield (APY) of the largest liquid-staking token on each network, from DefiLlama, paid in the coin itself, so it's not a gain in dollars if the price falls. Staking carries risks a dividend doesn't: smart-contract bugs, slashing and withdrawal delays. Not advice.",
		empty: "Staking yields are unavailable right now.",
	},
};

/** A calendar tile: "DEC / 3", or a label when there's no date. */
function dateTile(iso, label, tone = "") {
	if (!iso) return `<span class="date-tile ${tone}"><b>TBA</b><small>${esc(label)}</small></span>`;
	const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
	const month = d.toLocaleDateString(undefined, { month: "short", timeZone: "UTC" });
	return `<span class="date-tile ${tone}"><small>${esc(month)}</small><b>${d.getUTCDate()}</b></span>`;
}

function dividendRow(d) {
	const us = d.exchange === "US";
	const open = d.status === "open";
	const tileDate = open ? d.buyBy : (d.exDate ?? d.qualificationDate);
	const dates = us
		? `ex-date ${fmtDay(d.exDate)} · paid ${d.paymentDate ? fmtDay(d.paymentDate) : "TBA"}`
		: d.qualificationDate
			? `qualify ${fmtDay(d.qualificationDate)} · paid ${d.paymentDate ? fmtDay(d.paymentDate) : "TBA"}`
			: "dates not announced";
	const yields = [
		d.payoutYieldPct == null ? "" : `${d.payoutYieldPct}% of price`,
		d.annualYieldPct == null ? "" : `${d.annualYieldPct}% a year`,
	]
		.filter(Boolean)
		.join(" · ");
	return `<li><button type="button" data-open="${esc(d.exchange)}:${esc(d.symbol)}" title="${esc(`${d.kind} dividend of ${dividendAmount(d)} per share`)}">
		${dateTile(tileDate, open ? "buy by" : "date", open ? "open" : "")}
		<span class="sym"><span><b>${esc(d.symbol)}</b> <span class="muted small">${esc(d.kind)}</span></span><span class="name">${esc(d.name)}</span></span>
		<span class="lv"><span><b>${dividendAmount(d)}</b> <span class="muted small">${yields}</span></span><span class="muted small">${dates}</span></span>
		<span class="rate ${open ? "good" : "none"}">${open ? `buy by ${fmtShortDay(d.buyBy)}` : dividendStatus(d)}</span>
	</button></li>`;
}

function stakingRow(y) {
	return `<li><button type="button" data-open="CRYPTO:${esc(y.symbol)}" title="${esc(`${y.token} on ${y.network}, by ${y.protocol}`)}">
		<span class="date-tile coin"><b>${esc(y.symbol)}</b></span>
		<span class="sym"><span><b>${esc(y.symbol)}</b> <span class="muted small">staking</span></span><span class="name">${esc(y.token)} via ${esc(y.protocol)} · ${esc(y.network)}</span></span>
		<span class="lv"><span><b>${y.apy}%</b> <span class="muted small">a year</span></span><span class="muted small">${y.tvlUsd ? `$${fmtCompact(y.tvlUsd)} staked in ${esc(y.token)}` : ""}</span></span>
		<span class="rate ${y.apy >= 3 ? "good" : "none"}">${y.apy}% APY</span>
	</button></li>`;
}

const PAYOUT_LIMIT = 10;
let payoutsExpanded = false;

async function loadDividends() {
	const exchange = state.exchange;
	const copy = PAYOUT_COPY[exchange];
	$("#dividends-card").hidden = false;
	$("#jump-dividends").hidden = false;
	$("#dividends-title").textContent = copy.title;
	$("#dividends-intro").textContent = copy.intro;
	$("#dividends-foot").textContent = copy.foot;
	let rows;
	let count;
	if (exchange === "CRYPTO") {
		const { yields } = await api("/api/staking");
		rows = yields.map(stakingRow);
		count = yields.length ? `${yields.length} networks` : "";
	} else {
		const { events } = await api(`/api/dividends?exchange=${exchange}`);
		// Still possible to qualify first (soonest deadline first), then announced or awaiting payment.
		const order = { open: 0, unknown: 1, qualified: 2, paid: 3 };
		const list = events.filter((e) => e.status !== "paid").sort((a, b) => order[a.status] - order[b.status]);
		rows = list.map(dividendRow);
		count = list.length ? `${list.length} upcoming` : "";
	}
	if (state.exchange !== exchange) return;
	$("#dividends-count").textContent = count;
	const shown = payoutsExpanded ? rows : rows.slice(0, PAYOUT_LIMIT);
	$("#dividends").innerHTML = rows.length
		? shown.join("") +
			(rows.length > PAYOUT_LIMIT && !payoutsExpanded
				? `<li><button type="button" class="link more" data-expand-payouts>Show ${rows.length - PAYOUT_LIMIT} more</button></li>`
				: "")
		: `<li class="empty">${copy.empty}</li>`;
}

async function loadSecurityExtras(s) {
	if (s.exchange !== "NGX" && s.exchange !== "US") return;
	const ngx = s.exchange === "NGX";
	const [div, filings] = await Promise.allSettled([
		api(`/api/securities/${s.exchange}/${encodeURIComponent(s.symbol)}/dividends`),
		ngx ? api(`/api/securities/NGX/${encodeURIComponent(s.symbol)}/filings?limit=10`) : Promise.resolve([]),
	]);
	const cur = ngx ? "₦" : "$";
	const dBox = $("#d-dividends");
	if (dBox && div.status === "fulfilled") {
		const d = div.value;
		const nextLine = d.next
			? d.next.status === "open"
				? `buy by ${fmtDay(d.next.buyBy)}`
				: dividendStatus(d.next)
			: "none announced";
		dBox.innerHTML = d.history.length
			? `<div class="trade-plan">
					<div><span>Past 12 months</span><b>${d.trailingCount ? `${cur}${fmtPrice(d.trailingAmount)}` : "—"}</b><small>${d.trailingCount} payout${d.trailingCount === 1 ? "" : "s"}</small></div>
					<div><span>Trailing yield</span><b>${d.trailingYieldPct == null ? "—" : `${d.trailingYieldPct}%`}</b><small>at the latest price</small></div>
					<div><span>Next</span><b>${d.next ? dividendAmount(d.next) : "—"}</b><small>${nextLine}</small></div>
					<div><span>${ngx ? "Paid" : "Ex-date"}</span><b>${ngx ? (d.next?.paymentDate ? fmtDay(d.next.paymentDate) : "—") : d.next?.exDate ? fmtDay(d.next.exDate) : "—"}</b><small>${ngx ? (d.next?.qualificationDate ? `qualify ${fmtDay(d.next.qualificationDate)}` : "") : d.next?.paymentDate ? `paid ${fmtDay(d.next.paymentDate)}` : ""}</small></div>
				</div>
				<ul class="div-history">${d.history
					.slice(0, 6)
					.map(
						(e) =>
							`<li><span>${e.exDate ? fmtDay(e.exDate) : e.qualificationDate ? fmtDay(e.qualificationDate) : fmtDay(e.announcedAt.slice(0, 10))}</span><span>${esc(e.kind)}</span><b>${dividendAmount(e)}</b>${e.url ? `<a href="${esc(e.url)}" target="_blank" rel="noopener" class="muted small">notice</a>` : ""}</li>`,
					)
					.join("")}</ul>`
			: `<p class="muted small">${ngx ? "No dividends on record in the past year of NGX notices." : "No dividends on record for this stock in the past two years."}</p>`;
	}
	const fBox = $("#d-filings");
	if (fBox && filings.status === "fulfilled") {
		fBox.innerHTML = filings.value.length
			? `<ul class="filings">${filings.value
					.map(
						(f) => `<li data-id="${f.id}">
					<div><span class="muted small">${fmtDay(f.publishedAt.slice(0, 10))} · ${esc(f.category || f.kind)}</span>
					<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.title)}</a></div>
					<p class="small summary">${f.summary ? esc(f.summary) : ""}</p>
					${f.summary || !state.status?.features?.ai ? "" : '<button type="button" class="link small summarize">What changed? (AI)</button>'}
				</li>`,
					)
					.join("")}</ul>`
			: '<p class="muted small">No filings on record yet.</p>';
		for (const b of $$(".summarize", fBox)) {
			b.addEventListener("click", async () => {
				const li = b.closest("li");
				b.disabled = true;
				b.textContent = "Reading the filing…";
				try {
					const f = await api(`/api/filings/${li.dataset.id}/summary`, { method: "POST" });
					$(".summary", li).textContent = f.summary;
					b.remove();
				} catch (err) {
					b.disabled = false;
					b.textContent = "What changed? (AI)";
					toastError(err);
				}
			});
		}
	}
}

// ---------------------------------------------------------------------------
// Watchlist & alerts
// ---------------------------------------------------------------------------

function quotaLabel(used, limit) {
	return limit == null ? (used ? String(used) : "") : `${used} / ${limit}`;
}

async function loadWatchlist() {
	const list = await api("/api/watchlist");
	state.watchlist = list;
	$("#watch-count").textContent = quotaLabel(list.length, state.account?.limits.watchlist);
	$("#watchlist").innerHTML = list.length
		? list
				.map(
					(w) => `<li data-open="${esc(w.exchange)}:${esc(w.symbol)}" tabindex="0">
						<div class="meta"><b>${esc(w.symbol)}</b><span>${esc(w.quote?.name ?? w.exchange)}</span></div>
						${sparkSvg(w.spark)}
						<div class="right"><div>${fmtPrice(w.quote?.close)}</div>${chg(w.quote?.changePct)}</div>
						<button class="link unwatch" type="button" data-unwatch="${esc(w.exchange)}:${esc(w.symbol)}" aria-label="Remove ${esc(w.symbol)} from watchlist">✕</button>
					</li>`,
				)
				.join("")
		: '<li class="empty">Open any stock and tap ☆ to watch it.</li>';
}

async function loadAlerts() {
	const list = await api("/api/alerts");
	const active = list.filter((a) => !a.triggeredAt).length;
	$("#alert-count").textContent = quotaLabel(active, state.account?.limits.activeAlerts);
	const labels = state.status?.alertConditions ?? {};
	$("#alerts").innerHTML = list.length
		? list
				.map(
					(a) => `<li>
						<span class="grow"><b>${esc(a.symbol)}</b> <span class="muted" title="${esc(labels[a.condition] ?? "")}">${esc(a.condition)} ${a.threshold}</span>${a.note ? `<br><span class="muted small">${esc(a.note)}</span>` : ""}</span>
						${
							a.triggeredAt
								? `<button class="status fired" type="button" data-rearm-alert="${a.id}" title="Fired ${esc(fmtDate(a.triggeredAt))} at ${a.triggerValue} — click to re-arm">fired ↺</button>`
								: '<span class="status active" title="Checked after every market sync">active</span>'
						}
						<button class="link" type="button" data-delete-alert="${a.id}" aria-label="Delete alert on ${esc(a.symbol)}">✕</button>
					</li>`,
				)
				.join("")
		: '<li class="empty">No alerts yet. Get notified when a price, RSI or volume level hits.</li>';
}

// ---------------------------------------------------------------------------
// Portfolio
// ---------------------------------------------------------------------------

/** SELL on a holding = consider selling or trimming; BUY = the signal supports adding. */
/** One line setting a position's cost against the last year's range, and today's price against its high. */
function holdingHindsight(p) {
	const h = p.hindsight;
	if (!h) return "";
	const v = h.vsIdeal;
	const bits = [];
	if (p.avgCost > 0) {
		bits.push(
			v.entryAboveLowPct <= 0
				? "bought at or below the year's lowest close"
				: `bought ${v.entryAboveLowPct}% above the year's lowest close`,
		);
	}
	if (h.drawdown.currentPct >= 5) bits.push(`now ${h.drawdown.currentPct}% below its high`);
	return bits.length ? `<small class="muted block">${esc(bits.join(" · "))}</small>` : "";
}

function holdingSignal(p) {
	const g = p.signal;
	if (!g) return "";
	const rate = g.trades ? ` Past ${g.side} signals on it worked ${g.winRate}% of the time (${g.trades}).` : "";
	const what = g.side === "SELL" ? "Consider selling or trimming" : "Signal supports adding";
	const stop = g.side === "BUY" && g.stop != null ? ` Stop ${fmtPrice(g.stop)}.` : "";
	return ` <span class="signal ${g.side} small" title="${esc(`${what} (${g.strength}, ${g.date}): ${g.reason}.${stop}${rate}`)}">${g.side}</span>`;
}

async function loadPortfolio() {
	const { positions, totals } = await api("/api/portfolio");
	$("#holding-count").textContent = quotaLabel(positions.length, state.account?.limits.holdings);
	$("#portfolio-totals").innerHTML = totals
		.map(
			(t) => `<div class="pf-total">
				<span class="muted small">${esc(t.currency)} portfolio</span>
				<b>${curOf(t.currency)}${fmtPrice(t.value)}</b>
				<span class="small">Today <span class="${t.dayPnl >= 0 ? "up" : "down"}">${t.dayPnl >= 0 ? "+" : "−"}${curOf(t.currency)}${fmtPrice(Math.abs(t.dayPnl))}</span>
				· Total ${chg(t.pnlPct)}</span>
				${t.converted ? `<span class="muted small block" title="At ₦${fmtPrice(t.converted.rate)} to the dollar (${esc(t.converted.date)})">≈ ${curOf(t.converted.currency)}${fmtPrice(t.converted.value)} in ${t.converted.currency === "USD" ? "dollars" : "naira"}</span>` : ""}
				${t.drawdown && t.drawdown.currentPct >= 5 ? `<span class="muted small block" title="Today's holdings valued at each past close over the last year">${t.drawdown.currentPct}% below its 1-year high · worst fall ${t.drawdown.maxPct}%</span>` : ""}
			</div>`,
		)
		.join("");
	$("#portfolio").innerHTML = positions.length
		? positions
				.map(
					(p) => `<li data-open="${esc(p.exchange)}:${esc(p.symbol)}" tabindex="0">
						<div class="meta"><b>${esc(p.symbol)}${holdingSignal(p)}</b><span>${p.quantity} × ${curOf(p.currency)}${fmtPrice(p.avgCost)}</span>${holdingHindsight(p)}</div>
						<div class="right"><div>${curOf(p.currency)}${fmtPrice(p.value ?? p.cost)}</div>${chg(p.pnlPct)}</div>
						<button class="link" type="button" data-remove-holding="${p.id}" aria-label="Remove ${esc(p.symbol)} from portfolio">✕</button>
					</li>`,
				)
				.join("")
		: '<li class="empty">Track what you own: add a position below to see live value and P&amp;L.</li>';
}

// ---------------------------------------------------------------------------
// Ask
// ---------------------------------------------------------------------------

const SUGGESTIONS = {
	NGX: ["Which stocks have buy signals?", "How did banks do today?", "Which sectors are leading?"],
	US: ["Which stocks have buy signals?", "How is big tech trading?", "Which stocks are oversold?"],
	CRYPTO: ["Which coins have buy signals?", "How is Bitcoin trending?", "Is Ethereum overbought?"],
};

function renderSuggestions() {
	$("#suggestions").innerHTML = SUGGESTIONS[state.exchange]
		.map((s) => `<button type="button" class="chip">${esc(s)}</button>`)
		.join("");
}

function renderAskQuota() {
	const el = $("#ask-quota");
	const limit = state.account?.limits.aiQuestionsPerDay;
	if (!el) return;
	if (limit == null) {
		el.textContent = "";
		return;
	}
	const left = Math.max(0, limit - state.account.usage.aiQuestionsToday);
	el.textContent = `${left} of ${limit} questions left today`;
	el.classList.toggle("down", left === 0);
}

async function ask(question) {
	const form = $("#ask-form");
	form.question.value = question;
	const out = $("#answer");
	const button = $("button[type=submit]", form);
	button.disabled = true;
	out.innerHTML =
		'<div class="skeleton" style="width:90%"></div><div class="skeleton" style="width:75%"></div><div class="skeleton" style="width:60%"></div>';
	try {
		const a = await api("/api/ask", { method: "POST", body: { question, exchange: state.exchange } });
		const text = esc(a.answer)
			.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
			.replace(/\[(\d+)\]/g, '<span class="cite">[$1]</span>');
		out.innerHTML = `<div class="text">${text}</div>
			${a.sources.length ? `<details><summary>${a.sources.length} source${a.sources.length > 1 ? "s" : ""}</summary><ol>${a.sources.map((s) => `<li>${esc(s.title)} <span class="muted">— ${esc(s.source)}</span></li>`).join("")}</ol></details>` : ""}
			<p class="muted small" style="margin-top:8px">${esc(a.model)} · information only, not investment advice</p>`;
	} catch (err) {
		out.innerHTML = `<div class="empty">${esc(err.message)}${err.code === "plan_limit" ? ' <a href="/app/settings#plan">See plans</a>' : ""}</div>`;
	} finally {
		button.disabled = false;
		refreshAccount();
	}
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function setupSearch() {
	const input = $("#search");
	const list = $("#search-results");
	const box = input.closest(".search");
	let items = [];
	let active = -1;

	const close = () => {
		list.hidden = true;
		box.setAttribute("aria-expanded", "false");
		active = -1;
	};
	const highlight = () => {
		for (const [i, li] of $$("li", list).entries()) li.setAttribute("aria-selected", String(i === active));
	};
	const choose = (i) => {
		const s = items[i];
		if (!s) return;
		close();
		input.value = "";
		openSecurity(s.exchange, s.symbol);
	};

	input.addEventListener(
		"input",
		debounce(async () => {
			const q = input.value.trim();
			if (q.length < 1) return close();
			try {
				items = await api(`/api/securities?q=${encodeURIComponent(q)}`);
			} catch {
				items = [];
			}
			list.innerHTML = items.length
				? items
						.map(
							(s, i) =>
								`<li role="option" data-i="${i}"><b>${esc(s.symbol)}</b><span>${esc(s.name)}</span><span class="muted small" style="margin-left:auto">${esc(s.exchange)}</span></li>`,
						)
						.join("")
				: '<li class="muted">No matches — try syncing first</li>';
			list.hidden = false;
			box.setAttribute("aria-expanded", "true");
			active = -1;
		}, 150),
	);
	input.addEventListener("keydown", (e) => {
		if (list.hidden) return;
		if (e.key === "ArrowDown") active = Math.min(items.length - 1, active + 1);
		else if (e.key === "ArrowUp") active = Math.max(0, active - 1);
		else if (e.key === "Enter") {
			e.preventDefault();
			return choose(active === -1 ? 0 : active);
		} else if (e.key === "Escape") return close();
		else return;
		e.preventDefault();
		highlight();
	});
	list.addEventListener("mousedown", (e) => {
		const li = e.target.closest("li[data-i]");
		if (li) choose(Number(li.dataset.i));
	});
	input.addEventListener("blur", () => setTimeout(close, 100));
	document.addEventListener("keydown", (e) => {
		if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
			e.preventDefault();
			input.focus();
		}
	});
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

async function refreshAccount() {
	try {
		state.account = await api("/api/account");
		renderAskQuota();
	} catch {
		/* keep the last known account */
	}
}

/**
 * Keeps the sticky jump bar clear of the top bar, and highlights the chip for the section being read. Sections in
 * the side column count too, but only matter when the layout stacks (their chips are hidden beside them).
 */
function setupJumpBar() {
	const topbar = $(".topbar");
	const bar = $(".jump");
	if (!topbar || !bar) return;
	const sync = () => document.documentElement.style.setProperty("--topbar-h", `${topbar.offsetHeight}px`);
	sync();
	if ("ResizeObserver" in window) new ResizeObserver(sync).observe(topbar);
	const chips = new Map($$("a[href^='#']", bar).map((a) => [a.getAttribute("href").slice(1), a]));
	const seen = new Set();
	const mark = () => {
		// The topmost section that is in view.
		const first = [...chips.keys()].find((id) => seen.has(id));
		for (const [id, a] of chips) {
			if (id === first) {
				a.setAttribute("aria-current", "true");
				a.scrollIntoView({ inline: "nearest", block: "nearest" });
			} else a.removeAttribute("aria-current");
		}
	};
	if (!("IntersectionObserver" in window)) return;
	const io = new IntersectionObserver(
		(entries) => {
			for (const e of entries) e.isIntersecting ? seen.add(e.target.id) : seen.delete(e.target.id);
			mark();
		},
		{ rootMargin: "-120px 0px -55% 0px" },
	);
	for (const id of chips.keys()) {
		const el = document.getElementById(id);
		if (el) io.observe(el);
	}
}

function loadCommunityCard() {
	mountCommunity($("#community"), { exchange: state.exchange, account: state.account });
	return loadTrending($("#trending"), state.exchange);
}

/** Every panel loads independently and at once; a slow or failing one never holds up the rest. */
/** The dollar rate, inflation and T-bill rates: what any naira saving has to beat. Same on every market tab. */
let nairaLoaded = false;
async function loadNaira() {
	if (nairaLoaded) return;
	const m = await api("/api/macro/ng");
	const card = $("#naira-card");
	if (!m.fx && !m.inflation && !m.tbills.length) return;
	nairaLoaded = true;
	card.hidden = false;
	$("#jump-naira").hidden = false;
	const bill = m.tbills.find((t) => t.tenor === 364) ?? m.tbills.at(-1);
	const tile = (label, value, note) =>
		`<div class="nr-tile"><span class="muted small">${label}</span><b>${value}</b><span class="small">${note}</span></div>`;
	$("#naira").innerHTML = [
		m.fx
			? tile(
					"Dollar",
					`₦${fmtPrice(m.fx.rate)}`,
					m.fx.nairaVsUsdPct == null
						? esc(shortDay(m.fx.date))
						: `naira <span class="${m.fx.nairaVsUsdPct >= 0 ? "up" : "down"}">${signed(m.fx.nairaVsUsdPct)}</span> vs the dollar in a year`,
				)
			: "",
		m.inflation
			? tile(
					"Inflation",
					`${m.inflation.pct}%`,
					`a year, ${new Date(`${m.inflation.month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" })}${m.inflation.yearAgo == null ? "" : ` · ${m.inflation.yearAgo}% a year earlier`}`,
				)
			: "",
		bill
			? tile(
					`${bill.tenor}-day T-bill`,
					`${bill.yieldPct}%`,
					`a year, risk-free · ${bill.rate}% discount, ${esc(shortDay(bill.date))}`,
				)
			: "",
	].join("");
	const h = m.hurdle;
	$("#naira-foot").innerHTML =
		h.inflationPct != null || h.tbillPct != null
			? `In naira, a holding has to make <b>${h.inflationPct ?? "—"}%</b> a year to keep its buying power and <b>${h.tbillPct ?? "—"}%</b> to beat a one-year T-bill. Each stock's panel shows how it did against both.`
			: "";
}

async function refreshAll() {
	// Only the core panels toast when they fail; a flaky secondary feed (news, staking, a Yahoo call) just leaves its
	// own panel as it was, the same as before the loaders ran in parallel.
	const core = Promise.allSettled([loadMarket(), loadWatchlist(), loadAlerts(), loadPortfolio()]);
	const secondary = Promise.allSettled([
		loadScreen(),
		loadSignals(),
		loadDividends(),
		loadHistory(),
		loadHindsightScan(),
		loadNaira(),
		loadNewsCard(state),
		loadCommunityCard(),
	]);
	const failed = (await core).find((r) => r.status === "rejected");
	await secondary;
	if (failed && failed.reason.status !== 401) toastError(failed.reason);
}

const PAGE_TITLES = { NGX: "Nigerian Exchange", US: "US markets", CRYPTO: "Crypto" };

/** Blank the panels that belong to one market, so the previous market's rows never sit under the new heading. */
function resetPanels() {
	const rows = (n) => `<div class="skeleton-rows" aria-hidden="true">${'<div class="skeleton"></div>'.repeat(n)}</div>`;
	$("#movers").className = "movers";
	$("#movers").innerHTML = `<li style="grid-column:1/-1">${rows(3)}</li>`;
	$("#signals-record").innerHTML = "";
	$("#signals").innerHTML = signalsSkeleton();
	$("#dividends").innerHTML = `<li>${rows(3)}</li>`;
	$("#news").innerHTML = rows(4);
	$("#session").textContent = "";
}

function renderStatus() {
	const s = state.status;
	const pill = $("#ai-pill");
	pill.textContent = s.features.ai ? "AI on" : "AI off";
	pill.classList.toggle("on", Boolean(s.features.ai));
	pill.title = s.features.ai
		? `${s.features.ai.chatModel}${s.features.search ? " + research library" : ""}`
		: "AI answers aren't enabled on this server yet";
	const channels = state.account.notifications.activeChannels;
	$("#channels").innerHTML = channels.length
		? `→ ${esc(channels.join(", "))}`
		: '<a href="/app/settings#notifications">set up delivery</a>';
	$('#alert-form [name="condition"]').innerHTML = Object.entries(s.alertConditions)
		.map(([k, label]) => `<option value="${esc(k)}" title="${esc(label)}">${esc(k)}</option>`)
		.join("");
	$("#sync").hidden = state.account.user.role !== "admin";
}

function selectTab(selector, isSelected) {
	for (const el of $$(selector)) el.setAttribute("aria-selected", String(isSelected(el)));
}

function setExchange(exchange) {
	state.exchange = exchange;
	store.set("nvest.exchange", exchange);
	selectTab("[data-exchange]", (b) => b.dataset.exchange === exchange);
	$('#screen-form [name="sector"]').value = "";
	payoutsExpanded = false;
	expandedGroups.clear();
	state.market = null;
	$("#page-title").textContent = PAGE_TITLES[exchange] ?? exchange;
	resetPanels();
	renderSuggestions();
	refreshAll();
}

// Price-history backfill (admins): coverage, a background job and a progress bar.
let historyTimer = null;

async function loadHistory() {
	const card = $("#history-card");
	card.hidden = state.account?.user.role !== "admin";
	if (card.hidden) return;
	clearTimeout(historyTimer);
	const { coverage: c, job } = await api(`/api/admin/history?exchange=${state.exchange}`);
	const mine = job.exchange === state.exchange;
	const running = mine && (job.state === "running" || job.state === "stopping");
	$("#history-text").innerHTML =
		c.total === 0
			? `No ${esc(state.exchange)} stocks yet. Run <b>Sync</b> first.`
			: c.thin === 0
				? `All <b>${c.total}</b> ${esc(state.exchange)} ${state.exchange === "CRYPTO" ? "coins" : "stocks"} have enough history.`
				: `<b>${c.ready}</b> of <b>${c.total}</b> ${state.exchange === "CRYPTO" ? "coins" : `${esc(state.exchange)} stocks`} have enough history; <b>${c.thin}</b> don't (${c.due} not yet tried today).`;
	$("#history-bar").hidden = !running;
	if (running) $("#history-bar i").style.width = `${job.total ? Math.round((job.attempted / job.total) * 100) : 0}%`;
	$("#history-msg").textContent = running
		? `${job.state === "stopping" ? "Stopping…" : "Working…"} ${job.attempted} of ${job.total} tried, ${job.loaded} loaded.`
		: mine && job.message
			? job.message
			: "";
	$("#history-go").hidden = running;
	$("#history-go").disabled = c.due === 0;
	// Everything left failed recently (e.g. the source was unreachable): offer to try again right now.
	$("#history-retry").hidden = running || c.thin === 0 || c.due > 0;
	$("#history-stop").hidden = !running || job.state === "stopping";
	if (running) {
		historyTimer = setTimeout(() => loadHistory().catch(() => undefined), 3000);
	} else if (mine && job.state !== "idle" && state.historyJob !== job.startedAt) {
		// A run just finished: refresh what depends on history.
		state.historyJob = job.startedAt;
		refreshAll();
	}
}

async function startBackfill(force = false) {
	try {
		await api("/api/admin/history/backfill", { method: "POST", body: { exchange: state.exchange, force } });
		state.historyJob = null;
		await loadHistory();
	} catch (err) {
		toastError(err);
	}
}

async function stopBackfill() {
	try {
		await api("/api/admin/history/stop", { method: "POST" });
		await loadHistory();
	} catch (err) {
		toastError(err);
	}
}

async function syncNow(btn) {
	btn.disabled = true;
	btn.classList.add("spinning");
	$("span", btn).textContent = "Syncing…";
	try {
		const r = await api("/api/admin/sync", { method: "POST", body: { exchange: "all" } });
		signalCache.clear();
		const summary = r.results.map((x) => `${x.exchange} ${x.bars}`).join(" · ");
		toast(`Synced ${summary}${r.triggered ? ` · ${r.triggered} alert(s) fired` : ""}`);
		for (const err of r.errors) toast(`${err.exchange}: ${err.error}`, "error");
		await refreshAll();
	} catch (err) {
		toastError(err);
	} finally {
		btn.disabled = false;
		btn.classList.remove("spinning");
		$("span", btn).textContent = "Sync";
	}
}

function wireEvents() {
	for (const b of $$("[data-exchange]")) {
		b.addEventListener("click", () => setExchange(b.dataset.exchange));
		for (const ev of ["pointerenter", "focus"]) b.addEventListener(ev, () => prefetchSignals(b.dataset.exchange));
	}
	for (const b of $$("[data-movers]")) {
		b.addEventListener("click", () => {
			state.movers = b.dataset.movers;
			selectTab("[data-movers]", (x) => x === b);
			renderMovers();
		});
	}

	for (const b of $$("[data-news-scope]")) {
		b.addEventListener("click", () => {
			state.newsScope = b.dataset.newsScope;
			loadNewsCard(state).catch(toastError);
		});
	}

	// Inline remove buttons sit inside clickable rows, so handle them first.
	document.addEventListener(
		"click",
		async (e) => {
			const unwatch = e.target.closest("[data-unwatch]")?.dataset.unwatch;
			const holding = e.target.closest("[data-remove-holding]")?.dataset.removeHolding;
			if (!unwatch && !holding) return;
			e.stopPropagation();
			try {
				if (unwatch) {
					const [ex, sym] = unwatch.split(":");
					await api(`/api/watchlist/${ex}/${encodeURIComponent(sym)}`, { method: "DELETE" });
					loadWatchlist();
				} else if (confirm("Remove this position from your portfolio?")) {
					await api(`/api/portfolio/${holding}`, { method: "DELETE" });
					loadPortfolio();
				}
			} catch (err) {
				toastError(err);
			}
		},
		true,
	);

	$("#portfolio-form").addEventListener("submit", async (e) => {
		e.preventDefault();
		const f = e.target;
		try {
			await api("/api/portfolio", {
				method: "POST",
				body: {
					symbol: f.symbol.value.trim(),
					exchange: f.dataset.exchange || undefined,
					quantity: Number(f.quantity.value),
					avgCost: Number(f.avgCost.value),
				},
			});
			f.reset();
			delete f.dataset.exchange;
			toast("Position saved");
			loadPortfolio();
		} catch (err) {
			toastError(err);
		}
	});

	// Any element with data-open="EXCHANGE:SYMBOL" opens the detail drawer.
	document.addEventListener("click", (e) => {
		const target = e.target.closest("[data-open]");
		if (target) {
			const [exchange, symbol] = target.dataset.open.split(":");
			openSecurity(exchange, symbol);
		}
		if (e.target.closest("[data-close]")) closeDrawer();
	});
	document.addEventListener("keydown", (e) => {
		if (e.key === "Escape" && !$("#drawer").hidden) closeDrawer();
		if (e.key === "Enter" && e.target.matches("tr[data-open], li[data-open]")) e.target.click();
	});

	const screenForm = $("#screen-form");
	screenForm.addEventListener(
		"input",
		debounce(() => loadScreen().catch(toastError), 250),
	);
	screenForm.addEventListener("submit", (e) => e.preventDefault());

	$("#ask-form").addEventListener("submit", (e) => {
		e.preventDefault();
		const q = e.target.question.value.trim();
		if (q) ask(q);
	});
	$("#ask-form").question.addEventListener("keydown", (e) => {
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("#ask-form").requestSubmit();
	});
	$("#suggestions").addEventListener("click", (e) => {
		if (e.target.matches(".chip")) ask(e.target.textContent);
	});

	$("#alert-form").addEventListener("submit", async (e) => {
		e.preventDefault();
		const f = e.target;
		try {
			await api("/api/alerts", {
				method: "POST",
				body: {
					symbol: f.symbol.value.trim(),
					exchange: f.dataset.exchange || undefined,
					condition: f.condition.value,
					threshold: Number(f.threshold.value),
				},
			});
			f.reset();
			delete f.dataset.exchange;
			toast("Alert created — it's checked after every market sync (every few minutes while the market is open).");
			loadAlerts();
		} catch (err) {
			toastError(err);
		}
	});
	$("#alerts").addEventListener("click", async (e) => {
		const del = e.target.closest("[data-delete-alert]")?.dataset.deleteAlert;
		const rearm = e.target.closest("[data-rearm-alert]")?.dataset.rearmAlert;
		try {
			if (del) await api(`/api/alerts/${del}`, { method: "DELETE" });
			else if (rearm) {
				await api(`/api/alerts/${rearm}/rearm`, { method: "POST" });
				toast("Alert re-armed");
			} else return;
		} catch (err) {
			toastError(err);
		}
		loadAlerts();
	});

	$("#sync").addEventListener("click", (e) => syncNow(e.currentTarget));
	$("#history-go").addEventListener("click", () => startBackfill(false));
	$("#history-retry").addEventListener("click", () => startBackfill(true));
	$("#history-stop").addEventListener("click", stopBackfill);

	const setSide = (side) => {
		state.signalSide = side;
		selectTab("[data-side]", (x) => x.dataset.side === side);
		const hit = signalCache.get(state.exchange);
		if (hit) renderSignals(hit.data);
		else loadSignals().catch(toastError);
	};
	for (const b of $$("[data-side]")) b.addEventListener("click", () => setSide(b.dataset.side));
	$("#signals").addEventListener("click", (e) => {
		const group = e.target.closest("[data-expand]")?.dataset.expand;
		const side = e.target.closest("[data-switch-side]")?.dataset.switchSide;
		if (group) {
			expandedGroups.add(group);
			const hit = signalCache.get(state.exchange);
			if (hit) renderSignals(hit.data);
			else loadSignals().catch(toastError);
		} else if (side) setSide(side);
	});
	$("#dividends").addEventListener("click", (e) => {
		if (!e.target.closest("[data-expand-payouts]")) return;
		payoutsExpanded = true;
		loadDividends().catch(toastError);
	});

	for (const el of $("#scan-form").elements) el.addEventListener("change", () => loadHindsightScan());

	// Signal alerts take a minimum past success rate instead of a price.
	const alertForm = $("#alert-form");
	alertForm.condition.addEventListener("change", () => {
		const signal = alertForm.condition.value.startsWith("signal-");
		const extreme = alertForm.condition.value === "new-low" || alertForm.condition.value === "new-high";
		alertForm.threshold.placeholder = signal ? "Min success % (0 = any)" : extreme ? "Sessions, e.g. 60" : "Value";
		alertForm.threshold.min = signal ? "0" : extreme ? "5" : "";
		alertForm.threshold.max = signal ? "100" : extreme ? "500" : "";
		alertForm.threshold.step = extreme ? "1" : "any";
		if (signal && alertForm.threshold.value === "") alertForm.threshold.value = "0";
		if (extreme && alertForm.threshold.value === "") alertForm.threshold.value = "60";
	});

	// Keep prices current while the tab is visible (the server re-syncs every few minutes in trading hours).
	setInterval(() => {
		if (document.visibilityState !== "visible" || !state.account) return;
		Promise.allSettled([loadMarket(), loadWatchlist(), loadPortfolio(), loadSignals()]);
	}, 120_000);
}

async function init() {
	setupTheme($("#theme"));
	setupSearch();
	wireEvents();

	try {
		[state.status, state.account] = await Promise.all([api("/api/status"), api("/api/account")]);
	} catch (err) {
		if (err.status !== 401) toastError(err);
		return;
	}
	state.exchange ??= state.account.user.defaultExchange;
	setupUserMenu(state.account, { mode: state.status.mode });
	showVerifyBanner(state.account);
	renderStatus();
	setupJumpBar();
	renderAskQuota();
	renderSuggestions();
	selectTab("[data-exchange]", (b) => b.dataset.exchange === state.exchange);
	$("#page-title").textContent = PAGE_TITLES[state.exchange] ?? state.exchange;
	await refreshAll();

	if (new URLSearchParams(location.search).get("welcome") === "1") {
		toast(`Welcome, ${state.account.user.name.split(" ")[0]}! Open any stock to see its full report.`);
		history.replaceState(null, "", location.pathname + location.hash);
	}
	const openFromHash = () => {
		const deepLink = /^#(NGX|US|CRYPTO):([\w.-]+)$/.exec(location.hash);
		if (deepLink) openSecurity(deepLink[1], deepLink[2]);
	};
	openFromHash();
	// A shared link opened in a tab already on the dashboard only changes the hash.
	window.addEventListener("hashchange", openFromHash);
}

init();
