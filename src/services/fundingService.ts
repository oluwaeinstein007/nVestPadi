/**
 * Keeps crypto futures funding up to date for the coins the app tracks (the crypto signal rule needs about six months
 * of it). Each sync fetches what's missing since the newest stored day; the first fetch for a coin goes back
 * `BACKFILL_DAYS` to cover the price history signals are replayed on.
 */
import { HttpError } from "../lib/http.js";
import { errorMessage, logger } from "../lib/logger.js";
import { isoDate, mapLimit } from "../lib/util.js";
import { fetchDailyFunding } from "../markets/binance.js";
import type { Database } from "../storage/database.js";

/** Two years of history plus the six-month window the first signals are ranked against. */
const BACKFILL_DAYS = 730 + 200;

export type FundingFetcher = (coin: string, since: string, now?: Date) => Promise<Map<string, number> | null>;

export interface FundingSyncResult {
	coins: number;
	/** Days of funding stored this run. */
	days: number;
	/** Coins without a Binance perpetual. */
	unlisted: string[];
	/** Set when the source refused or failed; the run stops early. */
	error: string | null;
}

export class FundingService {
	/** Coins Binance has no perpetual for, so they aren't asked about again until restart. */
	private readonly unlisted = new Set<string>();

	constructor(
		private readonly db: Database,
		private readonly fetch: FundingFetcher = fetchDailyFunding,
	) {}

	async sync(now = new Date()): Promise<FundingSyncResult> {
		const coins = (await this.db.market.latestQuotes("CRYPTO"))
			.map((q) => q.symbol)
			.filter((c) => !this.unlisted.has(c));
		const latest = await this.db.events.latestDates("CRYPTO", "funding");
		const today = isoDate(now);
		const backfillFrom = isoDate(new Date(now.getTime() - BACKFILL_DAYS * 86_400_000));
		const result: FundingSyncResult = { coins: 0, days: 0, unlisted: [], error: null };
		let refused = false;
		await mapLimit(coins, 3, async (coin) => {
			if (refused) return;
			const last = latest.get(coin);
			// Yesterday is the newest complete day; nothing to fetch once it's stored.
			if (last && last >= isoDate(new Date(now.getTime() - 86_400_000))) return;
			const since = last ? isoDate(new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000)) : backfillFrom;
			try {
				const daily = await this.fetch(coin, since, now);
				if (daily === null) {
					this.unlisted.add(coin);
					result.unlisted.push(coin);
					return;
				}
				const rows = [...daily].filter(([d]) => d < today);
				await this.db.events.upsert(
					rows.map(([date, value]) => ({ exchange: "CRYPTO", symbol: coin, kind: "funding", date, value })),
				);
				result.coins++;
				result.days += rows.length;
			} catch (err) {
				// 451/403: the futures API refuses this server's country. No point asking for every coin.
				if (err instanceof HttpError && (err.status === 451 || err.status === 403)) refused = true;
				result.error ??= errorMessage(err);
			}
		});
		if (result.error) logger.warn("crypto funding sync incomplete", { error: result.error });
		return result;
	}
}
