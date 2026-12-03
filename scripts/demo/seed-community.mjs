// Adds a few fictional members' posts to the demo database so the Community card shows a conversation.
//   (after `nvest users create tunde.a@nvestpadi.test --name "Tunde Adeyemi" --password 'DemoPass123!'` etc.)
const B = process.env.BASE ?? "http://localhost:3312";
const PASSWORD = "DemoPass123!";

async function as(email) {
	const r = await fetch(`${B}/api/auth/login`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: B },
		body: JSON.stringify({ email, password: PASSWORD }),
	});
	const cookie = r.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	return async (path, body) => {
		const x = await fetch(B + path, {
			method: "POST",
			headers: { "content-type": "application/json", cookie, origin: B },
			body: JSON.stringify(body),
		});
		return [x.status, await x.json().catch(() => ({}))];
	};
}

const tunde = await as("tunde.a@nvestpadi.test");
const chi = await as("chiamaka.e@nvestpadi.test");
const sam = await as("sam.k@nvestpadi.test");
const posts = [
	[
		tunde,
		{
			exchange: "US",
			symbol: "NVDA",
			stance: "bullish",
			body: "Dividend is tiny but the ex-date is Dec 2, so I checked the buy-by date before adding. Sizing it at 1% risk with the stop the app suggested.",
		},
	],
	[
		chi,
		{
			exchange: "US",
			symbol: "AMD",
			stance: "bullish",
			body: "Up 8% on the day, but I am waiting for a close above the 20-day average before I add anything.",
		},
	],
	[
		sam,
		{
			exchange: "US",
			symbol: "AAPL",
			stance: "neutral",
			body: "Breakout signal says 'no proven edge' for this rule, so I am treating it as a prompt to read the chart, not a reason to buy.",
		},
	],
	[
		chi,
		{
			exchange: "CRYPTO",
			symbol: "SOL",
			stance: "bullish",
			body: "Staking at 4.7% is nice, but it is paid in SOL, so it only helps if the price holds. Sizing small.",
		},
	],
	[
		tunde,
		{
			exchange: "NGX",
			symbol: "ZENITHBANK",
			stance: "bullish",
			body: "Naira reality card is a good reminder: a holding has to beat 14% inflation just to stand still.",
		},
	],
];
for (const [who, p] of posts) {
	const [status, r] = await who("/api/community/posts", p);
	console.log(p.symbol, status, r.error ?? r.id ?? "");
}
