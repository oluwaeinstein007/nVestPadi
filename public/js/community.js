// Community: per-stock discussion. Everything a member writes is shown as text (escaped), never as HTML.
import { $, $$, api, esc, initials, toast, toastError } from "./core.js";
import { ago } from "./news.js";

const STANCE = {
	bullish: { label: "Bullish", icon: "▲", cls: "up" },
	bearish: { label: "Bearish", icon: "▼", cls: "down" },
	neutral: { label: "Neutral", icon: "●", cls: "flat" },
};
const POST_MAX = 1000;
const COMMENT_MAX = 500;

/** Escaped text with line breaks, links and $TICKERS made readable. */
function body(text) {
	return esc(text)
		.replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)\]])/g, (u) => {
			return `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow ugc">${u.length > 48 ? `${u.slice(0, 45)}…` : u}</a>`;
		})
		.replace(/(^|\s)\$([A-Za-z][A-Za-z0-9-]{1,11})\b/g, '$1<b class="cashtag">$$$2</b>')
		.replace(/\n/g, "<br>");
}

function moodBar(mood) {
	if (!mood.total) return "";
	const called = mood.bullish + mood.bearish;
	const pct = mood.bullishPct;
	return `<div class="mood" title="${mood.bullish} bullish, ${mood.bearish} bearish, ${mood.neutral} neutral posts in the last 30 days">
		<span>Member mood (30 days)</span>
		${
			called
				? `<div class="mood-bar" aria-hidden="true"><i style="width:${pct}%"></i></div><b>${pct}% bullish</b><span class="muted small">of ${called} who took a side</span>`
				: '<span class="muted small">no one has taken a side yet</span>'
		}
	</div>`;
}

function postHtml(p, { showSymbol }) {
	const st = STANCE[p.stance];
	return `<li class="post" data-post="${p.id}">
		<span class="avatar-sm ${st.cls}" aria-hidden="true">${esc(initials(p.author))}</span>
		<div class="post-main">
			<div class="post-head">
				<b>${esc(p.author)}</b>
				<span class="stance ${st.cls}">${st.icon} ${st.label}</span>
				${showSymbol ? `<button type="button" class="chip" data-open="${esc(p.exchange)}:${esc(p.symbol)}">${esc(p.symbol)}</button>` : ""}
				<span class="muted small">${esc(ago(p.createdAt))}</span>
			</div>
			<p class="post-body">${body(p.body)}</p>
			<div class="post-actions">
				<button type="button" class="link small" data-like aria-pressed="${p.liked}">${p.liked ? "♥" : "♡"} <span>${p.likes}</span></button>
				<button type="button" class="link small" data-comments>💬 <span>${p.comments}</span></button>
				${p.mine ? '<button type="button" class="link small" data-delete>Delete</button>' : '<button type="button" class="link small" data-report>Report</button>'}
			</div>
			<div class="comments" hidden></div>
		</div>
	</li>`;
}

function commentHtml(c) {
	return `<li data-comment="${c.id}"><b>${esc(c.author)}</b> <span class="muted small">${esc(ago(c.createdAt))}</span>
		${c.hidden ? '<span class="muted small">(hidden, under review)</span>' : ""}
		<p>${body(c.body)}</p>
		<span class="post-actions">${c.mine ? '<button type="button" class="link small" data-delete-comment>Delete</button>' : '<button type="button" class="link small" data-report-comment>Report</button>'}</span>
	</li>`;
}

/**
 * Mount a discussion into `root`.
 * - `symbol` set: one stock's discussion (used in the stock drawer), posts go to that stock.
 * - `symbol` null: the market's feed, with a ticker field to say which stock a post is about.
 */
