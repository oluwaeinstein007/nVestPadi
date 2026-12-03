// Minimal Chrome DevTools driver: open(), then goto/eval/click/shot. Collects JS exceptions and console errors.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function open({ base = "http://localhost:3311", w = 1440, h = 900, theme = "light", scale = 1 } = {}) {
	const port = 9300 + Math.floor(Math.random() * 600);
	const prof = `/tmp/claude-1000/chrome-prof-${port}`;
	mkdirSync(prof, { recursive: true });
	const chrome = spawn(
		"/usr/bin/google-chrome-stable",
		[
			"--headless=new",
			`--remote-debugging-port=${port}`,
			"--no-sandbox",
			"--hide-scrollbars",
			`--user-data-dir=${prof}`,
			"about:blank",
		],
		{ stdio: "ignore" },
	);
	let ws;
	let id = 0;
	const pending = new Map();
	const errors = [];
	for (let i = 0; i < 60 && !ws; i++) {
		try {
			const t = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
			const pg = t.find((x) => x.type === "page");
			if (pg) {
				const s = new WebSocket(pg.webSocketDebuggerUrl);
				await new Promise((r, j) => {
					s.onopen = r;
					s.onerror = j;
				});
				ws = s;
			}
		} catch {}
		if (!ws) await sleep(200);
	}
	if (!ws) throw new Error("chrome did not start");
	ws.onmessage = (m) => {
		const d = JSON.parse(m.data);
		if (d.id && pending.has(d.id)) {
			pending.get(d.id)(d);
			pending.delete(d.id);
		} else if (d.method === "Runtime.exceptionThrown") {
			errors.push(
				`exception: ${d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text}`.slice(
					0,
					400,
				),
			);
		} else if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") {
			errors.push(`console.error: ${d.params.args.map((a) => a.value ?? a.description).join(" ")}`.slice(0, 400));
		} else if (d.method === "Log.entryAdded" && d.params.entry.level === "error") {
			errors.push(`log: ${d.params.entry.text} ${d.params.entry.url ?? ""}`.slice(0, 300));
		}
	};
	const send = (method, params = {}) =>
		new Promise((r) => {
			const i = ++id;
			pending.set(i, r);
			ws.send(JSON.stringify({ id: i, method, params }));
		});
	await send("Runtime.enable");
	await send("Log.enable");
	await send("Network.enable");
	await send("Page.enable");
	const size = async (width, height) => {
		await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: width < 600 });
	};
	await size(w, h);
	await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });

	const evaluate = async (expression) => {
		const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.result?.exceptionDetails) throw new Error(`eval: ${JSON.stringify(r.result.exceptionDetails).slice(0, 500)}`);
		return r.result?.result?.value;
	};
	const api = {
		send,
		errors,
		size,
		eval: evaluate,
		sleep,
		async theme(t) {
			await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: t }] });
			await evaluate(
				`try{localStorage.setItem('nvest.theme','${t}')}catch{}; document.documentElement.dataset.theme='${t}'; 1`,
			);
		},
		async goto(path, wait = 2500) {
			await send("Page.navigate", { url: base + path });
			await sleep(wait);
		},
		async login(email, password) {
			await api.goto("/login", 1200);
			const r = await evaluate(
				`fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:${JSON.stringify(email)},password:${JSON.stringify(password)}})}).then(r=>r.status)`,
			);
			if (r !== 200) throw new Error(`login ${r}`);
		},
		async waitFor(sel, ms = 15000) {
			const t0 = Date.now();
			while (Date.now() - t0 < ms) {
				if (await evaluate(`!!document.querySelector(${JSON.stringify(sel)})`)) return true;
				await sleep(200);
			}
			throw new Error(`timeout waiting for ${sel}`);
		},
		async click(sel, wait = 800) {
			const ok = await evaluate(
				`(()=>{const e=document.querySelector(${JSON.stringify(sel)}); if(!e) return false; e.scrollIntoView({block:'center'}); e.click(); return true})()`,
			);
			if (!ok) throw new Error(`no element ${sel}`);
			await sleep(wait);
		},
		async text(sel) {
			return evaluate(`(document.querySelector(${JSON.stringify(sel)})||{}).innerText`);
		},
		/** Screenshot: whole viewport, full page, or one element (selector) with padding. */
		async shot(out, { full = false, sel = null, pad = 0, format = "png", quality, rect = null } = {}) {
			let params = { format };
			if (rect) params = { format, captureBeyondViewport: true, clip: { ...rect, scale: 1 } };
			if (full) {
				const m = await send("Page.getLayoutMetrics");
				const cs = m.result.cssContentSize;
				params = {
					format,
					captureBeyondViewport: true,
					clip: { x: 0, y: 0, width: cs.width, height: cs.height, scale: 1 },
				};
			}
			if (sel) {
				const b = JSON.parse(
					await evaluate(
						`(()=>{const e=document.querySelector(${JSON.stringify(sel)});const b=e.getBoundingClientRect();return JSON.stringify({x:b.x+scrollX,y:b.y+scrollY,width:b.width,height:b.height})})()`,
					),
				);
				params = {
					format,
					captureBeyondViewport: true,
					clip: {
						x: Math.max(0, b.x - pad),
						y: Math.max(0, b.y - pad),
						width: b.width + pad * 2,
						height: b.height + pad * 2,
						scale: 1,
					},
				};
			}
			if (quality) params.quality = quality;
			const s = await send("Page.captureScreenshot", params);
			writeFileSync(out, Buffer.from(s.result.data, "base64"));
			return out;
		},
		close() {
			try {
				ws.close();
			} catch {}
			chrome.kill();
		},
	};
	return api;
}
