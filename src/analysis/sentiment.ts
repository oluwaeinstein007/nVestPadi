/**
 * A rough, word-based reading of how a headline sounds: -1 (bad news) to +1 (good news).
 *
 * It is deliberately simple and fully offline: a hand-written finance word list, a few phrases that flip a word's
 * meaning ("dividend cut"), and negation ("fails to rise"). It reads wording, not facts, so it misses sarcasm and
 * context. Nothing here claims it predicts prices; whether news tone has any bearing on how signals turn out is
 * measured separately from live results (see `analysis/factors.ts`).
 */

/** Phrases first: they win over the single words inside them. */
const PHRASES: [string, number][] = [
	["profit warning", -2],
	["profit taking", -1],
	["profit-taking", -1],
	["dividend cut", -2],
	["cuts dividend", -2],
	["cut dividend", -2],
	["skips dividend", -2],
	["passes on dividend", -2],
	["no dividend", -2],
	["record high", 2],
	["all-time high", 2],
	["record profit", 2],
	["record revenue", 2],
	["record loss", -2],
	["record low", -2],
	["beats estimates", 2],
	["beats expectations", 2],
	["tops estimates", 2],
	["misses estimates", -2],
	["misses expectations", -2],
	["falls short", -1],
	["short of expectations", -1],
	["loss-making", -2],
	["rating upgrade", 2],
	["rating downgrade", -2],
	["share buyback", 1],
	["stock split", 1],
	["rights issue", -1],
	["going concern", -2],
	["capital raise", -1],
	["cash crunch", -2],
	["market share gain", 1],
	["market share loss", -1],
	["delisted from", -2],
	["wins approval", 2],
	["receives approval", 2],
	["secures approval", 2],
	["trading halt", -1],
	["debt restructuring", -1],
	["swings to profit", 2],
	["swings to loss", -2],
	["returns to profit", 2],
];

const WORDS: Record<string, number> = {
	// good
	surge: 2,
	surges: 2,
	surged: 2,
	soar: 2,
	soars: 2,
	soared: 2,
	jump: 2,
	jumps: 2,
	jumped: 2,
	rally: 2,
	rallies: 2,
	rallied: 2,
	skyrocket: 2,
	skyrockets: 2,
	boom: 2,
	booming: 2,
	breakthrough: 2,
	outperform: 2,
	outperforms: 2,
	upgrade: 2,
	upgrades: 2,
	upgraded: 2,
	bullish: 2,
	windfall: 2,
	bonus: 1,
	dividend: 1,
	dividends: 1,
	payout: 1,
	rise: 1,
	rises: 1,
	rose: 1,
	gain: 1,
	gains: 1,
	gained: 1,
	grow: 1,
	grows: 1,
	grew: 1,
	growth: 1,
	increase: 1,
	increases: 1,
	increased: 1,
	higher: 1,
	climb: 1,
	climbs: 1,
	climbed: 1,
	profit: 1,
	profits: 1,
	profitable: 1,
	profitability: 1,
	strong: 1,
	stronger: 1,
	strength: 1,
	rebound: 1,
	rebounds: 1,
	recover: 1,
	recovers: 1,
	recovery: 1,
	expand: 1,
	expands: 1,
	expansion: 1,
	win: 1,
	wins: 1,
	won: 1,
	deal: 1,
	partnership: 1,
	acquires: 1,
	acquisition: 1,
	buyback: 1,
	approval: 1,
	approved: 1,
	approves: 1,
	record: 1,
	improve: 1,
	improves: 1,
	improved: 1,
	improvement: 1,
	optimism: 1,
	optimistic: 1,
	positive: 1,
	beat: 1,
	beats: 1,
	boost: 1,
	boosts: 1,
	launch: 1,
	launches: 1,
	adoption: 1,
	// bad
	plunge: -2,
	plunges: -2,
	plunged: -2,
	crash: -2,
	crashes: -2,
	crashed: -2,
	collapse: -2,
	collapses: -2,
	collapsed: -2,
	slump: -2,
	slumps: -2,
	slumped: -2,
	tumble: -2,
	tumbles: -2,
	tumbled: -2,
	fraud: -2,
	scandal: -2,
	default: -2,
	defaults: -2,
	bankrupt: -2,
	bankruptcy: -2,
	insolvent: -2,
	insolvency: -2,
	delist: -2,
	delisting: -2,
	sanction: -2,
	sanctions: -2,
	sanctioned: -2,
	fined: -2,
	fines: -2,
	probe: -2,
	probes: -2,
	investigation: -2,
	investigates: -2,
	lawsuit: -2,
	sued: -2,
	hack: -2,
	hacked: -2,
	breach: -2,
	exploit: -2,
	downgrade: -2,
	downgrades: -2,
	downgraded: -2,
	bearish: -2,
	loss: -2,
	losses: -2,
	suspend: -1,
	suspends: -1,
	suspended: -1,
	suspension: -1,
	ban: -1,
	bans: -1,
	banned: -1,
	fall: -1,
	falls: -1,
	fell: -1,
	drop: -1,
	drops: -1,
	dropped: -1,
	decline: -1,
	declines: -1,
	declined: -1,
	dip: -1,
	dips: -1,
	slide: -1,
	slides: -1,
	slid: -1,
	weak: -1,
	weaker: -1,
	weakness: -1,
	miss: -1,
	misses: -1,
	missed: -1,
	cut: -1,
	cuts: -1,
	lower: -1,
	decrease: -1,
	decreases: -1,
	warn: -1,
	warns: -1,
	warning: -1,
	concern: -1,
	concerns: -1,
	risk: -1,
	risks: -1,
	debt: -1,
	shortfall: -1,
	layoff: -1,
	layoffs: -1,
	recall: -1,
	delay: -1,
	delays: -1,
	delayed: -1,
	pressure: -1,
	pressures: -1,
	drag: -1,
	volatile: -1,
	uncertainty: -1,
	uncertain: -1,
	negative: -1,
	worst: -1,
	crisis: -1,
	shortage: -1,
	outage: -1,
	dispute: -1,
	penalty: -1,
	penalties: -1,
	liquidation: -2,
	rout: -2,
	selloff: -1,
	"sell-off": -1,
};