export function mountCommunity(host, { exchange, symbol = null, account }) {
	// A fresh element each time, so remounting (e.g. switching market) never stacks listeners.
	const root = document.createElement("div");
	host.replaceChildren(root);
	const isAdmin = account.user.role === "admin";
	let next = null;
	root.innerHTML = `
		<div data-mood></div>
		<form class="composer" autocomplete="off">
			${symbol ? "" : `<input name="symbol" placeholder="Ticker, e.g. ${exchange === "NGX" ? "GTCO" : exchange === "US" ? "AAPL" : "BTC"}" aria-label="Stock the post is about" maxlength="24" required />`}
			<textarea name="body" rows="2" maxlength="${POST_MAX}" placeholder="${symbol ? `What do you think about ${esc(symbol)}?` : "Share a thought on a stock…"}" aria-label="Your post" required></textarea>
			<div class="composer-row">
				<div class="stance-pick" role="radiogroup" aria-label="Your view">
					${Object.entries(STANCE)
						.map(
							([k, s]) =>
								`<label class="stance ${s.cls}"><input type="radio" name="stance" value="${k}" ${k === "neutral" ? "checked" : ""} />${s.icon} ${s.label}</label>`,
						)
						.join("")}
				</div>
				<span class="muted small" data-count>0/${POST_MAX}</span>
				<button class="btn btn-primary" type="submit">Post</button>
			</div>
		</form>
		<div data-sort class="tabs" role="tablist" aria-label="Order">
			<button role="tab" type="button" data-sort-by="recent" aria-selected="true">Latest</button>
			<button role="tab" type="button" data-sort-by="top" aria-selected="false">Top this week</button>
		</div>
		<ul class="posts" data-posts></ul>
		<button type="button" class="link more" data-more hidden>Show older posts</button>
		<p class="muted small">Opinions from other members, not advice or research. Don't share personal or account details. <b>Report</b> anything abusive or promotional: a few reports hide it for review.</p>
		${isAdmin ? '<details class="how" data-review><summary>Review queue</summary><div data-queue></div></details>' : ""}`;

	const list = $("[data-posts]", root);
	const form = $("form", root);
	let sort = "recent";
	const showSymbol = !symbol;

	const query = (before) => {
		const q = new URLSearchParams({ exchange, sort, limit: "15" });
		if (symbol) q.set("symbol", symbol);
		if (before) q.set("before", before);
		return `/api/community/feed?${q}`;
	};

	async function load(more = false) {
		try {
			const d = await api(query(more ? next : null));
			if (symbol && !more) $("[data-mood]", root).innerHTML = moodBar(d.mood);
			const html = d.posts.map((p) => postHtml(p, { showSymbol })).join("");
			if (more) list.insertAdjacentHTML("beforeend", html);
			else
				list.innerHTML =
					html ||
					`<li class="empty">${symbol ? `No one has posted about ${esc(symbol)} yet. Start the conversation.` : "No posts yet in this market. Start the conversation."}</li>`;
			next = d.next;
			$("[data-more]", root).hidden = !next;
		} catch (err) {
			list.innerHTML = `<li class="empty">${esc(err.message)}</li>`;
		}
	}

	$("[data-more]", root).addEventListener("click", () => load(true));
	for (const b of $$("[data-sort-by]", root))
		b.addEventListener("click", () => {
			sort = b.dataset.sortBy;
			for (const x of $$("[data-sort-by]", root)) x.setAttribute("aria-selected", String(x === b));
			load();
		});

	const counter = $("[data-count]", root);
	form.body.addEventListener("input", () => {
		counter.textContent = `${[...form.body.value].length}/${POST_MAX}`;
	});
	form.addEventListener("submit", async (e) => {
		e.preventDefault();
		const btn = $("button[type=submit]", form);
		btn.disabled = true;
		try {
			await api("/api/community/posts", {
				method: "POST",
				body: {
					exchange,
					symbol: symbol ?? form.symbol.value.trim(),
					stance: form.stance.value,
					body: form.body.value,
				},
			});
			form.body.value = "";
			counter.textContent = `0/${POST_MAX}`;
			toast("Posted.");
			await load();
		} catch (err) {
			toastError(err);
		} finally {
			btn.disabled = false;
		}
	});

	async function openComments(li) {
		const box = $(".comments", li);
		if (!box.hidden) {
			box.hidden = true;
			return;
		}
		box.hidden = false;
		const id = li.dataset.post;
		const render = async () => {
			const { comments } = await api(`/api/community/posts/${id}`);
			box.innerHTML = `<ul>${comments.map(commentHtml).join("")}</ul>
				<form class="comment-form"><input name="body" maxlength="${COMMENT_MAX}" placeholder="Add a comment…" aria-label="Your comment" required /><button class="btn" type="submit">Reply</button></form>`;
			$("[data-comments] span", li).textContent = comments.filter((c) => !c.hidden).length;
			$(".comment-form", box).addEventListener("submit", async (e) => {
				e.preventDefault();
				try {
					await api(`/api/community/posts/${id}/comments`, { method: "POST", body: { body: e.target.body.value } });
					await render();
				} catch (err) {
					toastError(err);
				}
			});
		};
		await render().catch(toastError);
	}

	root.addEventListener("click", async (e) => {
		const t = e.target;
		const li = t.closest("[data-post]");
		try {
			if (t.closest("[data-comments]")) await openComments(li);
			else if (t.closest("[data-like]")) {
				const btn = t.closest("[data-like]");
				const on = btn.getAttribute("aria-pressed") !== "true";
				const r = await api(`/api/community/posts/${li.dataset.post}/like`, { method: on ? "PUT" : "DELETE" });
				btn.setAttribute("aria-pressed", String(r.liked));
				btn.innerHTML = `${r.liked ? "♥" : "♡"} <span>${r.likes}</span>`;
			} else if (t.closest("[data-delete]")) {
				if (!confirm("Delete this post and its comments?")) return;
				await api(`/api/community/posts/${li.dataset.post}`, { method: "DELETE" });
				await load();
			} else if (t.closest("[data-report]")) {
				const reason = prompt("What's wrong with this post? (optional)") ?? null;
				if (reason === null) return;
				await api(`/api/community/posts/${li.dataset.post}/report`, { method: "POST", body: { reason } });
				toast("Thanks, we'll take a look.");
			} else if (t.closest("[data-delete-comment]")) {
				await api(`/api/community/comments/${t.closest("[data-comment]").dataset.comment}`, { method: "DELETE" });
				await openComments(li);
				await openComments(li);
			} else if (t.closest("[data-report-comment]")) {
				const reason = prompt("What's wrong with this comment? (optional)") ?? null;
				if (reason === null) return;
				await api(`/api/community/comments/${t.closest("[data-comment]").dataset.comment}/report`, {
					method: "POST",
					body: { reason },
				});
				toast("Thanks, we'll take a look.");
			}
		} catch (err) {
			toastError(err);
		}
	});

	if (isAdmin) {
		const queue = $("[data-queue]", root);
		const loadQueue = async () => {
			const items = await api("/api/admin/community/reports");
			queue.innerHTML = items.length
				? `<ul class="queue">${items
						.map(
							(i) => `<li data-kind="${i.kind}" data-id="${i.id}">
					<div class="muted small">${i.kind} on ${esc(i.symbol)} by ${esc(i.authorName)} · ${i.reports} report${i.reports === 1 ? "" : "s"}${i.hidden ? " · hidden" : ""}${i.reasons.length ? ` · “${esc(i.reasons.join("”, “"))}”` : ""}</div>
					<p>${body(i.body)}</p>
					<button class="btn" type="button" data-decide="keep">Keep</button> <button class="btn" type="button" data-decide="remove">Remove</button>
				</li>`,
						)
						.join("")}</ul>`
				: '<p class="muted small">Nothing reported.</p>';
		};
		$("[data-review]", root).addEventListener("toggle", (e) => e.target.open && loadQueue().catch(toastError));
		queue.addEventListener("click", async (e) => {
			const decide = e.target.closest("[data-decide]")?.dataset.decide;
			if (!decide) return;
			const li = e.target.closest("li");
			try {
				await api(`/api/admin/community/${li.dataset.kind}/${li.dataset.id}/review`, {
					method: "POST",
					body: { decision: decide },
				});
				await loadQueue();
				await load();
			} catch (err) {
				toastError(err);
			}
		});
	}

	load();
	return { reload: load };
}

/** Trending stocks chips above the market feed. */
export async function loadTrending(box, exchange) {
	try {
		const t = await api(`/api/community/trending?exchange=${exchange}`);
		box.innerHTML = t.length
			? `<span class="muted small">Talked about this week:</span> ${t
					.map(
						(x) =>
							`<button type="button" class="chip" data-open="${esc(x.exchange)}:${esc(x.symbol)}" title="${x.posts} posts, ${x.comments} comments">${esc(x.symbol)} <small>${x.posts + x.comments}</small></button>`,
					)
					.join("")}`
			: "";
	} catch {
		box.innerHTML = "";
	}
}
