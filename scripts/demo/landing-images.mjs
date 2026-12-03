// Re-renders the product pictures on the landing page (public/img/*.webp) from the demo database.
//   node scripts/demo/landing-images.mjs     (needs the demo server on BASE, like screenshots.mjs)
// The dashboard is 1440x1240; the stock panel is the 640px-wide drawer, 880 tall. Both themes.
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "./cdp.mjs";

const IMG = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "public", "img");
const BASE = process.env.BASE ?? "http://localhost:3312";
const PANEL = process.env.PANEL ?? "AMD";
const HIDE = "#history-card,#ask-card{display:none!important}";

const toWebp = (png, webp) =>
	execFileSync("python3", [
		"-c",
		"import sys;from PIL import Image;Image.open(sys.argv[1]).convert('RGB').save(sys.argv[2],'WEBP',quality=88,method=6)",
		png,
		webp,
	]);

for (const theme of ["light", "dark"]) {
	const b = await open({ base: BASE, w: 1440, h: 1240, theme, scale: 1 });
	await b.send("Page.addScriptToEvaluateOnNewDocument", {
		source: `try{localStorage.setItem('nvest.theme','${theme}');localStorage.setItem('nvest.exchange','US');localStorage.setItem('nvest.chartBest','true');localStorage.setItem('nvest.chartLow','true')}catch{};
		addEventListener('DOMContentLoaded',()=>{const s=document.createElement('style');s.textContent=${JSON.stringify(HIDE)};document.head.append(s)})`,
	});
	await b.login("demo@nvestpadi.test", "DemoPass123!");
	await b.goto("/app", 7000);
	for (let i = 0; i < 40 && (await b.eval("document.querySelectorAll('.skeleton,.sig-skel').length")); i++)
		await b.sleep(250);
	await b.sleep(800);
	await b.shot(`${IMG}/dashboard-${theme}.png`);
	toWebp(`${IMG}/dashboard-${theme}.png`, `${IMG}/dashboard-${theme}.webp`);

	await b.goto(`/app#US:${PANEL}`, 3000);
	await b.waitFor("#drawer-body .hs-table");
	await b.sleep(2000);
	const r = JSON.parse(
		await b.eval(
			`(()=>{const r=document.querySelector('#drawer-body').parentElement.getBoundingClientRect();return JSON.stringify({x:r.x,y:0,width:r.width,height:880})})()`,
		),
	);
	await b.shot(`${IMG}/detail-${theme}.png`, { rect: { ...r, x: 1440 - r.width } });
	toWebp(`${IMG}/detail-${theme}.png`, `${IMG}/detail-${theme}.webp`);
	b.close();
	console.log("done", theme, r);
}
execFileSync("sh", ["-c", `rm -f "${IMG}"/*.png`]);