const NEGATORS = new Set(["not", "no", "never", "without", "fails", "failed", "unable", "isn't", "wasn't", "won't"]);
/** A negator flips a word's meaning if it comes within this many words before it. */
const NEGATION_REACH = 3;
const TITLE_WEIGHT = 1.5;

const clean = (s: string) => s.toLowerCase().replace(/[’‘]/g, "'");
const tokens = (s: string) => clean(s).match(/[a-z][a-z'-]*/g) ?? [];

/** Sum of word and phrase weights in `text`, before squashing. */
function rawScore(text: string): number {
	let t = ` ${clean(text).replace(/\s+/g, " ")} `;
	let sum = 0;
	for (const [phrase, weight] of PHRASES) {
		let at = t.indexOf(phrase);
		while (at >= 0) {
			sum += weight;
			// Blank the phrase out so its words aren't counted again.
			t = `${t.slice(0, at)}${" ".repeat(phrase.length)}${t.slice(at + phrase.length)}`;
			at = t.indexOf(phrase, at + phrase.length);
		}
	}
	const words = tokens(t);
	words.forEach((w, i) => {
		const weight = WORDS[w];
		if (weight === undefined) return;
		const negated = words.slice(Math.max(0, i - NEGATION_REACH), i).some((p) => NEGATORS.has(p));
		sum += negated ? -weight : weight;
	});
	return sum;
}

export type Tone = "positive" | "negative" | "neutral";

/** Tone of one story, from its headline (weighted up) and the snippet under it. -1 to +1, 2 decimals. */
export function scoreText(title: string, snippet = ""): number {
	const raw = rawScore(title) * TITLE_WEIGHT + rawScore(snippet.slice(0, 400)) * 0.5;
	return Math.round(Math.tanh(raw / 2.5) * 100) / 100;
}

/** How far from zero a score has to be to call it positive or negative. */
export const TONE_THRESHOLD = 0.2;

export function toneOf(score: number): Tone {
	return score >= TONE_THRESHOLD ? "positive" : score <= -TONE_THRESHOLD ? "negative" : "neutral";
}
