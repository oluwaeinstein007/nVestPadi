// Walks the product against the demo database and writes numbered screenshots (1440x900 at 2x, phones 390x844 at 3x).
//   THEME=light node scripts/demo/screenshots.mjs   -> docs/screenshots/NN-name.png
//   THEME=dark  node scripts/demo/screenshots.mjs   -> docs/screenshots/dark/NN-name.png
// Needs a running server on BASE with the demo account (see docs/screenshots/README.md). ONLY=a,b limits to shots whose names contain a or b.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "./cdp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "screenshots");
const THEME = process.env.THEME === "dark" ? "dark" : "light";
const OUT = THEME === "dark" ? join(ROOT, "dark") : ROOT;
const BASE = process.env.BASE ?? "http://localhost:3312";
const ONLY = process.env.ONLY;
mkdirSync(OUT, { recursive: true });

// Operator-only cards that say nothing to a prospective user: the price-history backfill and the (AI-off) ask box.
// The stock used for the panel shots: a household name with a long history and no named insiders in its signal text.
const PANEL = process.env.PANEL ?? "AMD";
const HIDE =
	"#history-card,#ask-card{display:none!important}.col-side{position:static!important;max-height:none!important;overflow:visible!important}";

const b = await open({ base: BASE, w: 1440, h: 900, theme: THEME, scale: 2 });
await b.send("Page.addScriptToEvaluateOnNewDocument", {
	source: `try{localStorage.setItem('nvest.theme','${THEME}')}catch{};
	addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(HIDE)};document.head.append(s)})`,
});

const ready = async (extra = 900) => {
	for (let i = 0; i < 60; i++) {
		if (!(await b.eval("document.querySelectorAll('.skeleton,.sig-skel').length"))) break;
		await b.sleep(250);
	}
	await b.sleep(extra);
};
const market = async (ex, hash = "") => {
	await b.eval(`localStorage.setItem('nvest.exchange','${ex}'); 1`);
	await b.goto(`/app${hash}`, 2500);
	await ready();
};
const rectOf = async (a, z = a) =>
	JSON.parse(
		await b.eval(`(()=>{const A=document.querySelector(${JSON.stringify(a)}).getBoundingClientRect(),Z=document.querySelector(${JSON.stringify(z)}).getBoundingClientRect();
			return JSON.stringify({x:A.x+scrollX,y:A.y+scrollY,width:Math.max(A.right,Z.right)-A.x,height:Z.bottom-A.y})})()`),
	);
/** Capture one element (or from `a` down to `z`), capped to `maxH` CSS px, with a little air around it. */
const snap = async (name, { a, z, maxH = 1100, pad = 14, view = false } = {}) => {
	if (ONLY && !ONLY.split(",").some((o) => name.includes(o))) return;
	const file = `${OUT}/${name}.png`;
	if (view || !a) await b.shot(file);
	else {
		const r = await rectOf(a, z);
		const x = Math.max(0, r.x - pad);
		const y = Math.max(0, r.y - pad);
		await b.shot(file, {
			rect: { x, y, width: Math.min(r.width + pad * 2, 1440 - x), height: Math.min(r.height + pad * 2, maxH) },
		});
	}
	console.log("saved", name);
};
const scrollTo = async (sel, block = "start") => {
	await b.eval(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({block:'${block}'}); 1`);
	await b.sleep(600);
};

// ── public pages ──
await b.goto("/", 3500);
await b.eval("document.querySelectorAll('img[loading=lazy]').forEach(i=>{i.loading='eager'}); 1");
await snap("01-landing", { view: true });
await snap("02-landing-features", { a: "#features", pad: 0, maxH: 1010 });
await snap("03-pricing", { a: "#pricing", pad: 0, maxH: 1010 });

// ── the app, US first: it has the most to show ──
await b.login("demo@nvestpadi.test", "DemoPass123!");
await market("US");
await snap("04-dashboard", { view: true });
await b.click('[data-movers="heatmap"]', 700);
await b.sleep(1500);
await snap("05-movers-heatmap", { a: "#movers-card" });
await b.click('[data-movers="gainers"]', 300).catch(() => {});
await snap("06-signals", { a: "#signals-card", maxH: 1160 });

// stock panel: candlesticks with the best trade and the cheapest-so-far line
await b.eval("localStorage.setItem('nvest.chartBest','true');localStorage.setItem('nvest.chartLow','true'); 1");
await b.goto(`/app#US:${PANEL}`, 3000);
await b.waitFor("#drawer-body .hs-table");
await ready(1500);
await snap("07-stock-panel", { view: true });
await scrollTo("#drawer-body .hs-table");
await b.eval(
	"document.querySelector('#drawer-body').parentElement.scrollBy(0,-14); document.querySelector('#drawer-body').scrollBy(0,-14); 1",
);
await b.eval("(()=>{const f=document.querySelector('#vs-form'); f.entry.value='180'; f.requestSubmit(); return 1})()");
await b.sleep(1500);
await snap("08-hindsight", { view: true });
await scrollTo("#drawer-body .naira-table");
await b.eval(
	"document.querySelector('#drawer-body').parentElement.scrollBy(0,-75); document.querySelector('#drawer-body').scrollBy(0,-75); 1",
);
await b.sleep(400);
await snap("09-naira-on-a-stock", { view: true });

await market("US");
await snap("10-dividends-us", { a: "#dividends-card" });
await snap("11-news-and-community", { a: "#news-card", z: "#community-card" });
await snap("12-best-trades", { a: "#hindsight-card", maxH: 672 });
await snap("13-screener", { a: "#screener-card", maxH: 612 });
await snap("14-portfolio", { a: "#portfolio-card" });
await snap("15-watchlist-and-alerts", { a: "#watchlist-card", z: "#alerts-card", maxH: 1100 });

// ── NGX and crypto ──
await market("NGX");
await snap("16-ngx-dashboard", { view: true });
await snap("17-naira-reality", { a: "#naira-card" });
await snap("18-ngx-sectors", { a: "#sectors-card" });
await market("CRYPTO");
await snap("19-crypto-staking", { a: "#dividends-card" });

// ── the evidence, account, and phones ──
await b.goto("/app/settings", 3000);
await ready(1500);
await snap("20-settings", { view: true });

// a stock with a live BUY signal: a taller window so the price, chart and the whole signal card fit
const BUY = process.env.BUY ?? "WMT";
await b.size(1440, 1240);
await market("US");
await b.goto(`/app#US:${BUY}`, 3000);
await b.waitFor("#drawer-body .hs-table");
await ready(1500);
await snap("28-stock-buy-signal", { view: true });
await b.size(1440, 900);

await b.size(390, 844);
await b.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
await market("US");
await snap("21-mobile-dashboard", { view: true });
await scrollTo("#signals-card");
await snap("22-mobile-signals", { view: true });
await b.goto(`/app#US:${PANEL}`, 3000);
await b.waitFor("#drawer-body .hs-table");
await ready(1500);
await b.eval(
	"document.querySelector('#drawer-body').parentElement.scrollBy(0,285); document.querySelector('#drawer-body').scrollBy(0,285); 1",
);
await b.sleep(500);
await snap("23-mobile-stock-panel", { view: true });

if (b.errors.length) console.log(`JS errors:\n  ${[...new Set(b.errors)].join("\n  ")}`);
b.close();
