// Walks the new-user journey against a CLOUD-mode demo server (open sign-up with terms acceptance) and writes
//   24-sign-up, 25-onboarding-market, 26-onboarding-watchlist, 27-onboarding-alerts  (1440x900 at 2x)
//   THEME=light|dark  BASE=http://localhost:3313  node scripts/demo/screenshots-signup.mjs
// Run it against a throwaway database copy: it creates the account Ada Okafor (ada@nvestpadi.test) there.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "./cdp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "screenshots");
const THEME = process.env.THEME === "dark" ? "dark" : "light";
const OUT = THEME === "dark" ? join(ROOT, "dark") : ROOT;
const BASE = process.env.BASE ?? "http://localhost:3313";
const EXCHANGE = process.env.EXCHANGE ?? "US";
const PICKS = (process.env.PICKS ?? "NVDA,AAPL,MSFT,AMD,AMZN").split(",");
mkdirSync(OUT, { recursive: true });

const b = await open({ base: BASE, w: 1440, h: 900, theme: THEME, scale: 2 });
await b.send("Page.addScriptToEvaluateOnNewDocument", {
	source: `try{localStorage.setItem('nvest.theme','${THEME}')}catch{}`,
});
const type = (name, value) =>
	b.eval(`(()=>{const i=document.querySelector('form [name="${name}"]');
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(value)});
		i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);

await b.goto("/signup", 2500);
await b.waitFor("form");
await type("name", "Ada Okafor");
await type("email", "ada@nvestpadi.test");
await type("password", "DemoPass123!");
await b.eval("document.querySelector('[name=acceptTerms]').click(); 1");
await b.sleep(500);
await b.shot(`${OUT}/24-sign-up.png`);
console.log("saved 24-sign-up");

// The onboarding steps are short: capture the logo, progress bar and card, not a mostly empty page.
const crop = async (name) => {
	const r = JSON.parse(
		await b.eval(`(()=>{const A=document.querySelector('.auth-top').getBoundingClientRect(),Z=document.querySelector('.onboard-card').getBoundingClientRect();
			return JSON.stringify({x:A.x,y:0,width:Math.max(A.width,Z.width),height:Z.bottom})})()`),
	);
	await b.shot(`${OUT}/${name}.png`, { rect: { x: r.x - 56, y: 0, width: r.width + 112, height: r.height + 64 } });
	console.log("saved", name);
};

await b.eval("document.querySelector('form button[type=submit]').click(); 1");
await b.waitFor("#onboard", 15000);
await b.sleep(1500);
await b.eval(`document.querySelector('input[name=exchange][value=${EXCHANGE}]').click(); 1`);
await b.sleep(500);
await crop("25-onboarding-market");

await b.click("#next", 1500);
await b.waitFor("#picks .pick");
for (const s of PICKS) await b.eval(`document.querySelector('#picks .pick[data-key$=":${s}"]')?.click(); 1`);
await b.sleep(500);
console.log("picked", await b.eval("document.querySelectorAll('#picks .pick[aria-pressed=true]').length"));
await crop("26-onboarding-watchlist");

await b.click("#next", 1200);
await b.sleep(800);
await crop("27-onboarding-alerts");

if (b.errors.length) console.log(`JS errors:\n  ${[...new Set(b.errors)].join("\n  ")}`);
b.close();
