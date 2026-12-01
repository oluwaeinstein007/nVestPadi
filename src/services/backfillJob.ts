/**
 * Admin-triggered history backfill that runs in the background and reports progress, so the dashboard can show a bar
 * instead of holding one request open for the many minutes a market takes (history is fetched one stock at a time).
 *
 * It works through the stocks with too little history in small batches. If several batches in a row load nothing
 * the data source is probably unreachable from this server, so it stops and says so. Stocks that failed recently
 * are skipped unless the run is forced ("retry all"), which tries every stock with thin history once.
 */
import { ConflictError } from "../lib/errors.js";
import { errorMessage, logger } from "../lib/logger.js";
import type { Exchange } from "../markets/types.js";

export interface HistoryCoverage {
	exchange: Exchange;
	/** Securities listed. */
	total: number;
	/** Those with enough stored history for indicators and signals. */
	ready: number;
	/** Those without. */
	thin: number;
	/** Of the thin ones, how many haven't been tried today. */
	due: number;
}

export interface BackfillSource {
	coverage(exchange: Exchange): Promise<HistoryCoverage>;
	backfillBatch(
		exchange: Exchange,
		options: { limit: number; force?: boolean; skip?: Set<string> },
	): Promise<{ tried: string[]; loaded: number }>;
}

export type BackfillState = "idle" | "running" | "stopping" | "done" | "stopped" | "failed";

export interface BackfillStatus {
	state: BackfillState;
	exchange: Exchange | null;
	/** Stocks to work through when it started. */
	total: number;
	/** Of those, how many have been tried so far. */
	attempted: number;
	/** Stocks that now have history because of this run. */
	loaded: number;
	message: string | null;
	startedAt: string | null;
	finishedAt: string | null;
}

const BATCH = 10;
/** Consecutive batches that load nothing before giving up. */
const MAX_EMPTY_BATCHES = 3;

export class BackfillJob {
	private status: BackfillStatus = idle();
	private stopRequested = false;

	constructor(private readonly source: BackfillSource) {}

	current(): BackfillStatus {
		return { ...this.status };
	}

	get running(): boolean {
		return this.status.state === "running" || this.status.state === "stopping";
	}

	/** Start in the background. Resolves once started (or immediately if there's nothing to do). */
	async start(exchange: Exchange, options: { force?: boolean } = {}): Promise<BackfillStatus> {
		if (this.running) throw new ConflictError(`A ${this.status.exchange} backfill is already running.`);
		const before = await this.source.coverage(exchange);
		const now = new Date().toISOString();
		this.stopRequested = false;
		this.status = {
			state: "running",
			exchange,
			total: options.force ? before.thin : before.due,
			attempted: 0,
			loaded: 0,
			message: null,
			startedAt: now,
			finishedAt: null,
		};
		if (this.status.total === 0) {
			return this.finish(
				"done",
				before.thin === 0
					? "Every stock already has enough history."
					: `${before.thin} stock(s) still have thin history but failed recently. Use "Retry all" to try them again now.`,
			);
		}
		void this.run(exchange, Boolean(options.force));
		return this.current();
	}

	stop(): BackfillStatus {
		if (this.status.state === "running") {
			this.stopRequested = true;
			this.status.state = "stopping";
		}
		return this.current();
	}

	private async run(exchange: Exchange, force: boolean) {
		let empty = 0;
		const skip = new Set<string>();
		try {
			while (!this.stopRequested) {
				const { tried, loaded } = await this.source.backfillBatch(exchange, { limit: BATCH, force, skip });
				this.status.loaded += loaded;
				this.status.attempted = skip.size;
				if (tried.length === 0) break;
				empty = loaded === 0 ? empty + 1 : 0;
				if (empty >= MAX_EMPTY_BATCHES) {
					this.finish(
						"failed",
						'No history could be fetched, so the data source may be unreachable from this server. The stocks tried will be retried automatically within 30 minutes, or use "Retry all" from a network that can reach it.',
					);
					return;
				}
			}
			this.finish(
				this.stopRequested ? "stopped" : "done",
				`Loaded history for ${this.status.loaded} of ${this.status.attempted} stocks tried.`,
			);
		} catch (err) {
			logger.error("history backfill failed", { exchange, error: errorMessage(err) });
			this.finish("failed", `The backfill stopped after an error: ${errorMessage(err)}`);
		}
	}

	private finish(state: BackfillState, message: string): BackfillStatus {
		this.status = { ...this.status, state, message, finishedAt: new Date().toISOString() };
		return this.current();
	}
}

function idle(): BackfillStatus {
	return {
		state: "idle",
		exchange: null,
		total: 0,
		attempted: 0,
		loaded: 0,
		message: null,
		startedAt: null,
		finishedAt: null,
	};
}
