/**
 * PostgreSQL schema migrations, tracked in the `schema_migrations` table and applied under an advisory lock (so two
 * instances booting at once — e.g. during an overlapping deploy — can't race).
 *
 * Mirrors the SQLite schema (`sqlite.ts`) so the repositories' SQL runs unchanged on both:
 *  - timestamps are TEXT in `YYYY-MM-DD HH:MM:SS` UTC, exactly like SQLite, so they compare and sort the same way;
 *  - booleans are 0/1 INTEGERs;
 *  - SQLite's REAL becomes DOUBLE PRECISION (Postgres REAL is 4 bytes and would corrupt prices and volumes);
 *  - email uniqueness is case-insensitive through a unique index on LOWER(email).
 *
 * Append new entries; never edit an existing one. Every change here needs its SQLite twin.
 */
const NOW = "to_char(timezone('utc', now()), 'YYYY-MM-DD HH24:MI:SS')";

export const POSTGRES_MIGRATIONS: string[] = [
	// 1 — baseline, equivalent to SQLite migrations 1–3
	`
	CREATE TABLE securities (
		exchange   TEXT NOT NULL,
		symbol     TEXT NOT NULL,
		name       TEXT NOT NULL,
		sector     TEXT,
		currency   TEXT NOT NULL,
		venue      TEXT,
		industry   TEXT,
		market_cap DOUBLE PRECISION,
		source_id  TEXT,
		updated_at TEXT NOT NULL DEFAULT (${NOW}),
		PRIMARY KEY (exchange, symbol)
	);

	CREATE TABLE daily_prices (
		exchange   TEXT NOT NULL,
		symbol     TEXT NOT NULL,
		date       TEXT NOT NULL,
		open       DOUBLE PRECISION,
		high       DOUBLE PRECISION,
		low        DOUBLE PRECISION,
		close      DOUBLE PRECISION NOT NULL,
		volume     DOUBLE PRECISION,
		change     DOUBLE PRECISION,
		change_pct DOUBLE PRECISION,
		trades     INTEGER,
		value      DOUBLE PRECISION,
		PRIMARY KEY (exchange, symbol, date)
	);
	CREATE INDEX idx_prices_date ON daily_prices (exchange, date);

	CREATE TABLE indexed_chunks (
		id           TEXT PRIMARY KEY,
		kind         TEXT NOT NULL,
		source       TEXT NOT NULL,
		title        TEXT,
		content_hash TEXT NOT NULL,
		indexed_at   TEXT NOT NULL DEFAULT (${NOW})
	);
	CREATE INDEX idx_chunks_source ON indexed_chunks (source);

	CREATE TABLE users (
		id                      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		email                   TEXT NOT NULL,
		name                    TEXT NOT NULL,
		password_hash           TEXT NOT NULL,
		role                    TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
		plan                    TEXT NOT NULL DEFAULT 'free',
		plan_renews_at          TEXT,
		email_verified_at       TEXT,
		onboarded_at            TEXT,
		default_exchange        TEXT NOT NULL DEFAULT 'NGX',
		email_alerts            INTEGER NOT NULL DEFAULT 1,
		telegram_chat_id        TEXT,
		discord_webhook_url     TEXT,
		billing_customer_id     TEXT,
		billing_subscription_id TEXT,
		daily_digest            INTEGER NOT NULL DEFAULT 1,
		last_digest_on          TEXT,
		created_at              TEXT NOT NULL DEFAULT (${NOW}),
		last_login_at           TEXT
	);
	CREATE UNIQUE INDEX users_email_lower ON users (LOWER(email));

	CREATE TABLE sessions (
		id           TEXT PRIMARY KEY,
		user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		user_agent   TEXT,
		ip           TEXT,
		created_at   TEXT NOT NULL DEFAULT (${NOW}),
		last_seen_at TEXT NOT NULL DEFAULT (${NOW}),
		expires_at   TEXT NOT NULL
	);
	CREATE INDEX idx_sessions_user ON sessions (user_id);

	CREATE TABLE auth_tokens (
		id         TEXT PRIMARY KEY,
		user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		purpose    TEXT NOT NULL,
		created_at TEXT NOT NULL DEFAULT (${NOW}),
		expires_at TEXT NOT NULL
	);
	CREATE INDEX idx_auth_tokens_user ON auth_tokens (user_id, purpose);

	CREATE TABLE api_tokens (
		id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		user_id      INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		name         TEXT NOT NULL,
		token_hash   TEXT NOT NULL UNIQUE,
		prefix       TEXT NOT NULL,
		created_at   TEXT NOT NULL DEFAULT (${NOW}),
		last_used_at TEXT
	);

	CREATE TABLE usage (
		user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		day     TEXT NOT NULL,
		metric  TEXT NOT NULL,
		count   INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (user_id, day, metric)
	);

	CREATE TABLE watchlist (
		id       INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		user_id  INTEGER REFERENCES users (id) ON DELETE CASCADE,
		exchange TEXT NOT NULL,
		symbol   TEXT NOT NULL,
		added_at TEXT NOT NULL DEFAULT (${NOW}),
		UNIQUE (user_id, exchange, symbol)
	);

	CREATE TABLE alerts (
		id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		user_id       INTEGER REFERENCES users (id) ON DELETE CASCADE,
		exchange      TEXT NOT NULL,
		symbol        TEXT NOT NULL,
		condition     TEXT NOT NULL,
		threshold     DOUBLE PRECISION NOT NULL,
		note          TEXT,
		created_at    TEXT NOT NULL DEFAULT (${NOW}),
		triggered_at  TEXT,
		trigger_value DOUBLE PRECISION
	);
	CREATE INDEX idx_alerts_active ON alerts (triggered_at, user_id);

	CREATE TABLE holdings (
		id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		exchange   TEXT NOT NULL,
		symbol     TEXT NOT NULL,
		quantity   DOUBLE PRECISION NOT NULL CHECK (quantity > 0),
		avg_cost   DOUBLE PRECISION NOT NULL CHECK (avg_cost >= 0),
		note       TEXT,
		created_at TEXT NOT NULL DEFAULT (${NOW}),
		updated_at TEXT NOT NULL DEFAULT (${NOW}),
		UNIQUE (user_id, exchange, symbol)
	);

	CREATE TABLE job_state (
		key        TEXT PRIMARY KEY,
		value      TEXT,
		updated_at TEXT NOT NULL DEFAULT (${NOW})
	);
	`,

	// 2 — v3.3: the live signal ledger (SQLite migration 4)
	`
	CREATE TABLE signal_log (
		id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		exchange       TEXT NOT NULL,
		symbol         TEXT NOT NULL,
		side           TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
		rule           TEXT NOT NULL,
		strength       TEXT NOT NULL,
		reason         TEXT NOT NULL,
		evidence       TEXT NOT NULL,
		signal_date    TEXT NOT NULL,
		seen_date      TEXT NOT NULL,
		logged_at      TEXT NOT NULL DEFAULT (${NOW}),
		ref_price      DOUBLE PRECISION NOT NULL,
		stop           DOUBLE PRECISION NOT NULL,
		target         DOUBLE PRECISION NOT NULL,
		horizon        INTEGER NOT NULL,
		cost_pct       DOUBLE PRECISION NOT NULL,
		probability    DOUBLE PRECISION,
		prob_low       DOUBLE PRECISION,
		prob_high      DOUBLE PRECISION,
		confidence     TEXT,
		base_rate      DOUBLE PRECISION,
		past_trades    INTEGER NOT NULL,
		past_win_rate  DOUBLE PRECISION,
		status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'open', 'closed')),
		entry_date     TEXT,
		entry_price    DOUBLE PRECISION,
		exit_date      TEXT,
		exit_price     DOUBLE PRECISION,
		exit_reason    TEXT,
		last_date      TEXT,
		last_price     DOUBLE PRECISION,
		return_pct     DOUBLE PRECISION,
		net_return_pct DOUBLE PRECISION,
		sessions       INTEGER,
		UNIQUE (exchange, symbol, side, rule, signal_date)
	);
	CREATE INDEX idx_signal_log_status ON signal_log (status, exchange);
	CREATE INDEX idx_signal_log_logged ON signal_log (logged_at);
	`,

	// 3 — v3.5: NGX disclosures and dividends (SQLite migration 5)
	`
	CREATE TABLE disclosures (
		id                  BIGINT PRIMARY KEY,
		exchange            TEXT NOT NULL,
		symbol              TEXT,
		isin                TEXT NOT NULL,
		kind                TEXT NOT NULL,
		category            TEXT NOT NULL,
		company             TEXT NOT NULL,
		title               TEXT NOT NULL,
		url                 TEXT NOT NULL,
		published_at        TEXT NOT NULL,
		dividend_checked_at TEXT,
		scanned             INTEGER NOT NULL DEFAULT 0,
		summary             TEXT,
		summarized_at       TEXT
	);
	CREATE INDEX idx_disclosures_symbol ON disclosures (exchange, symbol, published_at);
	CREATE INDEX idx_disclosures_published ON disclosures (published_at);

	CREATE TABLE dividends (
		disclosure_id      BIGINT PRIMARY KEY REFERENCES disclosures (id) ON DELETE CASCADE,
		exchange           TEXT NOT NULL,
		symbol             TEXT NOT NULL,
		kind               TEXT NOT NULL,
		amount             DOUBLE PRECISION NOT NULL,
		currency           TEXT NOT NULL,
		qualification_date TEXT,
		closure_start      TEXT,
		closure_end        TEXT,
		payment_date       TEXT,
		agm_date           TEXT,
		bonus              TEXT,
		announced_at       TEXT NOT NULL
	);
	CREATE INDEX idx_dividends_symbol ON dividends (exchange, symbol, qualification_date);
	CREATE INDEX idx_dividends_qualification ON dividends (qualification_date);
	`,

	// 4 — v3.6: scanned filings transcribed by an AI model (SQLite migration 6)
	`
	ALTER TABLE disclosures ADD COLUMN transcribed_at TEXT;
	`,

	// 5 — v3.7: data beyond prices that signal rules use (crypto futures funding, insider purchases), per day (SQLite migration 7)
	`
	CREATE TABLE market_events (
		exchange TEXT NOT NULL,
		symbol   TEXT NOT NULL,
		kind     TEXT NOT NULL,
		date     TEXT NOT NULL,
		-- What distinguishes several events of one kind on one day (e.g. which insider bought); '' if nothing.
		detail   TEXT NOT NULL DEFAULT '',
		value    DOUBLE PRECISION NOT NULL,
		PRIMARY KEY (exchange, symbol, kind, date, detail)
	);
	CREATE INDEX idx_market_events_kind ON market_events (kind, date);
	`,

	// 6 — v3.8: per-stock community (SQLite migration 8)
	`
	CREATE TABLE posts (
		id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		exchange   TEXT NOT NULL,
		symbol     TEXT NOT NULL,
		stance     TEXT NOT NULL DEFAULT 'neutral' CHECK (stance IN ('bullish', 'bearish', 'neutral')),
		body       TEXT NOT NULL,
		created_at TEXT NOT NULL DEFAULT (${NOW}),
		hidden_at  TEXT
	);
	CREATE INDEX idx_posts_symbol ON posts (exchange, symbol, created_at);
	CREATE INDEX idx_posts_created ON posts (created_at);
	CREATE INDEX idx_posts_user ON posts (user_id, created_at);

	CREATE TABLE comments (
		id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		post_id    INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
		user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		body       TEXT NOT NULL,
		created_at TEXT NOT NULL DEFAULT (${NOW}),
		hidden_at  TEXT
	);
	CREATE INDEX idx_comments_post ON comments (post_id, created_at);
	CREATE INDEX idx_comments_user ON comments (user_id, created_at);

	CREATE TABLE post_likes (
		post_id    INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
		user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		created_at TEXT NOT NULL DEFAULT (${NOW}),
		PRIMARY KEY (post_id, user_id)
	);

	CREATE TABLE reports (
		id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		kind        TEXT NOT NULL CHECK (kind IN ('post', 'comment')),
		target_id   INTEGER NOT NULL,
		user_id     INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
		reason      TEXT,
		created_at  TEXT NOT NULL DEFAULT (${NOW}),
		resolved_at TEXT,
		UNIQUE (kind, target_id, user_id)
	);
	CREATE INDEX idx_reports_open ON reports (resolved_at, kind, target_id);
	`,

	// 7 — v3.8: market news (SQLite migration 9)
	`
	CREATE TABLE news_items (
		id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
		url_hash     TEXT NOT NULL UNIQUE,
		url          TEXT NOT NULL,
		title        TEXT NOT NULL,
		source       TEXT NOT NULL,
		market       TEXT NOT NULL,
		snippet      TEXT,
		published_at TEXT NOT NULL,
		fetched_at   TEXT NOT NULL DEFAULT (${NOW}),
		sentiment    DOUBLE PRECISION NOT NULL
	);
	CREATE INDEX idx_news_published ON news_items (published_at);
	CREATE INDEX idx_news_market ON news_items (market, published_at);

	CREATE TABLE news_links (
		news_id      INTEGER NOT NULL REFERENCES news_items (id) ON DELETE CASCADE,
		exchange     TEXT NOT NULL,
		symbol       TEXT NOT NULL,
		published_at TEXT NOT NULL,
		PRIMARY KEY (news_id, exchange, symbol)
	);
	CREATE INDEX idx_news_links_symbol ON news_links (exchange, symbol, published_at);
	`,

	// 8 — v3.8: context factors stored with each logged signal (SQLite migration 10)
	`
	ALTER TABLE signal_log ADD COLUMN factors TEXT;
	`,

	// 9 — v3.10: dividends with an ex-dividend date (SQLite migration 11)
	`
	CREATE TABLE listed_dividends (
		exchange      TEXT NOT NULL,
		symbol        TEXT NOT NULL,
		ex_date       TEXT NOT NULL,
		amount        DOUBLE PRECISION NOT NULL,
		currency      TEXT NOT NULL,
		kind          TEXT NOT NULL,
		record_date   TEXT,
		payment_date  TEXT,
		declared_date TEXT,
		annual_amount DOUBLE PRECISION,
		PRIMARY KEY (exchange, symbol, ex_date)
	);
	CREATE INDEX idx_listed_dividends_ex ON listed_dividends (exchange, ex_date);
	`,
];
