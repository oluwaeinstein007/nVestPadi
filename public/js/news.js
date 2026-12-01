// Market news: story lists and the tone read from each headline's wording.
import { $, $$, api, esc, fmtDate, toastError } from "./core.js";

export const TONE_THRESHOLD = 0.2;

export function toneClass(score) {
	return score >= TONE_THRESHOLD ? "up" : score <= -TONE_THRESHOLD ? "down" : "flat";
}

const TONE_WORD = { up: "Good news", down: "Bad news", flat: "Neutral" };

/** "2h ago", "yesterday", or a date for older stories. */
export function ago(value) {
	const t = Date.parse(/Z|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
	if (Number.isNaN(t)) return "";
	const mins = Math.max(0, Math.round((Date.now() - t) / 60_000));
	if (mins < 60) return `${Math.max(1, mins)}m ago`;
	if (mins < 60 * 24) return `${Math.round(mins / 60)}h ago`;
	if (mins < 60 * 48) return "yesterday";
	return fmtDate(value, false);
}

/** One story. Links go to the publisher; tickers open the stock. */
export function newsItem(n, { symbols = true } = {}) {
	const cls = toneClass(n.sentiment);
	const tickers =
		symbols && n.symbols.length
			? `<span class="news-syms">${n.symbols
					.slice(0, 3)
					.map(
						(s) =>
							`<button type="button" class="chip" data-open="${esc(s.exchange)}:${esc(s.symbol)}">${esc(s.symbol)}</button>`,
					)
					.join("")}</span>`
			: "";
	return `<li class="news-item">
		<span class="tone ${cls}" title="${TONE_WORD[cls]}: a rough reading of the headline's wording (${n.sentiment > 0 ? "+" : ""}${n.sentiment}), not advice" aria-label="${TONE_WORD[cls]}"></span>
		<div>
			<a href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a>
			<div class="muted small">${esc(n.source)} · ${esc(ago(n.publishedAt))} ${tickers}</div>
		</div>
	</li>`;
}

export function newsList(items, options) {
	return items.length
		? `<ul class="news-list">${items.map((n) => newsItem(n, options)).join("")}</ul>`
		: '<p class="muted small">No recent headlines yet. News is collected every 20 minutes while the server runs.</p>';
}

/** The dashboard's news card: the market's stories, or only those about your watchlist and portfolio. */
export async function loadNewsCard(state) {
	const box = $("#news");
	if (!box) return;
	const card = $("#news-card");
	card.hidden = state.status?.features?.news === false;
	if (card.hidden) return;
	const scope = state.newsScope ?? "all";
	for (const b of $$("[data-news-scope]")) b.setAttribute("aria-selected", String(b.dataset.newsScope === scope));
	const { items } = await api(`/api/news?market=${state.exchange}&scope=${scope}&limit=12`);
	box.innerHTML = items.length
		? newsList(items)
		: `<p class="muted small">${scope === "mine" ? "No recent stories about your watchlist or portfolio yet." : "No recent headlines yet. News is collected every 20 minutes while the server runs."}</p>`;
}

/** News section of a stock's drawer: tone this week, then the latest stories. */
export async function mountSecurityNews(root, exchange, symbol) {
	try {
		const { items, context } = await api(`/api/securities/${exchange}/${encodeURIComponent(symbol)}/news?limit=8`);
		const tone = {
			none: "No stories this week.",
			thin: `${context.count} story this week: too few to call a tone.`,
			positive: `${context.count} stories this week, leaning positive (${context.score > 0 ? "+" : ""}${context.score}).`,
			negative: `${context.count} stories this week, leaning negative (${context.score}).`,
			neutral: `${context.count} stories this week, mixed (${context.score > 0 ? "+" : ""}${context.score}).`,
		}[context.tone];
		root.innerHTML = `<p class="small">${esc(tone)}</p>${newsList(items, { symbols: false })}
			<p class="muted small">Headlines and links come from the publishers. The dot is a rough reading of the wording; whether news tone helps predict anything is <a href="/track-record" target="_blank" rel="noopener">tested against live results</a>.</p>`;
	} catch (err) {
		root.innerHTML = `<p class="muted small">${esc(err.message)}</p>`;
		if (err.status !== 404) toastError(err);
	}
}
