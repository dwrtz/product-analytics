# Design

How the reference build meets `spec.md`. Another build may differ inside
these lines as long as every requirement and check in `spec.md` still holds;
names here (bindings, tables, routes) are the ones the tests and scripts use.

## Stack

- **Runtime:** one Cloudflare Worker (TypeScript, ES modules) with two
  SQLite-backed Durable Object classes (`ProjectStore`, `EventShard`), a D1
  database, an R2 bucket, a Queue with a dead-letter queue, static assets
  and a daily Cron Trigger.
- **Libraries (runtime):** `lz-string` (LZ64 bodies). Everything else is
  Web platform: `DecompressionStream` (gzip, deflate), `crypto.subtle`
  (SHA-1 flag hashing, SHA-256, PBKDF2), `Intl.DateTimeFormat` (time zones).
  0.7 adds `@resvg/resvg-wasm` (MPL-2.0; SVG to PNG for plots) and one
  bundled OFL font. The MCP server and the OAuth server are hand-written
  (`research.md` "Choices made for 0.7", "Libraries"); the official
  `@modelcontextprotocol/sdk` (MIT) is a dev dependency, used as the
  client in tests.
- **SDK files:** the `posthog-js` package (Apache-2.0 and MIT) as a dev dependency; the
  build copies its `dist/*.js` and `LICENSE` to `public/static/`.
- **Web app:** vanilla TypeScript, no framework, SVG charts, bundled by
  esbuild into `src/worker/ui.gen.ts` (JS and CSS as strings, plus
  `app_name`), so the Worker serves `/`, `/app.js` and `/app.css` itself
  and the assets binding serves only `/static/*`. The replay player is
  `rrweb-player` 2.x (MIT, rrweb-io/rrweb), bundled by the same script into
  `playerJs` / `playerCss` and served as `/player.js` and `/player.css`;
  the Recording screen imports it on demand, so other screens do not pay
  for its ~320 KB.
- **Tooling:** Wrangler 4, TypeScript, esbuild, Vitest 5 with
  `@cloudflare/vitest-plugin` (tests run inside workerd with real D1,
  Durable Objects and Queues), Playwright and `posthog-node` for the e2e
  suite. Node 22 or later.
- **Settings:** `spekkr.inputs.json` at the project root,
  `{"app_name": "...", "brand_color": "#rrggbb"}`. The UI build reads it:
  `app_name` in the title, nav and sign-in screen; `brand_color` as the
  CSS `--brand` variable (buttons, links, the first chart series).

Layout:

```
src/shared/   decode.ts timestamp.ts ids.ts flags.ts dates.ts stats.ts   (pure, unit-tested)
src/worker/   index.ts env.ts capture.ts sdk.ts projects.ts auth.ts api.ts store.ts shard.ts eventsql.ts query.ts
              replay.ts experiments.ts surveys.ts ui.gen.ts
src/ui/       app.ts player.ts style.css
migrations/   0001_init.sql 0002_replay.sql
scripts/      build-ui.mjs copy-sdk.mjs gen-vectors.mjs seed-demo.mjs demo-setup.mjs shots.mjs demo-02.mjs shots-02.mjs
tests/        setup.ts vectors.test.ts store.test.ts http.test.ts shards.test.ts replay.test.ts experiments.test.ts
tests/fixtures/  snapshot-requests.json survey-events.json   (recorded posthog-js traffic, research.md)
e2e/          e2e.ts
```

## Storage: why a Durable Object per project

Product analytics needs exact counts (people, funnels, retention), joins
between events and mutable persons, JSON properties, window-style
per-person scans, and it has to run under `wrangler dev` with no account.
The options on Cloudflare:

| Option | Fit |
|---|---|
| **SQLite Durable Object per project** (chosen) | Full SQLite with JSON functions, transactions and indexes next to the data; exact answers; one writer per project serializes person merges with no locking; runs locally and in Vitest; no API token in the Worker. Limit: 10 GB per object, and one object's CPU per query. |
| D1 | Same SQL, but one 10 GB database for every project and a network hop per statement; person merges across many statements would need care. Used for the small instance tables. |
| Workers Analytics Engine | Built for this write pattern, but it samples at high volume (counts become estimates), has no mutable persons, no joins, and its SQL API needs an account API token, also in local dev. |
| Basin (Pipelines into R2 Iceberg, queried with Basin SQL) | The scale-out path for very large projects. Not for 0.1: no local emulation, query latency in seconds, a token in the Worker, and tables are append-only, so persons and merges would still live elsewhere. |

So: **D1** holds the instance (users, sessions, personal API keys,
projects). **One `ProjectStore` Durable Object per project** (the *head*),
addressed by `idFromName("project:<id>")`, holds that project's persons,
distinct ids, groups, definitions, insights, dashboards, flags,
experiments, surveys, recording metadata and the shard registry, and
**`EventShard` Durable Objects** hold its events, one per UTC month (next
section).
Ingestion goes **capture → Queue → consumer → ProjectStore**, so capture
answers fast, bursts are smoothed, and failed writes are retried and finally
parked in the dead-letter queue. Nothing in code names a database id,
account, domain or token: all of it comes from `wrangler.jsonc` and vars.

Size guidance: an event row is about 1-2 KB with typical posthog-js
properties, so one shard (one month) holds roughly 5-10 million events
before its 10 GB limit; the head holds no events (except 0.1 data) and
stays small. Settings shows the project's total size across its objects.

## Event shards (0.2: more events)

0.1 kept every event in the project's one Durable Object, so a project
stopped at 10 GB. 0.2 splits events by time, keeps every answer exact, and
keeps `wrangler dev` and the tests working with no account.

**Options considered.**

| Option | Verdict |
|---|---|
| **Time shards: one SQLite Durable Object per (project, UTC month)**, head does person work and final aggregation (chosen) | Exact; unbounded total size (10 GB per month, ~5-10 M events per month); old data is dropped by deleting whole objects; queries touch only the months in range and run in parallel; the same code runs in `wrangler dev` and Vitest; no new token. Cost: a query's person resolution and final aggregation run in the head, so a query's working set (rows grouped by distinct id) must fit in one isolate's memory. |
| Hash shards (by distinct id) | Spreads write load, but every query touches every shard, merges move a person's events between shards, and retention cannot drop objects. |
| D1 per project, or one D1 sharded by month | 10 GB per database and a network hop per statement; nothing gained over Durable Objects. |
| Workers Analytics Engine | Sampled at volume (not exact), no persons, needs an account token for SQL, not in local dev. |
| Basin (Pipelines → R2 Iceberg → Basin SQL) | Right for billions of events and ad-hoc SQL, but seconds of latency, append-only (persons still elsewhere), a token in the Worker and no local emulation. Kept as the next step: a deploy can add a Pipeline that copies normalized events to R2 Iceberg for warehouse queries without changing this design. |

**How it works.**

- Shard key: the event's timestamp in UTC, month granularity, named
  `<head id>:<YYYY-MM>` (`SHARD_PERIOD=day` gives day shards `YYYY-MM-DD`;
  tests use it to exercise many shards). The period is fixed per project in
  the head's `meta` table on first use, so changing the var later does not
  re-route old data. The head's `shards` table registers each shard with
  its `[start, end)` and an event count.
- Ingest (head `ingest`): drop uuids already in `ingest_log` (7 days) or
  in the legacy table or in flight in this object; group the rest by
  shard and `insert` them there in parallel (`INSERT OR IGNORE` by uuid);
  then, in one head transaction, update the registry counts, record the
  uuids in `ingest_log`, and run definitions, groups and person processing
  (`protocol.md` 7) in arrival order. A crash between the two steps
  retries the message: the shard ignores the duplicates and the head, not
  having logged them, processes persons exactly once. A retry of the same
  uuid more than 7 days later is stored once but could update persons
  twice (SDK retries happen within minutes).
- Legacy: events stored by 0.1 stay in the head's `events` table; the head
  queries that table with the same primitives as one more shard, so an
  upgraded instance keeps its history with no migration step.
- Queries are two-phase (`eventsql.ts`, `query.ts`): each shard whose
  period overlaps the range runs event-level SQL (event name, event
  property filters, event breakdowns, buckets) and returns compact rows
  keyed by `distinct_id`; the head maps distinct ids to persons
  (`person_distinct_ids` and `persons`, in chunks of 5,000), applies person
  property filters (the same semantics as SQL, `matchPerson`) and person
  breakdowns, then aggregates:
  - Trends: shards group by (bucket, distinct id, breakdown, session or
    group key) with count, sum, min, max and numeric count; the head sums
    counts, counts distinct person keys (`dau`), distinct session/group
    keys, and sums/averages; percentiles get raw values.
  - Funnels: shards stream `(distinct_id, ts, step bitmask, breakdown)` in
    time order; the head groups by person key across shards and runs the
    same ordered/unordered matcher as 0.1.
  - Retention: shards return distinct `(distinct_id, bucket)`; first-time
    retention asks every shard before the end for `MIN(timestamp)` per
    distinct id and takes the minimum per person.
  - Events: a k-way merge over shards on `(timestamp, uuid)`, newest
    first; the cursor is `<timestamp>_<uuid>`.
  Sums over floats are taken in a fixed order (persons sorted) so results
  do not depend on how data is sharded.
- Retention purge deletes shards whose period ended before the cutoff
  (`deleteAll`) and trims the boundary shard and the legacy table.
  Deleting a person with events deletes their distinct ids' events in
  every shard; deleting a project deletes every shard.
- Exactness: all counts are exact at every age; nothing is sampled or
  pre-aggregated.

**Limits.** 10 GB and about 5-10 M events per project per month; a query
holds its grouped rows in the head (about 100 bytes per (bucket, distinct
id) pair for trends). Funnels and experiments stream (0.3, "Streaming
funnels"): they never hold more than one batch of 100,000 event rows.
Durable Object RPC messages are limited to 32 MiB per shard response.

## Cloudflare config (`wrangler.example.jsonc`)

```jsonc
{
  "name": "product-analytics",
  "main": "src/worker/index.ts",
  "compatibility_date": "2026-11-16",
  "workers_dev": false,
  "preview_urls": false,
  "d1_databases": [{ "binding": "DB", "database_name": "product-analytics", "database_id": "<from d1 create>", "migrations_dir": "migrations" }],
  "durable_objects": { "bindings": [{ "name": "STORE", "class_name": "ProjectStore" }, { "name": "SHARDS", "class_name": "EventShard" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ProjectStore"] }, { "tag": "v2", "new_sqlite_classes": ["EventShard"] }],
  "r2_buckets": [{ "binding": "REPLAY", "bucket_name": "product-analytics-replay" }],
  "queues": {
    "producers": [{ "binding": "INGEST", "queue": "product-analytics-ingest" }],
    "consumers": [{ "queue": "product-analytics-ingest", "max_batch_size": 100, "max_batch_timeout": 2, "max_retries": 10, "dead_letter_queue": "product-analytics-ingest-dlq" }]
  },
  "assets": { "directory": "./public", "binding": "ASSETS", "run_worker_first": true },
  "vars": { "SITE_URL": "http://localhost:8787", "ALLOWED_EMAILS": "", "DEFAULT_RETENTION_DAYS": "0" },
  "triggers": { "crons": ["17 3 * * *", "41 * * * *"] },
  "observability": { "enabled": true }
}
```

`wrangler.jsonc` is a copy with the real `database_id`, `SITE_URL` and
`ALLOWED_EMAILS` (and a `routes` entry for a custom domain); it is not
committed. Vars:

| Var | Meaning |
|---|---|
| `SITE_URL` | The app's own origin, no trailing slash. Owner API writes with a session cookie must send this exact `Origin`; the snippet in Settings uses it as `api_host`; cookies get `Secure` when it is https. |
| `ALLOWED_EMAILS` | Comma-separated emails that may sign up. Empty: only the first account can sign up. |
| `DEFAULT_RETENTION_DAYS` | Retention for new projects, in days. Empty or `0`: keep events forever. |
| `REPLAY_RETENTION_DAYS` | Days to keep session recordings (default 30); never longer than the project's event retention when that is set. `0` keeps them as long as events. |
| `INGEST_HOSTS` | Optional, empty by default: comma-separated hostnames that only receive SDK traffic ("Hostnames"). |
| `SHARD_PERIOD` | `month` (default) or `day`; read once per project. For tests. |
| `ALERT_EMAIL_FROM` | Optional (0.5): sender address for alert emails, on a domain onboarded to Cloudflare Email Sending. Needs the `EMAIL` binding; unset = alerts in the app only ("Alerts"). |
| `PUBLIC_DEMO` | Optional (0.6): `1` lets signed-out visitors browse projects marked `public_demo` read-only ("Public demo"); anything else is off. |

Crons: `17 3 * * *` purges by retention; `41 * * * *` (0.3) recalculates
dynamic cohorts. The optional cold tier (0.4, "Cold tier") adds a
`COLD_STREAM` pipelines binding, vars `BASIN_ACCOUNT_ID`, `BASIN_BUCKET`,
`BASIN_TABLE` (default `analytics.events`) and one secret, `BASIN_TOKEN`.
Without them there are no secrets. Alert email (0.5, optional) adds
`"send_email": [{ "name": "EMAIL", "allowed_sender_addresses": ["<ALERT_EMAIL_FROM>"] }]`
and the `ALERT_EMAIL_FROM` var; the daily cron also runs the spike check.

## Hostnames

- `SITE_URL` is the dashboard origin: sign-in, the host-only `pa_session`
  cookie, the cookie `Origin` check and the Settings snippet's `api_host`
  all use it. The simplest setup puts the whole instance on a subdomain of
  the measured site (e.g. `analytics.example.com` for example.com): that
  host is first-party for the site and also serves the dashboard, so
  nothing else is needed. One instance per measured organisation is the
  recommended way to separate data, users and retention.
- By default every hostname routed to the Worker serves the full app (as
  before 0.4.1).
- `INGEST_HOSTS` (optional var, comma-separated, empty by default; 0.4.1
  had this always on for every non-`SITE_URL` host, 0.4.2 makes it
  opt-in): for one instance that measures a site on another domain
  through a first-party ingest subdomain there. Listed hosts answer the
  SDK routes (matched before the host check; CORS reflects the request
  `Origin` with credentials), `/_health` and `Authorization` (personal API
  key) requests, so posthog-node local evaluation also works there.
  Everything else: `GET`/`HEAD` → 302 to `SITE_URL` + path + query; other
  methods → 421 `wrong_host`. This keeps one cookie jar and one Origin rule
  instead of per-host sessions. The `SITE_URL` hostname is never treated as
  ingest-only. On the site, set posthog-js `api_host` to the ingest host
  and `ui_host` to `SITE_URL`.
- To add a hostname, create a Workers Custom Domain for it on the same
  Worker (it creates the proxied DNS record), plus `INGEST_HOSTS` if it
  should be ingest-only.

## Deploy

With an API token scoped to the target account (Workers Scripts, D1,
Queues and R2 edit; Workers Routes and DNS edit on the zone when a custom
domain is used):

1. `npm install`, then `cp wrangler.example.jsonc wrangler.jsonc`.
2. `npx wrangler d1 create product-analytics`; put the id in
   `wrangler.jsonc`.
3. `npx wrangler queues create product-analytics-ingest`,
   `npx wrangler queues create product-analytics-ingest-dlq` and
   `npx wrangler r2 bucket create product-analytics-replay`.
4. `npx wrangler d1 migrations apply DB --remote`.
5. Set `SITE_URL` to the public origin and `ALLOWED_EMAILS` to the owners'
   emails **before** the first deploy (otherwise whoever signs up first owns
   the instance). For a custom domain add
   `"routes": [{ "pattern": "<host>", "custom_domain": true }]`.
6. `npm run deploy` (builds the UI, copies the SDK files, uploads them as
   assets with the Worker).
7. Open `SITE_URL`, sign up, create a project, paste the snippet into a
   site, and check events arrive in Activity.

Upgrades: `npm run deploy`; new D1 migrations with step 4 (0.3 adds
`migrations/0003_v03.sql`, two additive columns on `projects`). The Durable
Objects create and upgrade their own tables on start (`CREATE ... IF NOT
EXISTS`), so a new store schema version adds statements there.

**Upgrading 0.5 → 0.6:** apply `migrations/0005_v06.sql` (adds
`projects.public_demo INTEGER NOT NULL DEFAULT 0`), then deploy. The head
Durable Object upgrades itself on start, idempotently: new tables
(`error_fingerprint_aliases`, `error_grouping_rules`,
`error_suppression_rules`), new columns on `error_issues` and
`error_occurrences`, `symbol_sets` rebuilt in place with a `release`
column and `UNIQUE (release, ref)` (existing maps get release `''`, which
applies to every release), and a one-time backfill of occurrence
fingerprints (guarded by `meta` key `v06_occ_fp`). No Durable Object class
migration is needed. Set `PUBLIC_DEMO` only on an instance meant to be a
public demo.

**Upgrading 0.1 → 0.2:** create the R2 bucket, apply D1 migration
`0002_replay.sql` (adds `projects.session_recording`, default 0; existing
rows and data are untouched), deploy with the `v2` Durable Object
migration (new class `EventShard`). Existing events stay in each head's
legacy table and are queried as before; new events go to shards.

**Deploying without asset upload.** Wrangler uploads `/static` as Workers
Assets. A deploy pipeline that can only upload the script (for example
the Cloudflare API through a connector that cannot send the assets JWT)
can instead put the posthog-js files in the R2 bucket under `static/<file>`
and wrap the Worker so `ASSETS.fetch` reads `static/<file>` from `REPLAY`
(content type from the extension, CORS and caching added by the Worker as
usual). The app does not change.

## Data model

### D1 (`migrations/0001_init.sql`)

```sql
CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL, pw_hash TEXT NOT NULL, pw_salt TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL);
CREATE TABLE personal_api_keys (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, mask TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT);
CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, api_token TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL DEFAULT 'UTC', retention_days INTEGER NOT NULL DEFAULT 0, anonymize_ips INTEGER NOT NULL DEFAULT 0,
  autocapture_opt_out INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
-- migrations/0002_replay.sql
ALTER TABLE projects ADD COLUMN session_recording INTEGER NOT NULL DEFAULT 0;
-- migrations/0003_v03.sql
ALTER TABLE projects ADD COLUMN replay_config TEXT;              -- JSON replay settings, null = defaults
ALTER TABLE projects ADD COLUMN heatmaps INTEGER NOT NULL DEFAULT 0;
-- migrations/0004_v05.sql
ALTER TABLE projects ADD COLUMN limits TEXT;                    -- JSON usage limits ("Usage limits"), null = none
ALTER TABLE projects ADD COLUMN cap_state TEXT;                 -- JSON {month, events, replay}, written by the store
ALTER TABLE projects ADD COLUMN error_tracking INTEGER NOT NULL DEFAULT 0;  -- exception autocapture switch
```

- Passwords: PBKDF2-SHA256, 100,000 iterations, 16-byte random salt,
  compared in constant time; an unknown email still costs one derivation.
- Sessions: 32 random bytes, base64url, in the `pa_session` cookie
  (`HttpOnly; SameSite=Lax; Path=/`, `Secure` on https, 30 days); only the
  SHA-256 is stored.
- Project tokens: `phc_` + 43 random base62 characters. Personal API
  keys: `phx_` + 43 base62; only the SHA-256 and a mask (`phx_...abcd`) are stored;
  the key is shown once.

### ProjectStore (head; SQLite in the Durable Object)

The `events` table and its indexes are the 0.1 (legacy) events and also
the schema of every `EventShard` (which has only this table).

```sql
CREATE TABLE events (id INTEGER PRIMARY KEY, uuid TEXT NOT NULL UNIQUE, event TEXT NOT NULL, distinct_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL, properties TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX events_ts ON events (timestamp);
CREATE INDEX events_event_ts ON events (event, timestamp);
CREATE INDEX events_did_ts ON events (distinct_id, timestamp);
CREATE TABLE persons (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT NOT NULL UNIQUE, properties TEXT NOT NULL DEFAULT '{}',
  is_identified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen_at INTEGER);
CREATE TABLE person_distinct_ids (distinct_id TEXT PRIMARY KEY, person_id INTEGER NOT NULL);
CREATE INDEX pdi_person ON person_distinct_ids (person_id);
CREATE TABLE group_types (idx INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE groups (group_type TEXT NOT NULL, group_key TEXT NOT NULL, properties TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL, PRIMARY KEY (group_type, group_key));
CREATE TABLE event_definitions (name TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL);
CREATE TABLE property_definitions (kind TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, PRIMARY KEY (kind, name));
CREATE TABLE insights (id INTEGER PRIMARY KEY AUTOINCREMENT, short_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', query TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE dashboards (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  date_from TEXT, pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE dashboard_tiles (dashboard_id INTEGER NOT NULL, insight_id INTEGER NOT NULL, position INTEGER NOT NULL,
  PRIMARY KEY (dashboard_id, insight_id));
CREATE TABLE feature_flags (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1, filters TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
-- 0.2
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);                 -- shard_period
CREATE TABLE shards (key TEXT PRIMARY KEY, start INTEGER NOT NULL, end INTEGER NOT NULL, events INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ingest_log (uuid TEXT PRIMARY KEY, at INTEGER NOT NULL);         -- kept 7 days
CREATE TABLE session_recordings (session_id TEXT PRIMARY KEY, distinct_id TEXT NOT NULL, start_ts INTEGER NOT NULL,
  end_ts INTEGER NOT NULL, click_count INTEGER NOT NULL DEFAULT 0, keypress_count INTEGER NOT NULL DEFAULT 0,
  console_error_count INTEGER NOT NULL DEFAULT 0, first_url TEXT, size INTEGER NOT NULL DEFAULT 0,
  chunks INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE experiments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  feature_flag_key TEXT NOT NULL, metrics TEXT NOT NULL DEFAULT '[]', filters TEXT NOT NULL DEFAULT '[]',
  start_date INTEGER, end_date INTEGER, archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE surveys (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', type TEXT NOT NULL,
  questions TEXT NOT NULL, appearance TEXT NOT NULL, conditions TEXT, linked_flag_key TEXT,
  enable_partial_responses INTEGER NOT NULL DEFAULT 0, start_date INTEGER, end_date INTEGER,
  archived INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
-- 0.3
CREATE TABLE actions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  steps TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE cohorts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  is_static INTEGER NOT NULL DEFAULT 0, filters TEXT, count INTEGER, last_calculated_at INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE cohort_people (cohort_id INTEGER NOT NULL, person_id INTEGER NOT NULL, PRIMARY KEY (cohort_id, person_id));
CREATE INDEX cohort_people_person ON cohort_people (person_id);
CREATE TABLE flag_hash_key_overrides (distinct_id TEXT NOT NULL, flag_key TEXT NOT NULL, hash_key TEXT NOT NULL,
  PRIMARY KEY (distinct_id, flag_key));
-- columns added with ALTER TABLE when missing (checked through pragma_table_info on start):
--   feature_flags.ensure_experience_continuity INTEGER NOT NULL DEFAULT 0, feature_flags.internal TEXT (survey id),
--   surveys.targeting_flag_filters TEXT, targeting_flag_key TEXT, internal_targeting_flag_key TEXT,
--   iteration_count INTEGER, iteration_frequency_days INTEGER, schedule TEXT
```

R2 (`REPLAY`): `replay/<project id>/<session id>/<first ts, 15 digits>-<8 hex>`
= gzip of the JSON array of that request's rrweb events (each with
`windowId` added from `$window_id`), as received (still field-compressed).

Times are integer ms UTC. Properties are JSON text. Property definitions
record a type per name (`Numeric`, `Boolean`, `DateTime` for ISO-looking
strings, otherwise `String`), first type wins; an in-memory set skips
already-known names.

## Ingestion path

1. Capture (`capture.ts`) decodes, validates the token, normalizes
   (`protocol.md` sections 2-6) and looks the project up by token (D1, with
   a 30-second per-isolate cache that is cleared on token reset, setting
   changes and project deletion in that isolate).
2. `enqueue` packs events into messages of at most 100 KB of JSON
   (`{pid, events}`) and sends them two per `sendBatch`. An event over
   100 KB on its own is written straight to the store. `/s/` sends
   `{pid, replay: [meta]}` messages (Session replay).
3. The queue consumer groups messages by project and calls
   `ProjectStore.ingest(events)` and `recordReplay(metas)`; on error it
   retries the messages after 10 seconds; after 10 tries they go to the DLQ.
4. `ingest` writes to the shards, then runs definitions, `$groupidentify`
   and person processing (`protocol.md` section 7) in one head transaction
   ("Event shards"). It returns `{inserted, duplicates}`.

## Queries (`query.ts`)

The owner API posts a query object to `/api/projects/:id/query`; it runs
inside the project's store. Shapes follow PostHog's query schema names so
saved insights read naturally: `TrendsQuery`, `FunnelsQuery`,
`RetentionQuery`, `EventsQuery`.

**Person key.** Every query that counts people maps each event's
`distinct_id` through `person_distinct_ids` at query time (in the head,
"Event shards") to `'p' || person_id`, or `'d' || distinct_id` when it has
no person: an event's current person if it has one, else its distinct
id. Merges therefore apply to past events at once.

**Date ranges** (`dateRange.date_from` / `date_to`): `-Nh`, `-Nd`, `-Nw`,
`-Nm`, `-Ny` (relative to the start of today in the project time zone,
hours relative to now), `dStart` (today), `mStart`, `yStart`, `all` (from the
first event), `YYYY-MM-DD` (whole local day; as `date_to` the end of that
day), or any ISO time. Default from `-7d` to now.

**Buckets** are `[start, end)` intervals aligned in the project time zone:
hour, day, week (starting Sunday), month; daylight-saving days are 23 or 25
hours. At most 2000 buckets.

**Trends.** Up to 20 series, each `{event (null = all events), custom_name,
math, math_property, math_group_type_index, properties}`, plus global
`properties`, `interval`, `breakdownFilter {breakdown, breakdown_type:
event|person, breakdown_limit (default 25, max 100)}`, `compareFilter
{compare}` and `trendsFilter.display`.

- Maths: `total` (count), `dau` (distinct person keys per bucket),
  `unique_session` (distinct `$session_id`), `unique_group` (distinct
  `$groups[<type>]`), and over the numeric `math_property`: `sum`, `avg`,
  `min`, `max` (0 when empty), `median`, `p75`, `p90`, `p95`, `p99` (linear
  interpolation between closest ranks; events without a numeric value are
  left out).
- Result per series (and breakdown value): `{label, action {id, name,
  custom_name, order, math, math_property}, breakdown_value, data[],
  labels[], days[], count (sum of data), aggregated_value, compare_label}`.
- Breakdown: values are the property's text form; missing is
  `$$_none_$$` (shown "None"). The top `breakdown_limit` values by event
  count in the range are kept and the rest fold into `$$_other_$$`
  ("Other"). Breakdown values with no events are dropped.
- Aggregated displays (`BoldNumber`, `ActionsTable`, `ActionsPie`,
  `ActionsBarValue`) use one bucket for the whole range, so `dau` there
  counts distinct people over the range, not a sum of days.
- Compare: the previous period is the same length ending just before
  `from`; its series come after the current ones with `compare_label:
  "previous"` and the current period's labels.

**Funnels.** 2-20 steps (`series`), `funnelsFilter {funnelWindowInterval
(default 14), funnelWindowIntervalUnit second|minute|hour|day|week|month,
funnelOrderType ordered (default)|unordered}`, global `properties`,
breakdown. Only events inside the date range take part (as PostHog). Per
person key, events in time order:

- *Ordered* (PostHog's funnel UDF): a step-1 event starts a new chain,
  replacing the previous chain at step 1; an event of step k extends the
  chain that reached step k-1 if it is within the window of that chain's
  first event, unless that same chain already reached step k. The first
  chain to reach the furthest step counts, with its step times. One event
  can count for several steps when it matches them.
- *Unordered*: from each event that matches any step, count the distinct
  steps matched within the window; keep the best start.
- Result per step: `{action_id, name, custom_name, order, count,
  average_conversion_time, median_conversion_time}` (seconds from the
  previous step; null for step 1). With a breakdown, one list per value
  (the value at the person's first counted event), largest first.

**Retention.** `retentionFilter {period Hour|Day|Week|Month (default Day),
totalIntervals (1-60, default 8), retentionType retention_recurring
(default)|retention_first_time, targetEntity {id, properties},
returningEntity {id, properties}}`, global `properties`, and an optional
`dateRange.date_to` (the last cohort; default now). The date range's
`date_from` is not used.

- Cohort i = person keys that did the target event in interval i
  (recurring), or whose first-ever target event falls in interval i
  (first time).
- `values[k]` = how many of cohort i did the returning event in interval
  i+k (k = 0 is the cohort size).
- Result: `{results: [{date, label "Day 3", cohort_label, values:[{count}]}],
  period}`.

**Events.** `EventsQuery {event, properties, personId, distinctId, after,
before, limit (1-1000, default 100), cursor}` newest first; the cursor is
`<timestamp>_<uuid>` from `next` (ties broken by uuid), so paging is stable
while events arrive. Each row has the event, its time as ISO, properties and the
current person `{id, name}`.

**Property filters in queries** (`{key, value, operator, type: event|person}`):
`exact` (value or list; case-sensitive text match), `is_not`, `icontains`,
`not_icontains`, `gt`, `gte`, `lt`, `lte` (numeric), `is_set`,
`is_not_set`, `is_date_before`, `is_date_after`. Booleans compare as
`true`/`false`, numbers as SQLite prints them. Anything else (for example
`regex`) is 400 `invalid_query`. Keys are passed as bound JSON paths, never
spliced into SQL.

## Owner API

All routes are under `/api`, JSON in and out, errors as `{"error":
"<code>", "detail": "<text>"}` (the SDK routes use `protocol.md`'s shape). Auth is the session cookie or `Authorization: Bearer phx_...`
(a personal API key). A cookie-authenticated request other than GET or HEAD
must send `Origin` equal to `SITE_URL` (403 `bad_origin`). OAuth access
tokens (`pho_`, 0.7) are refused here with 401; they work only on `/mcp`.

Since 0.7 every route below except the credential and sign-in routes is
also an MCP operation, and this table is written from the operation
catalog by `scripts/gen-catalog-doc.mjs` ("MCP operation catalog"), so the
two cannot drift. Paths in the second part are under
`/api/projects/:id`.

| Route | Methods | Notes |
|---|---|---|
| `/api/config` | GET | `{app_name, site_url, signup_open}`; public |
| `/api/signup` | POST | `{email, name, password (≥10 chars)}` → 201 + cookie; 403 `email_not_allowed` or `signup_closed`; 409 `taken` |
| `/api/login`, `/api/logout` | POST | 401 `bad_credentials` |
| `/api/me` | GET | `{id, email, name}` |
| `/api/users` | GET | users of the instance `{id, email, name}` (assignee pickers, 0.6) |
| `/api/personal_api_keys` | GET, POST | POST `{label}` → `{key}` once |
| `/api/personal_api_keys/:id` | DELETE | |
| `/api/oauth/request` | GET | 0.7, cookie only: checks an authorization request's client, redirect, PKCE and resource, and describes it for the Authorize screen |
| `/api/oauth/decide` | POST | 0.7, cookie only: `{request, allow, scope, project_id}` → `{redirect}` with `code` or `error`, plus `state` and `iss` |
| `/api/oauth/grants` | GET | 0.7, cookie only: Connected apps `{id, client, scope, project_id, created_at, last_used_at}` |
| `/api/oauth/grants/:id` | DELETE | 0.7, cookie only: revokes the grant and its tokens |
| `/api/oauth/grants/:id/audit` | GET | 0.7, cookie only: the grant's last 50 changes (`design.md` "MCP safety") |
| `/api/projects` | GET, POST | POST `{name, timezone}` (IANA, checked); 0.5 defaults for `limits`, replay sampling and `error_tracking` |
| `/:id` | GET, PATCH, DELETE | PATCH `{name, timezone, retention_days, anonymize_ips, autocapture_opt_out, session_recording, heatmaps, replay_config, limits, error_tracking, public_demo}`; responses add `cap_state`; DELETE removes the store, its shards, recordings, source maps and (0.7) plots |
| `/reset_token` | POST | new `phc_` token; the old one stops working |
| `/query` | POST | `{query}`, or `{source: "cold", query: TrendsQuery}` (0.6); 400 `invalid_query` |
| `/sql` | POST | `{query, source?: "cold"}` → `{columns, types, results, hasMore, limit, offset}`; 400 `invalid_query` ("SQL") |
| `/events` | GET | `event`, `cursor`, `limit`, `person_id`, `distinct_id`, `properties` (JSON) |
| `/definitions` | GET | event names, property names and types, group types |
| `/property_values` | GET | `type=event|person`, `key`: up to 50 distinct values (persons, or the latest 5000 events) |
| `/stats` | GET | events, persons, events in 24 h, last event time, database bytes (head + shards), shard count |
| `/persons` | GET | `search` (email, name or distinct id), `cursor`; `{results, next, total}` |
| `/persons/:uuid` | GET, DELETE | DELETE `?delete_events=1` also deletes the person's events and recordings |
| `/insights` | GET, POST | `{name, description, query}` → with `short_id`; 0.7 adds the `SQLChart` and `StaticChart` kinds ("Plots") |
| `/insights/:short_id` | GET, PATCH, DELETE | |
| `/dashboards` | GET, POST | `{name, description, date_from, pinned}` |
| `/dashboards/:id` | GET, PATCH, DELETE | GET includes tiles with their insights |
| `/dashboards/:id/tiles` | POST | `{insight_id}` |
| `/dashboards/:id/tiles/:insight_id` | DELETE | |
| `/feature_flags` | GET, POST | `{key, name, active, filters}`; key `[A-Za-z0-9_-]{1,200}`, unique; variants must sum to 100; GET `include_internal=1` also lists internal flags |
| `/feature_flags/:id` | GET, PATCH, DELETE | each change bumps `version` |
| `/feature_flags/local_evaluation` | GET | flag definitions for API users (`protocol.md` 15) |
| `/experiments` | GET, POST | POST `{name, description, feature_flag_key, variants?, metrics, filters?}`; creates the flag (off) when missing |
| `/experiments/:id` | GET, PATCH, DELETE | PATCH fields, or `{action: "launch"|"stop"}`; DELETE keeps the flag |
| `/experiments/:id/results` | GET | Experiments |
| `/surveys` | GET, POST | Surveys |
| `/surveys/:id` | GET, PATCH, DELETE | PATCH fields, or `{action: "launch"|"stop"|"resume"}` |
| `/surveys/:id/results` | GET | Surveys; `?iteration=n` |
| `/actions` | GET, POST | `{name, description, steps}` ("Actions") |
| `/actions/:id` | GET, PATCH, DELETE | |
| `/cohorts` | GET, POST | `{name, description, is_static, filters}`; static: `csv`, `distinct_ids`, `emails` or `person_ids` (JSON) or a `text/csv` body |
| `/cohorts/:id` | GET, PATCH, DELETE | GET has `count`, `last_calculated_at` |
| `/cohorts/:id/calculate` | POST | recalculates now |
| `/cohorts/:id/persons` | GET, POST | members (`cursor`); POST adds to a static cohort (same inputs) |
| `/cohorts/:id/persons/:uuid` | DELETE | removes from a static cohort |
| `/session_recordings` | GET | `person_id`, `distinct_id`, `before` (ms, cursor), `limit` (≤200); `{results, next}`; each `{id, distinct_id, start_time, end_time, recording_duration (s), click_count, keypress_count, console_error_count, start_url, size, chunks, person}` |
| `/session_recordings/:session` | GET, DELETE | DELETE removes the metadata and the R2 chunks |
| `/session_recordings/:session/snapshots` | GET | `{snapshots: [rrweb events]}`, decompressed, time order; with `?paged=1` or `?cursor=<next>`: about 16 MB per page, `{snapshots, next}` (no total cap) |
| `/heatmaps` | GET | `type`, `date_from`, `date_to`, `url_exact` or `url_pattern`, `viewport_width_min/max`, `aggregation` → `{results: [{pointer_relative_x, pointer_target_fixed, client_y, count}]}` |
| `/heatmaps/urls` | GET | pages with heatmap data, most first |
| `/scroll_depth` | GET | `pathname` or `url_exact`, dates → `{pageviews, results: [{percentage, count, share}]}` |
| `/usage` | GET | `days` (default 30): meters, events per day by type, replay, requests, dropped past cap, cost estimate ("Usage limits", 0.5) |
| `/alerts` | GET | `limit` (default 50) → `{results, unread}`, newest first |
| `/alerts/read` | POST | marks all read |
| `/alerts/test` | POST | sends a test alert (email when configured) |
| `/error_issues` | GET | `status`, `search`, `order`, `limit` (default 100), `release`, `assignee` (`me`, `none`, a user id or email) |
| `/error_issues/releases` | GET | releases with their occurrences, issues, first and last seen (0.6) |
| `/error_issues/:id` | GET, PATCH | PATCH `{status, assignee}`; `assignee` is a user's email or id, or null ("Error tracking 0.6") |
| `/error_issues/:id/merge` | POST | `{ids}` (up to 50) merged into this issue |
| `/error_issues/:id/split` | POST | `{fingerprint}` → 201 with the new issue |
| `/error_grouping_rules` | GET, POST | grouping rules ("Error tracking 0.6") |
| `/error_grouping_rules/:id` | PATCH, DELETE | |
| `/error_suppression_rules` | GET, POST | suppression rules (`protocol.md` 22) |
| `/error_suppression_rules/:id` | PATCH, DELETE | |
| `/symbol_sets` | GET, POST, PUT | POST or PUT `?url=<minified file URL>&release=` with the map JSON as the body (≤25 MB) → 201 `{id, url, release, size, replaced, resymbolicated}` |
| `/symbol_sets/:id` | DELETE | |
| `/llm/overview` | GET | `date_from`, `date_to`, `interval`, `model`, `provider` ("LLM analytics") |
| `/llm/traces` | GET | the same filters plus `status` and `search` |
| `/llm/traces/:trace_id` | GET | `ts`; the span tree |
| `/plots` | GET | 0.7: the latest 50 plots ("Plots") |
| `/plots/:plot_id` | GET | 0.7: source, chart settings, data (500 rows), links |
| `/plots/:plot_id/chart.png`, `/chart.svg`, `/data.csv` | GET | 0.7: the image or the full data |
| `/plots/:plot_id/save` | POST | 0.7: `{name, dashboard_id?, new_dashboard?}` → the insight (and dashboard) |

Other Worker routes: the SDK routes of `protocol.md`, the MCP and OAuth
routes of `protocol.md` 23 (0.7), `/_health`
(`{"ok":true}`), `/app.js`, `/app.css`, `/player.js`, `/player.css`, and every other GET path returns
the app shell (history routing). All app responses carry
`X-Content-Type-Options: nosniff` and `Referrer-Policy: same-origin`.

## Screens

Left nav: app name, project switcher, Dashboards, Insights, SQL, Events,
Actions, Persons, Cohorts, Session replay, Heatmaps, Feature flags,
Experiments, Surveys, Settings, Account. Mobile (≤760 px): the
nav becomes a wrapping top bar; tables scroll sideways.

- **Sign in / Sign up** (`/login`, `/signup`): sign-up hidden when
  `signup_open` is false.
- **Dashboards** (`/project/:id/dashboards`, `/:id`): list; a dashboard is
  a grid of insight tiles, each rendered with the dashboard's date range
  (`date_from` overrides the insight's), with add/remove tile and refresh.
- **Insights** (`/insights`, `/insights/new?kind=trends|funnels|retention`,
  `/insights/:short_id`): editor on the left (series or steps with event
  picker, math and property; filters; breakdown; interval; date range;
  compare; display; funnel window and order; retention period, intervals,
  type and events), result on the right: line or bar chart, bold number,
  table or pie (trends); horizontal step bars with conversion % and median
  time (funnels); cohort table shaded by % (retention, no date range).
  Save, rename, add to dashboard.
- **Events** (`/events`): table (event, person, URL or library, time),
  newest first, with Reload, an event-name filter, property filters, rows
  that expand to all properties, and "Load more". With recording on, an
  event with `$session_id` has a ▶ link to its recording.
- **Persons** (`/persons`, `/persons/:uuid`): searchable list with total
  and an "anonymous" tag; person page with properties, distinct ids, first
  and last seen, identified state, recordings, recent events, and "Delete
  person and events".
- **Session replay** (`/replay`, `/replay/:session`): list (person, start,
  duration, clicks, keys, console errors, start URL; newest first, "Load
  more"); recording page with rrweb-player (play, speed, skip inactive,
  full screen), session facts, the session's events with their offset from
  the start, and delete. A session with no full snapshot says so.
- **Experiments** (`/experiments`, `/new`, `/:id`): list with status;
  new-experiment form (name, flag key, variants with splits that must sum
  to 100, metrics editor: conversion funnel steps, event count, or
  property sum); experiment page with Launch / Stop, flag link, exposures,
  and per metric a table (variant, exposures, conversions or total, rate
  or mean, 95% credible interval drawn as a bar, chance to be best, uplift)
  with a "Winner" or "Not significant" tag and the reason.
- **Surveys** (`/surveys`, `/new`, `/:id`, `/:id/edit`): list with status;
  editor (name, popover or API, questions with type, text, optional,
  rating scale and labels, choices, link; display conditions: URL
  contains, triggering event); results page (persons shown, responses,
  dismissed, response rate; per question NPS with promoters, passives and
  detractors and the score distribution, choice bars, or the latest 12 text
  answers) with Edit, Launch / Stop / Resume, Delete.
- **Feature flags** (`/feature_flags`, `/new`, `/:id`): list with release
  summary and an on/off switch; editor with key, description, active,
  condition sets (person property filters and rollout %), and either a
  payload or a variants table (key, rollout %, payload JSON); delete. (The
  API also takes a per-condition `variant` override; the 0.1 editor keeps
  one it finds but does not offer it.)
- **Settings** (`/settings`): project name, time zone, token (copy, reset),
  the snippet for this instance, retention days, discard IPs, autocapture
  off, record sessions, usage (events, persons, last event, database size), other projects
  and a new-project form, delete project (type the name to confirm).
- **Account** (`/account`): signed-in email, personal API keys (create,
  shown once; revoke), sign out.
- 0.3 screens and changes:
  - **SQL** (`/sql`): query box with examples, Run (Ctrl/⌘+Enter), row
    count and time, result table; the last query is kept per project for
    the browser session.
  - **Actions** (`/actions`, `/new`, `/:id`): list with a summary of each
    step; editor with name, description and OR-ed match blocks (autocapture
    with CSS selector, text, href and URL; page view with URL; custom event;
    each with event property filters) and, once saved, a 30-day trend.
  - **Cohorts** (`/cohorts`, `/new`, `/:id`): list (type, persons, last
    calculated); editor: dynamic criteria as OR groups of AND rows (person
    property, performed event, performed action, in cohort; each with
    "not"; behaviour with once / N times and a window), or static upload
    (file or pasted CSV); members table, "Recalculate now", remove person
    (static), delete.
  - **Heatmaps** (`/heatmaps`): page (with a list of pages that have
    data; `*` wildcards), type (clicks, rage clicks, dead clicks, mouse
    moves, scroll depth), total or unique visitors, dates, width (375 to
    1920) and background (live page in a sandboxed frame, a recording's
    first full snapshot, or none); the canvas overlay colours points from
    blue to red; scroll depth as horizontal bars.
  - **Recording**: snapshots load page by page; Console (level, offset,
    text) and Network (offset, method, status, URL, duration) panels from
    the plugin events, rows jump the player; canvas replay when the
    recording has canvas data.
  - **Settings**: "Collect heatmaps" switch and a Session replay form
    (sample rate %, minimum duration, linked flag and variant, console,
    network requests / headers / bodies, canvas with fps and quality, URL
    triggers, URL blocklist, event triggers, trigger matching, masking).
  - **Survey editor**: partial responses; "Who sees it" (person and cohort
    filters, rollout %, linked flag and variant); display conditions (URL
    with match type, CSS selector, devices, wait period, triggering and
    cancel events, triggering action); schedule (once or always; repeat N
    times every D days). **Survey results**: completed / partial /
    abandoned and an iteration picker.
  - **Flag editor**: person or cohort conditions; "Persist the flag value
    across authentication steps". **Insight editor** and experiment
    metrics: each series or step is an event or an action; filters can be
    cohort in / not in.

## Tests

- `tests/vectors.test.ts`: every case in `test-vectors.json` against
  `src/shared` (decoding, tokens, timestamps, ids, flag hash and matching)
  and capture responses over HTTP.
- `tests/store.test.ts`: person scenarios, dedupe, and trends, funnels and
  retention on a small hand-computed dataset (expected numbers written in
  the test), events cursor, flags, purge.
- `tests/http.test.ts`: accounts and sign-up policy, Origin check, capture
  in every body encoding, beacon, errors, CORS, v1, queue to store end to
  end, `/flags` and `/decide`, remote config, token reset.
- `tests/shards.test.ts`: 600 seeded events over 50 days stored as day
  shards, month shards, and half in the legacy table: nine trends, funnel
  and retention queries and full event paging must agree; purge and person
  deletion across shards.
- `tests/replay.test.ts`: the two `/s/` bodies recorded from posthog-js
  1.450.1 (`tests/fixtures/snapshot-requests.json`) → one recording with 2
  chunks, 10 clicks, 4 key presses; snapshots decompressed (no `cv`, full
  snapshot has a document node); delete; recording-off projects drop data.
- `tests/experiments.test.ts`: `lgamma`, the gamma sampler, Monte Carlo
  vs the closed-form P(B > A) for four Beta pairs, determinism; an
  experiment over 200 persons (exposure gating, a person with two variants
  excluded, funnel / count / sum metrics, winner); the 50-exposure rule;
  survey CRUD, `/api/surveys`, remote config and results from the recorded
  survey events (`tests/fixtures/survey-events.json`).
- `e2e/e2e.ts` (`E2E_EMAIL=... npm run e2e` against `npm run dev`): makes
  a project with recording on, an experiment on a multivariate flag and a
  launched survey; serves a customer page on 127.0.0.1 with the Settings
  snippet (plus `opt_out_useragent_filter: true`); Playwright loads it,
  reads flags (exposure), types into a text and a password field, clicks,
  identifies, triggers and answers the survey popover; `posthog-node`
  captures, identifies, aliases and evaluates a flag; then checks stored
  events, persons, a trend, a funnel, retention, the recording (snapshots
  decompressed, password not present), survey results, experiment
  exposures and conversions, and the web app's screens including the
  replay player.
- 0.3 e2e additions: heatmaps on and console/network capture in the
  project; continuity on the experiment flag (the identified visitor must
  count once); a partial-responses survey; the customer page is served as
  `e2e-site.test` (Chromium host-resolver rule) so posthog-js's network
  recorder runs; checks actions (selector + text, URL) in trends and
  funnels, behavioural and CSV cohorts as insight filters, SQL (and a
  rejected write), heatmap clicks, scroll depth, console and network
  plugin events, posthog-node local evaluation with a personal key, and
  the Actions, Cohort, SQL, Heatmaps and Recording console screens.
- `tests/v03.test.ts`: selectors and chains, action matching (SQL and JS
  conditions), cohorts (property, behavioural, multiple, negation,
  nested, static input), streamed funnels against one pass, SQL (grouping,
  person columns, rejects), continuity, survey targeting flags /
  iterations / partial merge, heatmap and scroll aggregation, and HTTP
  local evaluation (401, ETag 304), replay config mapping, SQL route and
  paged snapshots.
- Demo: `scripts/demo-setup.mjs <site> <email> <password>` makes the
  "Acme Store" project with 58 days of seeded data, five insights, a
  dashboard and two flags; `scripts/shots.mjs` takes the screenshots.
  `scripts/demo-02.mjs <site> <email> <password> <project>` adds three
  real recordings, an experiment with 640 seeded exposures and an NPS
  survey with seeded answers; `scripts/shots-02.mjs` takes the 0.2
  screenshots. `scripts/shots-03.mjs <site> <email> <password> <project>
  <dir>` runs 12 posthog-js visitors on a store page (heatmaps, scroll,
  console and network capture), adds actions, cohorts, a cohort flag and a
  targeted survey, and takes the 0.3 screenshots.

## Session replay (`replay.ts`)

- `/s/` decodes the body (`protocol.md` 4, 11), groups `$snapshot` events
  by project and `$session_id`, and per session writes one R2 object
  (gzip JSON array) and computes metadata: start and end (min and max
  rrweb timestamp), clicks (type 3, source 2, `data.type` 2), key presses
  (type 3, source 5), console errors (type 6 `rrweb/console@1` at level
  `error`), first URL (first type 4 `href`), size (JSON bytes), 1 chunk.
  Metadata goes on the queue; `recordReplay` upserts it (min start, max
  end, sums, first URL from the earliest chunk).
- Snapshots are read by listing the session's prefix, gunzipping each
  chunk, undoing field compression (`protocol.md` 11) and sorting by
  timestamp.
- Privacy: posthog-js masks inputs by default (`maskAllInputs`); the
  server does not unmask or add anything. Recording is off per project
  until the owner turns it on.
- Retention: the cron expires recordings whose end is older than the
  replay retention and deletes their R2 prefixes; deleting a person (with
  events) or a project deletes theirs.

## Experiments (`experiments.ts`, `shared/stats.ts`)

**Choice: Bayesian.** It answers the question owners ask ("how likely is
B better?") at any time without fixing a sample size in advance, and
reading results early does not invalidate it the way it does a
fixed-horizon frequentist test. PostHog's public docs
(posthog.com/docs/experiments/statistics-bayesian) describe the same kind
of engine: a flat prior, "chance to win", 95% credible intervals, a 95%
threshold and at least 50 exposures per variant; this build keeps those
user-facing rules. The model differs on purpose: instead of a normal
approximation of the relative effect, each variant gets its exact
conjugate posterior (below) and variants are compared by sampling, which
stays correct for small counts and rates near 0 or 1 and gives "probability
to be best" across more than two variants directly. No PostHog code or
`ee/` content is used.

- Exposure: per person key, the first `$feature_flag_called` with
  `$feature_flag` = the experiment's flag key between start and end (or
  now), variant = `$feature_flag_response`. Persons with two different
  valid variants are excluded and counted in `multiple_variant_persons`.
  Optional `filters` (property filters) restrict exposures and metric
  events.
- Metrics, counting only each person's events at or after their exposure
  and up to the end:
  - **Conversion** (`funnel`, 1-10 steps, window default 14 days): a person
    converts when the ordered funnel matcher (Queries, Funnels) reaches the
    last step. Posterior per variant: Beta(1 + conversions, 1 + exposures −
    conversions).
  - **Count** (`count`): events per exposed person. Posterior of the rate:
    Gamma(shape 1 + total events, rate 1 + exposures).
  - **Continuous** (`continuous`, `math_property`): per-person sum of the
    property (0 for exposed persons without events). Posterior of the
    mean: Normal(sample mean, sample sd / √n) (large-sample approximation
    under a flat prior).
- Comparison: 20,000 joint draws from the variants' posteriors with a
  seeded PRNG (mulberry32; seed 42 + metric index), Marsaglia-Tsang gamma
  sampling, Beta via two gammas, Box-Muller normals. Reported per variant:
  posterior mean, 95% credible interval (2.5th and 97.5th percentiles),
  probability to be best (share of draws where it is highest), expected
  loss, and uplift against the first variant (`control`; relative difference of posterior
  means) with its 95% interval.
- Significance: a metric is significant when one variant's probability to
  be best is ≥ 0.95 and every variant has ≥ 50 exposures; otherwise the
  result says why not.
- Check: for two Beta posteriors with integer parameters the sampler's
  P(B > A) is compared with the exact sum
  Σ_{i<α_B} B(α_A+i, β_A+β_B) / ((β_B+i) B(1+i, β_B) B(α_A, β_A)).
- Result: `{status, date_from, date_to, variants: [{key, exposures}],
  multiple_variant_persons, metrics: [{kind, name, significant, winner,
  reason, variants: [{key, exposures, conversions | count | sum,
  conversion_rate | mean, posterior_mean, credible_interval,
  probability_to_be_best, uplift, uplift_interval, expected_loss}]}]}`.

## Surveys (`surveys.ts`)

- Stored per project in the head; ids are UUIDs; question ids are kept or
  generated. Validation: name; type `popover|api|widget|external_survey`;
  1-20 questions of type `open|link|rating|single_choice|multiple_choice`
  with text; rating `scale` 2, 3, 5, 7 or 10 and `display` number or
  emoji; at least two choices for choice questions. `appearance` merges
  over `{whiteLabel: true}`. `conditions` is stored as sent (posthog-js
  reads `url`, `urlMatchType`, `selector`, `events`, `deviceTypes`).
- Status: draft (no `start_date`), running (`start_date`, no `end_date`),
  complete (`end_date`). `/api/surveys` lists running, unarchived surveys.
- Results read the survey's events from every shard, 5,000 at a time by
  cursor (no total limit; 0.3): shown and dismissed (events, distinct persons);
  responses = `survey sent` events, the latest per `$survey_submission_id`
  (else per event); completed = those without `$survey_completed: false`;
  response rate = persons who responded / persons shown. Per question the
  answer is `$survey_response_<id>`, else the legacy name. Rating:
  distribution over the scale (0-10 for 10, else 1-n), average, and for
  0-10 scales NPS = round(100 × (promoters 9-10 − detractors 0-6) /
  answers). Choice: counts per choice (multiple choice counts each
  selection; answers outside the list are added). Open and link: the latest
  100 answers with person and time.

## Limits (0.3)

- 10 GB per project per month (one shard); `retention_days` bounds the
  total. The head (persons, flags, metadata) has its own 10 GB.
- A query's final aggregation runs in the head with a 30-second CPU
  budget; see "Event shards" for memory guidance.
- The token cache can serve a reset or deleted token, or an old
  recording/survey setting, for up to 10 seconds in other isolates (30 s before 0.6).
- Recording chunks are one per request; snapshots are served in pages of
  about 16 MB (no total cap). The one-shot snapshots route still stops at
  64 MB; the player uses pages.
- Flags without experience continuity hash the distinct id, so a
  visitor's variant can change at identify; such a person is excluded from
  an experiment. Experiment flags have continuity on by default.
- SQL: 10,000 result rows, 200,000 rows or groups per shard, 200,000
  persons scanned for person conditions, 25 s. Times are UTC; `LIKE` is
  case-insensitive; person conditions skip events without a person.
- Heatmap "unique visitors" adds per-shard distinct counts, so a visitor
  seen in two months counts twice.
- Cohort membership of behavioural cohorts is as of the last calculation
  (at most an hour old, or on demand); property-only cohorts are live.
- No data warehouse or exports; the cold tier is reachable from SQL only (see "Cold tier").

## Actions (`shared/actions.ts`, `shared/elements.ts`)

- A step is `{event?, url?, url_matching?: exact|contains|regex, selector?,
  text?, text_matching?, href?, href_matching?, properties?: [event
  property filters]}`; at least one field. Person-property filters belong
  in cohorts, not actions (400).
- `event`, exact or contains `url` (on `$current_url`), exact or contains
  `text` (on `$el_text`) and property filters compile into the shard SQL.
  Selectors, `href` and regex conditions are evaluated in JavaScript in
  the shard (a pre-pass over candidate events that keeps matching ids),
  so no regex or selector text reaches SQL.
- `$elements_chain` is parsed as posthog-js writes it (`tag.class1.class2:
  attr="value"attr2="…";parent…`, first element = the clicked one).
  Selectors support tag, `#id`, `.class`, `[attr]`, `[attr="v"]`,
  `:nth-child(n)`, descendant (space) and child (`>`) combinators, and
  commas; anything else is a 400 when the action is saved. `href` matches
  the first element in the chain that has one.

## Cohorts (`worker/cohorts.ts`)

- Filters are PostHog's PropertyGroup: `{properties: {type: OR|AND,
  values: [groups or criteria]}}`, at most 6 levels and 50 values a
  group. Criteria: `person` (any person filter), `behavioral`
  (`performed_event` = at least once, `performed_event_multiple` with
  `operator` gte/lte/exact/gt/lt and `operator_value`; `event_type`
  events or actions; `time_value` with `time_interval`
  day/week/month/year; optional `event_filters`), and `cohort` (another
  cohort's membership; cycles are a 400). Any criterion can be negated.
- Calculation: for each behavioural criterion, one count per distinct id
  from every shard in its window, summed per person; then each person is
  evaluated and `cohort_people` is replaced in one transaction. On save,
  hourly (cron) and on demand; flags and filters read the stored members.
- Static cohorts take CSV (first column, or a `distinct_id`, `email` or
  `person_id`/`id` column), lists of distinct ids, emails or person uuids;
  entries that match no person are skipped (no persons are created); the
  response says how many were added.
- Filters `{type: "cohort", value, operator: in|not_in}` resolve to the
  member person set in the head (a person filter), so they work in every
  insight kind, experiment metrics, flags (via `/flags`) and survey
  targeting. Property-only cohorts are evaluated from person properties
  directly (live) and are sent to posthog-node for local evaluation.

## SQL (`worker/sqlquery.ts`)

- A hand-written lexer and parser produce an AST for one `SELECT … FROM
  events|persons [WHERE] [GROUP BY] [HAVING] [ORDER BY] [LIMIT] [OFFSET]`.
  Identifiers are resolved against a fixed column map (`event`,
  `distinct_id`, `timestamp`, `uuid`, `properties.x` / `properties['x']`,
  `person_id`, `person.properties.x`; for persons `id`, `created_at`,
  `properties.x`, `is_identified`), functions against a whitelist
  (`now`, `today`, `toDate`, `toDateTime`, `toStartOfHour/Day/Week/Month`,
  `toIntervalMinute/Hour/Day/Week/Month`, `toString`, `toInt`, `toFloat`,
  `lower`, `upper`, `length`, `substring`, `trim`, `position`,
  `startsWith`, `endsWith`, `concat`, `coalesce`, `ifNull`, `if`, `round`,
  `floor`, `ceil`, `abs`, `greatest`, `least`). Values are always bound
  parameters.
- Event queries: the time range is read from `timestamp` conditions to
  pick shards; each shard runs the compiled SQLite (rows, or partial
  aggregates per group: counts, sums, min/max, distinct value lists for
  `uniq`), and the head merges groups, applies `HAVING`, `ORDER BY`,
  `LIMIT`. Person conditions become a distinct-id list from the head;
  grouping or `count(DISTINCT person_id)` by person resolves distinct ids
  in the head.
- Also served as `/query` `{kind: "HogQLQuery" | "SQLQuery", query}`.

## Heatmaps (`worker/heatmaps.ts`)

- Shards expand `$heatmap_data` with `json_each` for `$$heatmap` events in
  range, keep points of the requested `type` and URL (exact, or `LIKE` from
  `*`), and group by `round(100 × x / $viewport_width)`, `y / 16`,
  `target_fixed`; the head adds counts (and per-shard distinct ids for
  unique visitors). `$$heatmap` events are hidden from Events queries
  unless named.
- Scroll depth groups page views (`$pageview` and `$pageleave` carrying
  `$prev_pageview_max_scroll_percentage`, filtered by
  `$prev_pageview_pathname`) into 5 % buckets and reports "at least"
  shares.
- The UI draws a blurred circle per point on a canvas the size of the page
  at the chosen width, colours it by intensity and lays it over the
  background, scaled to fit.

## Flags: local evaluation and continuity

- `flagDefinitions(send_cohorts)` returns every flag (hidden survey flags
  included, because posthog-js and posthog-node look them up) and the
  property-only cohorts they reference, closed over nested cohorts, in
  flag-filter form. Responses carry a SHA-1 ETag.
- `/flags` evaluation gets a context: the person's cohort memberships (on
  demand) and hash key overrides for continuity flags (`protocol.md` 16).

## Survey targeting (`worker/surveys.ts`)

- Saving a survey with `targeting_flag_filters` creates or updates the
  hidden flag `survey-targeting-<first 12 hex of the id>`; the internal
  flag `<same>-custom` exists for every survey whose schedule is not
  `always`.
  Both carry `internal = <survey id>`, are omitted from the flag list
  unless `include_internal=1`, and are deleted with the survey. Iteration
  changes rewrite the internal flag's property keys at most once a minute.
- `conditions` are validated (URL regexes compile; device types are
  Desktop, Mobile, Tablet; wait period 0-3650) and action triggers are
  served with their steps.
- Results merge `survey sent` events per `$survey_submission_id` (latest
  non-empty answer per question), count completed vs partial, read
  `survey abandoned`, and group by `$survey_iteration`.

## Replay settings (`worker/replay.ts`)

- `replay_config` is validated (sample rate 0-1, minimum duration up to an
  hour, regexes compile, at most 50 triggers, canvas fps 0-12, quality
  0-1) and mapped to posthog-js's fields (`protocol.md` 18). Network timing
  also turns on `capturePerformance.network_timing`.

## Streaming funnels (`worker/query.ts`)

- Pass 1: every shard returns `[distinct_id, matching events]` for the
  funnel's step events. If the total is at most 100,000 the funnel runs in
  one pass. Otherwise distinct ids are grouped by person (so a person
  never spans batches) and packed into batches of at most 100,000 rows;
  pass 2 runs the funnel for each batch (shards filter by the batch's
  distinct ids) and sums the per-step counts, conversion times and
  breakdowns. Experiments use the same path.

## Cold tier (Basin; `worker/cold.ts`, 0.4)

Optional. A full, append-only copy of every event in an Apache Iceberg
table in R2, for cheap long-term storage and warehouse-style SQL.

- Write path: after `store.ingest`, the queue consumer calls
  `COLD_STREAM.send(records)` with one record per event:
  `project_id` int64, `uuid`, `event`, `distinct_id` strings, `timestamp`
  (RFC 3339, the event time), `ts` int64 (the same time in epoch ms) and
  `properties` (JSON string). If the send throws, the batch is retried;
  the head's `ingest_log` keeps the hot side exact, so the cold copy is at
  least once (a retried batch can appear twice).
- Basin setup (operator, once): an R2 bucket with Basin Catalog enabled;
  a stream with that schema, Worker binding on and HTTP off; a Basin
  Catalog sink (Parquet, zstd, roll interval 60 s) to `namespace.table`;
  a pipeline `INSERT INTO <sink> SELECT * FROM <stream>`; catalog
  compaction and snapshot expiration on. The sink adds `__ingest_ts` and
  partitions by its day.
- One API token serves the sink, the catalog's maintenance credential and
  the Worker's `BASIN_TOKEN`: Workers R2 Data Catalog Write and Workers R2
  SQL Read on the account, and Workers R2 Storage Bucket Item Write on the
  cold bucket only. (A token whose every group is scoped to the bucket is
  refused by the sink with code 1012.)
- Read path: the SQL editor's "Cold" source. `sqlquery.ts` parses and
  resolves the query (`prepareSelect`, shared with the hot engine);
  `compileCold` turns the AST into one DataFusion-dialect statement over
  `BASIN_TABLE`:
  - every select item becomes `<expr> AS cN` and is mapped back to its
    name; `LIMIT` is sent as limit + 1 to report `hasMore`;
  - `timestamp` maps to `ts`, so datetimes are epoch ms exactly as in the
    hot engine (results typed DateTime come back as ISO strings);
  - `properties.a.b` is `json_get_str(properties, 'a', 'b')`, or
    `json_get_float` where a number is expected (arithmetic, `sum`/`avg`,
    comparison with a number);
  - functions map to DataFusion (`uniq` → `approx_distinct`,
    `uniqExact` → `COUNT(DISTINCT)`, `countIf`/`sumIf` → `SUM(CASE …)`,
    `toStartOfWeek` keeps Sunday weeks, `toStartOfMonth` via
    `date_trunc`); `ILIKE` is `lower(a) LIKE lower(b)`;
  - strings and property keys are quoted literals; identifiers come only
    from the fixed column set, so nothing typed is passed through;
  - the WHERE clause always starts with `project_id = <id>` and, when
    `retention_days > 0`, `timestamp >= to_timestamp_millis(cutoff) AND
    ts >= cutoff`; the user's condition is ANDed after them in
    parentheses. `project_id` is not a user-visible column.
- The Worker POSTs `{warehouse, query}` to
  `https://api.sql.cloudflarestorage.com/api/v1/accounts/<BASIN_ACCOUNT_ID>/basin-sql/query/<BASIN_BUCKET>`
  with `Authorization: Bearer <BASIN_TOKEN>`; the answer is
  `{success, errors, result: {schema, rows: [{cN: value}], metrics:
  {bytes_scanned, files_scanned}}}`. Errors become 400 `invalid_query`
  (`Basin SQL: …`); a missing table (before the first roll) is an empty
  result. 25 s timeout, 10,000 rows.
- Retention: the hot shards are purged daily as before; cold rows are
  filtered out of every cold query once older than the project's
  retention. Basin SQL cannot delete, so the Iceberg files are not
  rewritten by the app. Physically removing old rows (or a deleted
  project's rows) needs an Iceberg engine (`DELETE FROM … WHERE ts <
  cutoff`, then snapshot expiration). Project ids are never reused
  (`AUTOINCREMENT`), so a deleted project's rows are unreachable.
- Not in 0.4: insights over the cold tier, a hot window shorter than
  retention (the shards stay the source for every screen).
- Costs: stream ingress is free; sink output, Basin SQL scans and R2
  storage are billed by usage beyond the Workers Paid inclusions.


## Usage limits (`worker/usage.ts`, `shared/sample.ts`, 0.5)

`projects.limits` (JSON; null = no limits, the pre-0.5 behaviour):

| field | meaning | new projects |
|---|---|---|
| `events_monthly` | accepted events per UTC month, null = no cap | 1,000,000 |
| `replay_recordings_monthly` | new session recordings per UTC month | 5,000 |
| `replay_bytes_monthly` | gzip bytes of replay stored per UTC month | 5 GiB |
| `over_cap` | `drop` or `sample` | `drop` |
| `over_cap_sample_rate` | share kept past a cap in sample mode | 0.1 |
| `autocapture_sample_rate` | share of sessions whose `$autocapture` is kept | 0.5 |
| `alert_emails` | alert recipients; empty = every user | [] |
| `spike_alerts`, `spike_factor` | daily spike alert and its factor | true, 3 |

New projects also get `replay_config.sample_rate = 0.25` (the posthog-js
client-side replay sample) and `error_tracking = 1`.

Enforcement has two layers:

1. **Exact, in the project store.** `ingest()` dedupes, then
   `applyEventCap()` walks the fresh events in order against this month's
   accepted count (`usage_daily`, cached in memory): under the cap an
   event is kept; past it, it is dropped, or kept when `over_cap` is
   `sample` and `sampled('cap:' + distinct_id, rate)`. Dropped events are
   written to `ingest_log` (so retries do not recount) and counted as
   `dropped`. `recordReplay()` does the same per chunk: a chunk of a new
   session past the recordings cap, or any chunk past the bytes cap, is
   refused (sample mode keeps `sampled('cap:' + session_id)`), and the
   queue consumer deletes the refused R2 objects.
2. **Short-cut at the edge.** After a batch the store compares the month
   totals with the caps and writes `{month, events, replay}` to
   `projects.cap_state` when it changes. Capture reads it from the cached
   project row (up to 10 s per isolate since 0.6; a PATCH clears the cache of the
   isolate that served it). In drop mode capture keeps nothing and answers
   `quota_limited` (`protocol.md` 20); `/s/` refuses snapshots and answers
   `["recordings"]`; remote config turns session recording and exception
   autocapture off. In sample mode the edge applies the same hash. A state
   from an earlier month means "not capped", so caps reset by themselves.
   Since 0.6 events, requests and replay uploads dropped at the edge are
   counted ("Edge usage counters" below).

Autocapture sampling runs only at the edge:
`sampled('ac:' + ($session_id ?? distinct_id), autocapture_sample_rate)`,
so a session keeps all or none of its clicks. `sampled(key, rate)` is
FNV-1a 32-bit of the key / 2^32 < rate (`test-vectors.json` "sampling").

Changing `limits` (PATCH) calls `ProjectStore.refreshCaps()`, which reloads
the row and rewrites `cap_state`, so raising a cap lifts it at once.

### Usage counting

`usage_daily (day, kind, name, count, bytes, dropped)` in the head, by UTC
day the event was received:

- `kind = 'event'`, `name` = event name (at most 200 names a day, then
  `(other)`): accepted count, approximate JSON bytes, dropped count.
- `kind = 'requests'`: capture requests, counted as distinct receive times
  in a batch (every event of one request shares `received_at`).
- `kind = 'replay'`, `name = 'recordings'`: new recordings, gzip bytes
  stored, refused chunks; `name = 'chunks'`: uploads (R2 writes).
- `kind = 'email'`: alert emails sent.

Rows older than 400 days go with the daily retention run.

## Cost estimate (`estimateCost` in `worker/usage.ts`)

The Usage screen projects month-to-date usage to the full month
(`× days in month / days elapsed`) and prices it with Cloudflare's public
list prices (`PRICES`, read 2026-11-19 from the Workers, Durable Objects,
Queues, R2, Pipelines and Email Service pricing pages): Workers requests
and CPU, Queue operations (3 per message), Durable Object requests and
duration, SQLite rows written and read, SQLite storage (the store's
`databaseSize` plus shards), R2 storage (replay + source maps) and
operations, alert emails, and the Pipelines sink when the cold tier is on.
Modelling assumptions (`ASSUMPTIONS`): 3 ms CPU per request at the edge and
again in the consumer, 2 Durable Object requests and 10 ms at 128 MB per
queue message, 8 rows written and 5 read per event, 2 R2 reads per
recording. Two totals: list price, and after the Workers Paid plan's
included usage assuming the project is the only usage on the account. The
screen says it is an estimate and lists what is not counted.

## Alerts (`worker/alerts.ts`, 0.5)

`alerts (id, kind, title, body, link, created_at, read_at, email_status)`
in the head. Kinds: `usage_threshold` (50/80/100% of each cap, once per
month and cap, keyed in `meta`), `usage_spike` (daily cron
`checkSpike()`: yesterday's events over `spike_factor` × the mean of the
7 days before and at least 100; once per day), `error_new`,
`error_regression` (not for suppressed issues), `test`.

`raise()` stores the alert, then, when `EMAIL` and `ALERT_EMAIL_FROM` are
set, sends one email per recipient (the project's `alert_emails`, else all
users) with `env.EMAIL.send({from, to, subject, text, html})`, at most 20
alert emails per project per UTC day (test alerts excepted); the result
("sent to 2", an error code such as `E_SENDER_NOT_VERIFIED`, or "off") is
kept in `email_status`. The sender domain must be onboarded to Cloudflare
Email Sending (DNS records on the zone) and the Worker needs the
`send_email` binding; nothing else changes without them.

## Error tracking (`worker/errors.ts`, `shared/sourcemap.ts`, 0.5)

Tables in the head:

```sql
CREATE TABLE error_issues (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'active',
  type TEXT NOT NULL, message TEXT NOT NULL, top_frame TEXT, first_seen INTEGER, last_seen INTEGER,
  occurrences INTEGER NOT NULL DEFAULT 0, users INTEGER NOT NULL DEFAULT 0, resolved_at INTEGER,
  regressions INTEGER NOT NULL DEFAULT 0, sample TEXT, sample_uuid TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE error_occurrences (uuid TEXT PRIMARY KEY, issue_id TEXT NOT NULL, ts INTEGER NOT NULL, distinct_id TEXT NOT NULL,
  session_id TEXT, url TEXT, handled INTEGER);                  -- trimmed by retention
CREATE TABLE error_issue_users (issue_id TEXT NOT NULL, distinct_id TEXT NOT NULL, PRIMARY KEY (issue_id, distinct_id));
CREATE TABLE symbol_sets (id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, path TEXT NOT NULL, r2_key TEXT NOT NULL,
  size INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
```

Ingest (`ProjectStore.ingest`, before the shard insert): for each kept
`$exception`, `symbolicate()` resolves frames with source maps (R2
`sourcemaps/<project>/<uuid>.map`, parsed maps cached per store, 8 at a
time), `fingerprintOf()` computes the fingerprint, and the issue row is
created if missing (uuidv7 id) so the event is stored with
`$exception_issue_id`. In the ingest transaction `recordOccurrence()`
inserts the occurrence by event uuid (idempotent) and only then updates
counts, users, first/last seen, the latest exception list (`sample`) and
the status: an occurrence after `resolved_at` sets it back to `active` and
adds a regression. The cold tier receives the enriched event.

Fingerprint: see `spec.md` R28 and `test-vectors.json` "fingerprints".
Filenames drop scheme, host, query and build hashes (`app.3f9a2c1b.js`,
`index-B7xQ2kLp.js`); messages without a stack drop numbers, uuids, hex and
quoted values.

Symbolication: `decodeMap()` decodes VLQ `mappings` per generated line;
`originalPosition()` binary-searches the last segment at or before the
column. The original function name comes from the caller frame's mapped
name (call sites are mapped to the callee identifier); a frame without a
mapped caller (e.g. an async function after `await`) takes the nearest
enclosing declaration's name from `sourcesContent`. Source paths lose `webpack://` and leading `./` / `../`.

## Screens (0.5)

- **Usage** (`/project/:id/usage?days=7|30|90`): meters, events per day
  stacked by event type (top 8 + other) with a table, replay per day, the
  cost table with notes, and the alert list (mark read, send test alert).
  The navigation shows the unread count as a badge (cached a minute).
- **Error tracking** (`/project/:id/errors`, `/errors/:issue`): R28.
- **Settings** gains "Usage limits and alerts" and "Error tracking"
  (exception autocapture switch, source maps list, upload command).

## HTML fallback (`worker/routing.ts`, 0.6)

`wantsApp(method, path, accept)`: `GET`/`HEAD` only; never for `/api`,
`/static`, `/i`, `/s`, `/e`, `/batch`, `/capture`, `/track`, `/engage`,
`/flags`, `/decide`, `/array`, `/_health` or a path with a file extension;
not when `Accept` names `application/json` without `text/html` or `*/*`.
Otherwise the Worker answers the app's HTML, so deep links such as
`/project/3/llm/traces/<id>` load the app and the client router draws the
screen. `routing.ts` is a separate module because the Worker entry module
may only export handlers and classes.

## Public demo (`worker/api.ts`, 0.6)

`PUBLIC_DEMO=1` (var; any other value is off). A request to `/api/*`
without a session or personal key goes to `demoApi()` instead of 401:

- `GET /api/me` → `{id: 0, email: null, name: "Demo visitor", demo: true}`;
  `/api/personal_api_keys` → `[]`; `/api/users` → ids and names only;
  `/api/projects` → projects with `public_demo = 1`.
- `/api/projects/:id/*` exists only for `public_demo` projects (404
  otherwise). `GET`/`HEAD` and `POST /query`, `POST /sql` run through the
  normal owner handler with a visitor user (id 0); anything else, plus
  `/feature_flags/local_evaluation` and `/alerts/test`, throws 403
  `demo_read_only`.
- `redact()` walks the JSON response: strings equal to a project token
  become `phc_demo_token_hidden`; any instance user's email or any alert
  recipient inside a string becomes `owner@hidden`; `alert_emails` arrays
  become `[]`. `created_by`, `assignee_email` and an `assignee` object's
  `email` always become `owner@hidden`, even when that account is no longer
  in D1 (a demo seeded by a temporary account that was removed afterwards).
- Sign-up and sign-in are unchanged (`ALLOWED_EMAILS` applies). A signed-in
  user never goes through `demoApi()`.

The web app reads `me.demo`: a banner, "Sign in" instead of Account, and a
MutationObserver that disables buttons whose label starts with a write
verb (New, Save, Delete, Merge, Resolve, …), hides `/new` and `/edit`
links and disables Settings inputs; the API wrapper refuses writes locally
with the same message. Owners pick demo projects with the "Public demo"
switch in Settings (shown only when `cfg.public_demo`).

## Edge usage counters (`worker/meter.ts`, 0.6)

`meter(env, ctx, pid, kind, n)` adds to an in-memory per-isolate,
per-project counter: `flags` (`/flags`, `/decide`, flag definitions, local
evaluation), `config` (`/array/<token>/config(.js)`), `api` (owner API
calls on a project), `edge_dropped_events`, `edge_dropped_requests`
(nothing in the request was kept) and `edge_dropped_replay`. The first
count for a project, and then any count at least 2 s after the last flush
or with 200 pending, flushes with `ctx.waitUntil(store.recordEdgeUsage(day,
counts))`, never delaying the response. `recordEdgeUsage` bumps
`usage_daily` rows `requests/flags|config|api` and
`edge_dropped/events|requests|replay`. Counts left in an isolate that is
evicted before its next flush are lost, so the numbers are close
approximations; store-side counts (accepted, dropped in the store,
suppressed) stay exact.

`usage()` adds `month_to_date.flag_requests`, `config_requests`,
`api_requests`, `edge_dropped_*`, `suppressed_exceptions`, and
`dropped_past_cap = {events: store-dropped + edge-dropped events, requests:
edge-dropped requests, replay_uploads: refused chunks + edge-refused
uploads}`. `estimateCost` counts every Worker request (capture + flags +
config + API + edge-dropped) for Workers requests and CPU, and weights
Durable Object requests per kind (`ASSUMPTIONS`: 1 per flag request, 3 per
config request, 2 per API request). The Usage screen leads with the list
price; the "After Workers Paid included allowance" toggle assumes this is
the only workload on the account.

## Error tracking 0.6 (`worker/errors.ts`, `worker/store.ts`)

Schema additions in the head:

```sql
ALTER TABLE error_issues ADD first_seen_release TEXT, last_seen_release TEXT, assignee_id INTEGER, assignee_email TEXT, merged_into TEXT;
ALTER TABLE error_occurrences ADD release TEXT, fingerprint TEXT, exception TEXT, raw TEXT, resolved INTEGER NOT NULL DEFAULT 1;
CREATE TABLE error_fingerprint_aliases (fingerprint TEXT PRIMARY KEY, issue_id TEXT NOT NULL, original_issue_id TEXT, created_at INTEGER NOT NULL);
CREATE TABLE error_grouping_rules (id INTEGER PRIMARY KEY, position INTEGER NOT NULL, field TEXT NOT NULL, match TEXT NOT NULL,
  pattern TEXT NOT NULL, key TEXT NOT NULL, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE error_suppression_rules (id INTEGER PRIMARY KEY, rule TEXT NOT NULL, description TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE symbol_sets (id TEXT PRIMARY KEY, release TEXT NOT NULL DEFAULT '', ref TEXT NOT NULL, path TEXT NOT NULL, r2_key TEXT NOT NULL,
  size INTEGER NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, UNIQUE (release, ref));
```

- **Issue lookup.** `issueFor(fp)` checks `error_issues.fingerprint`, then
  `error_fingerprint_aliases`, and follows `merged_into`. Merge sets the
  merged issues' `status = 'merged'`, `merged_into`, adds aliases for their
  fingerprints and recounts the primary from `error_occurrences`; split
  moves occurrences with one fingerprint to the issue that owned it
  (restoring it if it was merged) or a new one, removes the alias and
  recounts both.
- **Fingerprint order.** `$exception_fingerprint` (`custom:<value>`), then
  the first enabled grouping rule that matches (`rule:<key>`; `type` and
  `value` test any exception in the list, `filename` and `function` any
  frame; regex patterns at most 200 characters, compiled once), then the
  default fingerprint.
- **Suppression.** Rules are cleaned into posthog-js's wire shape and sent
  in remote config. At ingest, after the cap, `suppressed(rules, list)`
  drops matching `$exception` events (written to `ingest_log`, counted as
  `suppressed`). Operators mirror posthog-js: `exact`/`is_not` compare
  strings (a list value matches any item), `icontains`/`not_icontains`
  are case-insensitive, `regex`/`not_regex` use JavaScript regexes; `AND`
  needs every value to match, `OR` any; a value matches if any exception's
  type (or message) matches.
- **Releases.** `releaseOf(props)`; maps are looked up for `(release,
  ref)` then `('', ref)` (and the same path rules as 0.5).
- **Retroactive symbolication.** Each occurrence stores its exception list
  as stored (`exception`) and, when frames were left unresolved, the raw
  list (`raw`, `resolved = 0`). After an upload, `resymbolicate(ref,
  release)` selects up to 2,000 unresolved occurrences from the last 30
  days whose raw list mentions the file's basename (and release when
  given), symbolicates them again, updates the occurrence, the issue's
  sample and top frame, and adds the resolved list's default fingerprint
  as an alias of the issue so later, already-resolved occurrences group
  with it. Events in the shards are not rewritten.
- **Server stacks.** Frames with a `platform` that is not JavaScript or
  Node (posthog-python `python`, posthog-go, posthog-rs) are never sent to
  source-map lookup; they keep `module`, `pre_context`, `context_line`
  and `post_context` as sent, and the issue page shows them like resolved
  frames with a platform tag.
- **Index maps.** `validateMap` accepts `sections` (sorted, non-overlapping
  `offset {line, column}`, inline `map`, no nesting, no `url`);
  `decodeSections` shifts each section's segments by its offset (column
  offset on the section's first line only) and concatenates sources
  (`test-vectors.json` "source_map_sections").

## LLM analytics (`worker/llm.ts`, `shared/llm-pricing.ts`, 0.6)

Ingestion: the capture handlers accept `/i/v0/ai/batch` (legacy body,
`$ai_*` events only), `/i/v1/ai/events` (v1 body; other events get
`{result: "drop", details: "misrouted_event"}`) and `/i/v0/ai`
(multipart/form-data, Bearer token, optional `Content-Encoding: gzip`,
exactly one `event` part and at most one `event.properties` part merged
into the event's properties; anything else is 400). They then go through
the same normalize, gate and queue path as every event; no separate store.

Queries: `EventShard.llm(spec)` selects `$ai_generation`, `$ai_embedding`,
`$ai_span`, `$ai_trace` (and other `$ai_` events) in a time range with
`json_extract` of 19 properties (`eventsql.ts` `LLM_PROPS`, each aliased),
optionally one trace and the full properties. The head fans out over the
range's shards (at most 200,000 rows) and `llm.ts` builds:

- `llmOverview`: totals (generations, embeddings, traces, users, tokens,
  cost, priced/unpriced calls, p50/p95 latency, errors, error rate),
  per-interval series (generations, errors, cost, tokens) in the project's
  time zone, and a model × provider table.
- `llmTraces`: rows grouped by `$ai_trace_id` (a call without one is its
  own trace), the trace name from the `$ai_trace` event or the root span,
  models, providers, spans, tokens, cost, latency (`$ai_trace` latency or
  the span extent), status and first error; filters model, provider,
  status, search; facets.
- `llmTrace`: ±1 day around `?ts=` (else the last 90 days); nodes linked
  by `$ai_parent_id` to `$ai_span_id` (a parent equal to the trace id means
  top level), each with `offset_ms` from the earliest start (start =
  timestamp − latency) for the waterfall, inputs and outputs clipped at
  100 KB, the trace's input and output state, and the person.

An error is `$ai_is_error` true, an HTTP status ≥ 400 or an `$ai_error`.
Cost: `costOf()` (`spec.md` R31); prices are USD per million tokens, matched
by the normalized model id (lower case, no provider prefix, no date or
version suffix) or the longest known prefix.

## Cold Trends (`buildColdTrends` in `worker/cold.ts`, 0.6)

For a TrendsQuery with `source: "cold"` the range and buckets come from
the same `resolveRange`/bucket code as the hot engine (time zone aware),
clamped to the retention window. Each series becomes

```sql
SELECT CASE WHEN ts < <b1> THEN 0 WHEN ts < <b2> THEN 1 … ELSE n END AS b, COUNT(*) AS c
FROM <table> WHERE project_id = <id> AND timestamp >= to_timestamp_millis(<cutoff>) AND ts >= <cutoff>
  AND ts >= <from> AND ts < <to> AND event = '<event>' AND <property filters> GROUP BY 1 ORDER BY 1
```

with `COUNT(DISTINCT distinct_id)` for `dau` and
`COUNT(DISTINCT json_get_str(properties, '$session_id'))` for
`unique_session`. Bucket boundaries are literal epoch ms, so DST and
month lengths match the hot engine; at most 400 buckets. Property filters
reuse the cold SQL compiler's quoting. Results have the hot Trends shape
plus `source: "cold"` and `scanned`. A missing table answers empty
series.

## Cold tier: retention and pruning (`scripts/cold-prune.py`, 0.6)

Retention in the cold tier is enforced at query time (every statement
carries the project and cutoff conditions). Physical deletion runs outside
the Worker: `cold-prune.py` loads the table from the R2 Data Catalog REST
endpoint with PyIceberg (`RestCatalog(warehouse, uri, token)`), deletes
`ts < now - retention_days` (optionally `AND project_id = <id>`) with an
Iceberg row-level delete, and with `--expire-older-than-days` expires old
snapshots so R2 Data Catalog's snapshot expiration and compaction reclaim
the files. `--dry-run` counts matching files and rows. The token comes
from `R2_CATALOG_TOKEN` (or `CLOUDFLARE_API_TOKEN`) and is never printed.
`scripts/cold-prune.workflow.example.yml` runs it weekly in GitHub Actions
with the token as a repository secret. Tests: `python3 -m unittest
scripts/test_cold_prune.py`.

## Screens (0.6)

- **LLM analytics** (`/project/:id/llm`, `?tab=traces`,
  `/llm/traces/:trace_id?ts=`): R31.
- **Error tracking**: release and assignee filters, Releases and Assignee
  columns, checkboxes with "Merge selected"; the issue page adds releases,
  an assignee picker, fingerprints with Split, merged issues and release
  per occurrence. Settings adds grouping rules, suppression rules and the
  release column for source maps.
- **Usage**: "Dropped past cap", "Requests this month" by type, list-price
  headline with the included-allowance toggle.
- **Insight editor (Trends)**: Source (Hot / Cold) when the cold tier is
  on.
- **Public demo**: banner, Sign in link, write controls disabled.

## Tests (0.6)

`tests/v06.test.ts` (24 tests: HTML fallback; public demo; usage counters,
cost and the 10 s cache; index maps; releases, grouping and suppression
rules and server stacks as units; retroactive symbolication, merge, split,
assignment and rules over HTTP; `symbol_sets` keyed by release; LLM
pricing, endpoints, overview, traces and trace; cold Trends) and the 0.6
vectors in `tests/vectors.test.ts`. The e2e adds 0.6 checks (HTML
fallback, server stacks through `/batch/`, rules in remote config,
retroactive symbolication, merge/split/assign, LLM ingestion through
posthog-node, batch and multipart with the overview and trace screens,
usage counters and dropped-past-cap, cold Trends degrading, and the public
demo as a signed-out browser when `PUBLIC_DEMO=1`).

## MCP endpoint (`worker/mcp/server.ts`, 0.7)

Layout:

```
src/worker/mcp/   server.ts     JSON-RPC, protocol versions, routing of methods
                  catalog.ts    operations: name, title, description, class, route, input schema, examples
                  tools.ts      the 15 tools; call_* resolve an operation and run it
                  search.ts     search and fetch (OpenAI's shapes) over saved items
                  confirm.ts    confirmation tokens and elicitation forms
                  trace.ts      MCP_TRACE logging (R38), tokens stripped
                  analysis.ts   explain_change, verify_installation
                  prompts.ts    prompts and the docs resources' text
src/worker/oauth.ts             authorization server (R34)
src/worker/plots.ts             plot storage, routes, save_plot
src/shared/chart.ts             renderChart(model, options) → SVG string (pure, unit-tested)
src/shared/replay-panels.ts     console and network rows from rrweb events (used by app.ts and MCP)
src/worker/png.ts               SVG → PNG with resvg-wasm and the bundled font
```

- `index.ts` routes `POST /mcp` and `POST /mcp/demo` before `/api/`.
  `server.ts` reads one JSON-RPC message per POST. A batch (allowed only
  in 2025-03-26) gets `-32600`; no known client sends one. Notifications
  and responses get 202 with no body. Requests always get
  `application/json`, whatever the `Accept` header lists, even with a
  `progressToken`: heavy calls are bounded by the same time limits as
  `/query` and `/sql`, and a stream would be one more thing for each
  client to get right. Nothing is kept between requests, so any isolate
  can answer.
- Version, as R33 lists: `server.ts` picks the revision from
  `_meta["io.modelcontextprotocol/protocolVersion"]` (2026-07-28), else
  from the `MCP-Protocol-Version` header, else 2025-03-26. `initialize`
  answers with the client's version if supported, else 2025-11-25,
  `capabilities: {tools: {listChanged: false}, resources: {listChanged:
  false}, prompts: {listChanged: false}}`, `serverInfo` and
  `instructions`. 2026-07-28 results also carry `resultType` and
  `_meta["io.modelcontextprotocol/serverInfo"]`; older results never
  carry fields their revision lacks, because strict clients reject
  them. The tool list is the same for every revision. `outputSchema` and
  `structuredContent` began in 2025-06-18; older clients ignore them and
  read the text item, which is why every result has one.
- What a client supports is read from what it declares: the
  `capabilities` in `initialize` are not stored (there is no session), so
  only the 2026-07-28 per-request `_meta` can turn on form confirmation.
  Everything else (images, resources, prompts) is sent or offered to
  everyone and is safe to ignore.
- Operations run in-process. `api.ts` exports `runApi(env, auth, method,
  path, query, body)`, which builds a `Request` and calls `ownerApi` (signed
  in) or `demoApi` (demo) exactly as `handleApi` does, minus the cookie
  Origin check, which does not apply to bearer tokens. The JSON response
  becomes `structuredContent`. MCP requires that object, so a JSON array
  from the owner API is wrapped as `{results: ...}`. Non-2xx becomes
  `isError` with the same `{error, detail}`. So every rule, limit and
  redaction of the owner API holds over MCP with no second copy.
- `catalog.ts` is the one list of operations. `design.md`'s catalog table
  is written from it by `scripts/gen-catalog-doc.mjs`, so the two cannot
  drift. The parity test:
  - extracts the route patterns from `api.ts` (a `ROUTES` table that
    `ownerApi` already dispatches on, added in task 43);
  - extracts every `api(` and `apiP(` path in `app.ts` with a regular
    expression;
  - checks that each matches a catalog route or an exclusion.

## MCP operation catalog (`worker/mcp/catalog.ts`, 0.7)

The MCP server exposes the owner API as *operations* (`spec.md` R33). This
section lists them and the gaps they fill.

### UI actions that had no API before 0.7

Every button and form in the 0.6 web app calls an `/api` route, so for
writes there was no gap. The gaps are things the browser
computes or draws itself:

1. **Charts.** Insight charts (line, bars, number, funnel bars, retention
   grid), the Usage page's stacked bars and the experiment interval bars
   are SVG drawn in `app.ts`. The API returns numbers only. Filled by
   `plot`.
2. **Recording Console and Network panels.** The browser downloads the
   rrweb snapshots (pages of about 16 MB) and pulls out the
   `rrweb/console@1` and `rrweb/network@1` plugin events. No route returns
   a session's console logs or requests. Filled by `recordings.console`,
   `recordings.network` and `summarize_recording`.
3. **Recording playback.** Watching the replay is visual and has no server
   equivalent. `summarize_recording` gives the agent a text timeline
   instead. Frame images need a server-side browser, which stays out of
   scope.
4. **Heatmap overlay.** The click map is drawn over the live page in a
   frame or a recording's first full snapshot, in the browser. The API has
   the points. An image of points without the page behind them is listed
   under "Not built in 0.7".
5. **Install snippet.** The Settings snippet and its Copy button are built
   in the browser from `api_token` and the page origin. Filled by
   `projects.snippet`.
6. **Dashboard results.** `GET /dashboards/:id` returns tile definitions.
   The browser then runs one `/query` per tile with the dashboard's date
   override applied. There is a route for each step but no single call.
   Filled by `dashboards.get` with `run: true`, and by `plot` with a
   dashboard source.
7. **Usage page totals.** Top events, shares and "Other events" are summed
   in the browser from the raw daily rows of `/usage`. This is minor, and
   `usage.get` adds the same totals.

Things deliberately left out of MCP:

- Sign-up, sign-in and sign-out, which are cookie sessions for a person.
- Personal API key management (`research.md` "Choices made for 0.7",
  "Credentials over MCP").
- `/feature_flags/local_evaluation`, an SDK route that `flags.evaluate`
  replaces for agents.
- Every SDK route in `protocol.md`.
- `chart.png`, `chart.svg` and `data.csv` under a plot. Those are the
  file bytes of `plots.get`, which the `plot` tool already returns, so
  they are not separate operations.

The API can also do a few things the web app cannot, and MCP keeps them:
editing an experiment's fields, deleting a person but keeping their
events, a dashboard's `pinned` and `description`, an insight's
`description`, and uploading source maps (the web app only shows the CLI
command).

### Catalog

Every human action in `src/ui/app.ts`, the route it calls (paths under
`/api/projects/:id` are shortened to start at `/`), and the MCP operation
that does the same. `catalog.ts` holds the same rows, with each
operation's input schema, and the parity test keeps both true (R33).

Class: **R** read (`call_read`), **W** write (`call_write`), **D**
destructive or live-traffic (`call_destructive`, confirmed; R37). The
core tools in the last column of a row are shortcuts to that operation.

| Screen | Human action | Route | Operation | Class |
|---|---|---|---|---|
| (startup) | Load instance settings | `GET /api/config` | `instance.config` | R |
| Account | Who am I | `GET /api/me` | `instance.me` | R |
| Errors, Issue | Assignee pickers | `GET /api/users` | `instance.users` | R |
| Sidebar | List projects | `GET /api/projects` | `projects.list` (`list_projects`) | R |
| Onboarding, Settings | Create project | `POST /api/projects` | `projects.create` | W |
| Settings | Open project | `GET /` | `projects.get` | R |
| Settings | Event and person counts line | `GET /stats` | `projects.stats` | R |
| Settings | Install snippet, Copy | none (built in the browser) | `projects.snippet` (new) | R |
| Settings: Project | Name, time zone | `PATCH /` | `projects.update` | W |
| Settings: Project | Retention, discard IPs, autocapture off, record sessions, heatmaps | `PATCH /` | `projects.update` | D |
| Settings: Session replay | Save replay settings | `PATCH / {replay_config}` | `projects.update` | D |
| Settings: Usage limits | Save limits, remove limits | `PATCH / {limits}` | `projects.update` | D |
| Settings: Error tracking | Exception autocapture switch | `PATCH / {error_tracking}` | `projects.update` | D |
| Settings: Public demo | Show read-only to visitors | `PATCH / {public_demo}` | `projects.update` | D |
| Settings: Danger zone | Reset project API key | `POST /reset_token` | `projects.reset_token` | D |
| Settings: Danger zone | Delete project (type its name) | `DELETE /` | `projects.delete` | D |
| Insight editor | Run trends, funnel, retention (hot or cold) | `POST /query` | `insights.run` (`run_query`) | R |
| Insight editor | See the chart | none (SVG in the browser) | `plots.create` (`plot`) | R |
| Insights | List | `GET /insights` | `insights.list` | R |
| Insight | Open | `GET /insights/:short_id` | `insights.get` | R |
| Insight | Save insight, Save | `POST /insights`, `PATCH /insights/:short_id` | `insights.create`, `insights.update` | W |
| Insight | Delete | `DELETE /insights/:short_id` | `insights.delete` | D |
| Insight, Dashboard | Add to dashboard | `POST /dashboards/:id/tiles` | `dashboards.add_tile` | W |
| Dashboards | List | `GET /dashboards` | `dashboards.list` | R |
| Dashboards | New dashboard | `POST /dashboards` | `dashboards.create` | W |
| Dashboard | Open, tiles run their queries | `GET /dashboards/:id`, then `POST /query` per tile | `dashboards.get` (`run: true`) | R |
| Dashboard | Date range for all tiles | `PATCH /dashboards/:id {date_from}` | `dashboards.update` | W |
| Dashboard | Remove tile (✕) | `DELETE /dashboards/:id/tiles/:insight_id` | `dashboards.remove_tile` | W |
| Dashboard | Delete | `DELETE /dashboards/:id` | `dashboards.delete` | D |
| Events | List, filter, Load more, Reload | `GET /events` | `events.list` | R |
| Pickers | Event and property names | `GET /definitions` | `definitions.get` (`get_schema`) | R |
| Filter editor | Value suggestions | `GET /property_values` | `properties.values` | R |
| Persons | Search | `GET /persons` | `persons.list` | R |
| Person | Open (properties, events, recordings) | `GET /persons/:uuid` (+ events, recordings) | `persons.get` | R |
| Person | Delete person and events | `DELETE /persons/:uuid?delete_events=1` | `persons.delete` | D |
| SQL | Run (hot or cold) | `POST /sql` | `sql.run` (`run_sql`) | R |
| Feature flags | List | `GET /feature_flags` | `flags.list` | R |
| Feature flags | On/off switch | `PATCH /feature_flags/:id {active}` | `flags.update` | D |
| Flag editor | Open | `GET /feature_flags/:id` | `flags.get` | R |
| Flag editor | Create flag, Save flag | `POST /feature_flags`, `PATCH /feature_flags/:id` | `flags.create`, `flags.update` | W while the flag is and stays off, else D |
| Flag editor | Delete | `DELETE /feature_flags/:id` | `flags.delete` | D |
| Experiments | List | `GET /experiments` | `experiments.list` | R |
| Experiment | Open, results | `GET /experiments/:id`, `GET …/results` | `experiments.get`, `experiments.results` | R |
| New experiment | Save as draft (creates the flag, off) | `POST /experiments` | `experiments.create` | W |
| (API only) | Edit an experiment's fields | `PATCH /experiments/:id` | `experiments.update` | W |
| Experiment | Launch, Stop | `PATCH /experiments/:id {action}` | `experiments.launch`, `experiments.stop` | D |
| Experiment | Delete (flag kept) | `DELETE /experiments/:id` | `experiments.delete` | D |
| Surveys | List | `GET /surveys` | `surveys.list` | R |
| Survey | Open, results, iteration | `GET /surveys/:id`, `GET …/results?iteration=` | `surveys.get`, `surveys.results` | R |
| Survey editor | Create survey, Save survey | `POST /surveys`, `PATCH /surveys/:id` | `surveys.create`, `surveys.update` | W while draft, else D |
| Survey | Launch, Stop, Resume | `PATCH /surveys/:id {action}` | `surveys.launch`, `surveys.stop`, `surveys.resume` | D |
| Survey | Delete | `DELETE /surveys/:id` | `surveys.delete` | D |
| Actions | List | `GET /actions` | `actions.list` | R |
| Action editor | Open | `GET /actions/:id` | `actions.get` | R |
| Action editor | Create action, Save action | `POST /actions`, `PATCH /actions/:id` | `actions.create`, `actions.update` | W |
| Action editor | Delete | `DELETE /actions/:id` | `actions.delete` | D |
| Cohorts | List | `GET /cohorts` | `cohorts.list` | R |
| Cohort | Open, members | `GET /cohorts/:id`, `GET …/persons` | `cohorts.get`, `cohorts.members` | R |
| Cohort editor | Create cohort, Save cohort (criteria or CSV) | `POST /cohorts`, `PATCH /cohorts/:id` | `cohorts.create`, `cohorts.update` | W |
| Cohort | Add persons to a static cohort | `POST /cohorts/:id/persons` | `cohorts.add_members` | W |
| Cohort | Remove a member | `DELETE /cohorts/:id/persons/:uuid` | `cohorts.remove_member` | W |
| Cohort | Recalculate | `POST /cohorts/:id/calculate` | `cohorts.calculate` | W |
| Cohort | Delete | `DELETE /cohorts/:id` | `cohorts.delete` | D |
| Session replay | List, Load more, Reload | `GET /session_recordings` | `recordings.list` | R |
| Recording | Open | `GET /session_recordings/:session` | `recordings.get` | R |
| Recording | Play | `GET …/snapshots?paged=1` | `recordings.snapshots` (raw, paged) | R |
| Recording | Console panel | none (parsed in the browser) | `recordings.console` (new) | R |
| Recording | Network panel | none (parsed in the browser) | `recordings.network` (new) | R |
| Recording | Events in this session | `GET /events?properties=[$session_id]` | `events.list` | R |
| Recording | Delete | `DELETE /session_recordings/:session` | `recordings.delete` | D |
| Heatmaps | Pages with data | `GET /heatmaps/urls` | `heatmaps.urls` | R |
| Heatmaps | Clicks, rage, dead clicks, mouse moves | `GET /heatmaps` | `heatmaps.get` | R |
| Heatmaps | Scroll depth | `GET /scroll_depth` | `heatmaps.scroll_depth` | R |
| Usage | Meters, per day, cost, Days picker | `GET /usage` | `usage.get` | R |
| Usage, sidebar badge | Alerts list, unread count | `GET /alerts` | `alerts.list` | R |
| Usage | Mark all read | `POST /alerts/read` | `alerts.mark_read` | W |
| Usage | Send test alert (sends email) | `POST /alerts/test` | `alerts.test` | D |
| Error tracking | List: tabs, search, sort, release, assignee | `GET /error_issues` | `errors.list` | R |
| Error tracking | Release picker | `GET /error_issues/releases` | `errors.releases` | R |
| Issue | Open | `GET /error_issues/:id` | `errors.get` | R |
| Issue | Resolve, Suppress, Reopen, assign | `PATCH /error_issues/:id` | `errors.update` | W |
| Error tracking | Merge selected | `POST /error_issues/:id/merge` | `errors.merge` | D |
| Issue | Split out (confirmed in the UI) | `POST /error_issues/:id/split` | `errors.split` | D |
| Settings: Error tracking | Grouping rules list | `GET /error_grouping_rules` | `errors.grouping_rules.list` | R |
| Settings: Error tracking | Add rule, enable switch | `POST`, `PATCH /error_grouping_rules[/:id]` | `errors.grouping_rules.create`, `.update` | W |
| Settings: Error tracking | Delete rule | `DELETE /error_grouping_rules/:id` | `errors.grouping_rules.delete` | D |
| Settings: Error tracking | Suppression rules list | `GET /error_suppression_rules` | `errors.suppression_rules.list` | R |
| Settings: Error tracking | Add suppression rule, enable switch | `POST`, `PATCH /error_suppression_rules[/:id]` | `errors.suppression_rules.create`, `.update` | D (drops incoming data); disabling is W |
| Settings: Error tracking | Delete suppression rule | `DELETE /error_suppression_rules/:id` | `errors.suppression_rules.delete` | D |
| Settings: Error tracking | Source maps list | `GET /symbol_sets` | `sourcemaps.list` | R |
| (CLI only) | Upload a source map | `PUT /symbol_sets?url=&release=` | `sourcemaps.upload` | W |
| Settings: Error tracking | Delete source map | `DELETE /symbol_sets/:id` | `sourcemaps.delete` | D |
| LLM analytics | Overview, filters | `GET /llm/overview` | `llm.overview` | R |
| LLM analytics | Traces, filters, search | `GET /llm/traces` | `llm.traces` | R |
| Trace | Open | `GET /llm/traces/:trace_id` | `llm.trace` | R |
| Account | Personal API keys | `/api/personal_api_keys` | excluded (`research.md` "Choices made for 0.7", "Credentials over MCP") | |
| Account | Connected apps, Revoke, Authorize screen | `/api/oauth/*` | excluded (credentials) | |
| Sign-in screens | Sign up, sign in, sign out | `/api/signup`, `/api/login`, `/api/logout` | excluded (browser sessions) | |

Agent-only operations (R36), in the same catalog:

| Operation | Core tool | Class |
|---|---|---|
| `plots.create`, `plots.get`, `plots.list` | `plot` | R |
| `plots.save` | `save_plot` | W |
| `insights.explain_change` | `explain_change` | R |
| `recordings.summary` | `summarize_recording` | R |
| `projects.verify_installation` | | R |
| `flags.evaluate` | | R |
| `items.search`, `items.fetch` | `search`, `fetch` | R |
| `playbooks.get` (the prompts' text, for clients without prompts) | | R |

That is 101 parity operations (including `plots.create`) and 10 further

<!-- catalog:generated:start -->

Generated from `src/worker/mcp/catalog.ts`. Do not edit by hand; run `node scripts/gen-catalog-doc.mjs`.

| Operation | Class | Method | Path |
|---|---|---|---|
| `instance.config` | read | GET | `/api/config` |
| `instance.me` | read | GET | `/api/me` |
| `instance.users` | read | GET | `/api/users` |
| `projects.list` | read | GET | `/api/projects` |
| `projects.create` | write | POST | `/api/projects` |
| `projects.get` | read | GET | `/api/projects/:project_id` |
| `projects.stats` | read | GET | `/api/projects/:project_id/stats` |
| `projects.snippet` | read | GET | `/api/projects/:project_id/snippet` |
| `projects.update` | dynamic | PATCH | `/api/projects/:project_id` |
| `projects.reset_token` | destructive | POST | `/api/projects/:project_id/reset_token` |
| `projects.delete` | destructive | DELETE | `/api/projects/:project_id` |
| `insights.run` | read, heavy | POST | `/api/projects/:project_id/query` |
| `plots.create` | read, heavy | POST | `/api/projects/:project_id/plots` |
| `insights.list` | read | GET | `/api/projects/:project_id/insights` |
| `insights.get` | read | GET | `/api/projects/:project_id/insights/:short_id` |
| `insights.create` | write | POST | `/api/projects/:project_id/insights` |
| `insights.update` | write | PATCH | `/api/projects/:project_id/insights/:short_id` |
| `insights.delete` | destructive | DELETE | `/api/projects/:project_id/insights/:short_id` |
| `dashboards.add_tile` | write | POST | `/api/projects/:project_id/dashboards/:id/tiles` |
| `dashboards.list` | read | GET | `/api/projects/:project_id/dashboards` |
| `dashboards.create` | write | POST | `/api/projects/:project_id/dashboards` |
| `dashboards.get` | read | GET | `/api/projects/:project_id/dashboards/:id` |
| `dashboards.update` | write | PATCH | `/api/projects/:project_id/dashboards/:id` |
| `dashboards.remove_tile` | write | DELETE | `/api/projects/:project_id/dashboards/:id/tiles/:insight_id` |
| `dashboards.delete` | destructive | DELETE | `/api/projects/:project_id/dashboards/:id` |
| `events.list` | read | GET | `/api/projects/:project_id/events` |
| `definitions.get` | read | GET | `/api/projects/:project_id/definitions` |
| `properties.values` | read | GET | `/api/projects/:project_id/property_values` |
| `persons.list` | read | GET | `/api/projects/:project_id/persons` |
| `persons.get` | read | GET | `/api/projects/:project_id/persons/:uuid` |
| `persons.delete` | destructive | DELETE | `/api/projects/:project_id/persons/:uuid` |
| `sql.run` | read, heavy | POST | `/api/projects/:project_id/sql` |
| `flags.list` | read | GET | `/api/projects/:project_id/feature_flags` |
| `flags.get` | read | GET | `/api/projects/:project_id/feature_flags/:id` |
| `flags.create` | dynamic | POST | `/api/projects/:project_id/feature_flags` |
| `flags.update` | dynamic | PATCH | `/api/projects/:project_id/feature_flags/:id` |
| `flags.delete` | destructive | DELETE | `/api/projects/:project_id/feature_flags/:id` |
| `experiments.list` | read | GET | `/api/projects/:project_id/experiments` |
| `experiments.get` | read | GET | `/api/projects/:project_id/experiments/:id` |
| `experiments.results` | read | GET | `/api/projects/:project_id/experiments/:id/results` |
| `experiments.create` | dynamic | POST | `/api/projects/:project_id/experiments` |
| `experiments.update` | dynamic | PATCH | `/api/projects/:project_id/experiments/:id` |
| `experiments.launch` | destructive | PATCH | `/api/projects/:project_id/experiments/:id` |
| `experiments.stop` | destructive | PATCH | `/api/projects/:project_id/experiments/:id` |
| `experiments.delete` | destructive | DELETE | `/api/projects/:project_id/experiments/:id` |
| `surveys.list` | read | GET | `/api/projects/:project_id/surveys` |
| `surveys.get` | read | GET | `/api/projects/:project_id/surveys/:id` |
| `surveys.results` | read | GET | `/api/projects/:project_id/surveys/:id/results` |
| `surveys.create` | dynamic | POST | `/api/projects/:project_id/surveys` |
| `surveys.update` | dynamic | PATCH | `/api/projects/:project_id/surveys/:id` |
| `surveys.launch` | destructive | PATCH | `/api/projects/:project_id/surveys/:id` |
| `surveys.stop` | destructive | PATCH | `/api/projects/:project_id/surveys/:id` |
| `surveys.resume` | destructive | PATCH | `/api/projects/:project_id/surveys/:id` |
| `surveys.delete` | destructive | DELETE | `/api/projects/:project_id/surveys/:id` |
| `actions.list` | read | GET | `/api/projects/:project_id/actions` |
| `actions.get` | read | GET | `/api/projects/:project_id/actions/:id` |
| `actions.create` | write | POST | `/api/projects/:project_id/actions` |
| `actions.update` | write | PATCH | `/api/projects/:project_id/actions/:id` |
| `actions.delete` | destructive | DELETE | `/api/projects/:project_id/actions/:id` |
| `cohorts.list` | read | GET | `/api/projects/:project_id/cohorts` |
| `cohorts.get` | read | GET | `/api/projects/:project_id/cohorts/:id` |
| `cohorts.members` | read | GET | `/api/projects/:project_id/cohorts/:id/persons` |
| `cohorts.create` | write | POST | `/api/projects/:project_id/cohorts` |
| `cohorts.update` | write | PATCH | `/api/projects/:project_id/cohorts/:id` |
| `cohorts.add_members` | write | POST | `/api/projects/:project_id/cohorts/:id/persons` |
| `cohorts.remove_member` | write | DELETE | `/api/projects/:project_id/cohorts/:id/persons/:uuid` |
| `cohorts.calculate` | write | POST | `/api/projects/:project_id/cohorts/:id/calculate` |
| `cohorts.delete` | destructive | DELETE | `/api/projects/:project_id/cohorts/:id` |
| `recordings.list` | read | GET | `/api/projects/:project_id/session_recordings` |
| `recordings.get` | read | GET | `/api/projects/:project_id/session_recordings/:session` |
| `recordings.snapshots` | read | GET | `/api/projects/:project_id/session_recordings/:session/snapshots` |
| `recordings.console` | read | GET | `/api/projects/:project_id/session_recordings/:session/console` |
| `recordings.network` | read | GET | `/api/projects/:project_id/session_recordings/:session/network` |
| `recordings.delete` | destructive | DELETE | `/api/projects/:project_id/session_recordings/:session` |
| `heatmaps.urls` | read | GET | `/api/projects/:project_id/heatmaps/urls` |
| `heatmaps.get` | read | GET | `/api/projects/:project_id/heatmaps` |
| `heatmaps.scroll_depth` | read | GET | `/api/projects/:project_id/scroll_depth` |
| `usage.get` | read | GET | `/api/projects/:project_id/usage` |
| `alerts.list` | read | GET | `/api/projects/:project_id/alerts` |
| `alerts.mark_read` | write | POST | `/api/projects/:project_id/alerts/read` |
| `alerts.test` | destructive, heavy | POST | `/api/projects/:project_id/alerts/test` |
| `errors.list` | read | GET | `/api/projects/:project_id/error_issues` |
| `errors.releases` | read | GET | `/api/projects/:project_id/error_issues/releases` |
| `errors.get` | read | GET | `/api/projects/:project_id/error_issues/:id` |
| `errors.update` | write | PATCH | `/api/projects/:project_id/error_issues/:id` |
| `errors.merge` | destructive | POST | `/api/projects/:project_id/error_issues/:id/merge` |
| `errors.split` | destructive | POST | `/api/projects/:project_id/error_issues/:id/split` |
| `errors.grouping_rules.list` | read | GET | `/api/projects/:project_id/error_grouping_rules` |
| `errors.grouping_rules.create` | write | POST | `/api/projects/:project_id/error_grouping_rules` |
| `errors.grouping_rules.update` | write | PATCH | `/api/projects/:project_id/error_grouping_rules/:id` |
| `errors.grouping_rules.delete` | destructive | DELETE | `/api/projects/:project_id/error_grouping_rules/:id` |
| `errors.suppression_rules.list` | read | GET | `/api/projects/:project_id/error_suppression_rules` |
| `errors.suppression_rules.create` | destructive | POST | `/api/projects/:project_id/error_suppression_rules` |
| `errors.suppression_rules.update` | dynamic | PATCH | `/api/projects/:project_id/error_suppression_rules/:id` |
| `errors.suppression_rules.delete` | destructive | DELETE | `/api/projects/:project_id/error_suppression_rules/:id` |
| `sourcemaps.list` | read | GET | `/api/projects/:project_id/symbol_sets` |
| `sourcemaps.upload` | write | PUT | `/api/projects/:project_id/symbol_sets` |
| `sourcemaps.delete` | destructive | DELETE | `/api/projects/:project_id/symbol_sets/:id` |
| `llm.overview` | read | GET | `/api/projects/:project_id/llm/overview` |
| `llm.traces` | read | GET | `/api/projects/:project_id/llm/traces` |
| `llm.trace` | read | GET | `/api/projects/:project_id/llm/traces/:trace_id` |
| `plots.get` | read | GET | `/api/projects/:project_id/plots/:plot_id` |
| `plots.list` | read | GET | `/api/projects/:project_id/plots` |
| `plots.save` | write | POST | `/api/projects/:project_id/plots/:plot_id/save` |
| `insights.explain_change` | read, heavy | POST | `/api/projects/:project_id/explain` |
| `recordings.summary` | read, heavy | GET | `/api/projects/:project_id/session_recordings/:session/summary` |
| `projects.verify_installation` | read | GET | `/api/projects/:project_id/verify` |
| `flags.evaluate` | read | POST | `/api/projects/:project_id/feature_flags/evaluate` |
| `items.search` | read | POST | `/api/search` |
| `items.fetch` | read | POST | `/api/fetch` |
| `playbooks.get` | read | GET | `/api/playbooks/:name` |

<!-- catalog:generated:end -->
agent-only operations, 111 distinct names. `plots.create` is listed with
the agent-only tools as well because it also fills the chart gap.

## MCP tools (`worker/mcp/tools.ts`, 0.7)

Tool names use `snake_case`. Every project-level tool takes `project_id`;
a credential bound to one project may leave it out. Descriptions are short
and say when to use the tool, not how it works.

| Tool | Input | Output | Annotations |
|---|---|---|---|
| `list_projects` | none | projects you can reach: id, name, time zone, retention, which features are on | read-only, idempotent |
| `get_schema` | `project_id`, `search?`, `docs?` (`query`, `sql`: also return that guide, the same text as the `analytics://docs/*` resource) | events (30-day count, last seen), event and person properties with types and up to 10 example values, actions, cohorts, SQL tables and columns, query kinds, and whether there is a cold tier | read-only, idempotent |
| `run_query` | `project_id`, `query` (Trends, Funnels, Retention or Events query JSON), `source?` (`hot`, `cold`), `render?` | the `/query` result, plus a plot (as `plot`) when `render` | read-only, idempotent |
| `run_sql` | `project_id`, `query`, `source?`, `render?`, `chart?` | `{columns, types, rows, hasMore}` up to 500 rows, plus a plot when `render` | read-only, idempotent |
| `plot` | `project_id`, `source` (exactly one of `insight`, `query`, `sql`, `dashboard`, `data`), `chart?`, `format?` (`png`, `svg`, `both`) | image content, text summary, `resource_link` to the plot; `structuredContent` `{plot_id, url, png_url, svg_url, csv_url, chart, data, truncated, summary}` | read-only (the stored plot expires and changes nothing anyone sees) |
| `save_plot` | `project_id`, `plot_id`, `name`, `dashboard_id?` or `new_dashboard?` | the insight (and dashboard) with links | write |
| `explain_change` | `project_id`, `insight` or `query`, `series?`, `at?`, `baseline?`, `dimensions?`, `render?` | `{at, value, baseline, change, change_pct, z, contributors, data_problems, next_queries}` | read-only, idempotent |
| `summarize_recording` | `project_id`, `session_id`, `max_items?` | `{recording, active_s, pages, timeline, console_errors, failed_requests, exceptions, links}` and a one-paragraph summary | read-only, idempotent |
| `search_operations` | `query` (words or a regular expression), `class?` | up to 20 `{name, title, class}`, best first | read-only, idempotent |
| `describe_operation` | `name` | title, description, class, input schema, one example, related operations | read-only, idempotent |
| `call_read` | `operation`, `project_id?`, `args` | the operation's result | read-only |
| `call_write` | `operation`, `project_id?`, `args` | the operation's result | not read-only, not destructive |
| `call_destructive` | `operation`, `project_id?`, `args`, `confirm_token?`, `confirm_name?` | a confirmation request, or the result | destructive, open-world (the test alert sends email) |
| `search` | `query` (one string, as OpenAI requires) | `{results: [{id, title, url}]}`, at most 20 | read-only, idempotent |
| `fetch` | `id` (from `search`) | `{id, title, text, url, metadata}` | read-only, idempotent |

"Read-only" means `readOnlyHint: true`, which ChatGPT runs without asking.
Every other tool is asked about. Every tool sets all four annotations
explicitly. Grok Bot does not show annotations to its agent in the tool
list (observed; `research.md` "MCP clients (0.7)", G5), so nothing may rely
on them there: the split into `call_read`, `call_write` and
`call_destructive`, the scopes and the token do the work. Each tool's
`_meta.securitySchemes` names the scope it needs: `read` for the read-only
tools, `write` for `save_plot` and `call_write`, `destructive` for
`call_destructive`.

The query input schemas are compact and point to `analytics://docs/query`
for the full field list, so `tools/list` stays near 6k tokens. The query
docs list only what this instance does: TrendsQuery math, breakdown,
compare and display; FunnelsQuery window and order; RetentionQuery; and
EventsQuery. Each comes with a worked example built from
`defaultQuery()`.

## MCP search and fetch (`worker/mcp/search.ts`, 0.7)

- `search(query)` looks across every project the credential reaches (one
  project for a project-bound grant), because OpenAI's shape has no
  project argument. It matches the words of `query` against:
  - saved insights and dashboards (name, description);
  - flags (key, name), experiments, surveys, cohorts and actions (name);
  - error issues (type, message);
  - persons (email, name, distinct id: exact or prefix match only);
  - recordings (session id, or the email of the person).

  Ranking: exact match, then prefix, then word match, then most recently
  changed; at most 20 results. Each result is `{id, title, url}`, where
  `id` is `<kind>:<project_id>:<key>` (for example `insight:3:Ab12Cd`,
  `person:3:<uuid>`, `recording:3:<session_id>`), `title` is the item's
  name with its kind and project ("Insight · Shop · Weekly signups") and
  `url` is the item's page in the web app. Events are not searched (there
  are too many and they have no names); `fetch` of a person includes
  their last 20 events.
- `fetch(id)` checks the id's project against the credential and returns
  `{id, title, text, url, metadata}`. `text` is plain text written for a
  model:
  - an insight: its query in words, then its latest result as a small
    table (as `run_query`, capped at 50 rows);
  - a dashboard: each tile's name and headline number;
  - a person: properties, first and last seen, the last 20 events;
  - a recording: `summarize_recording`'s timeline;
  - an error issue: message, first and last seen, count, the top stack
    frames;
  - a flag, experiment or survey: its settings and status, and an
    experiment's latest results.

  `metadata` holds `kind`, `project_id`, `created_at` and `updated_at`.
  Text over the R37 limit is cut with a note. Captured values follow R37
  (marker, clipping).
- Both answer as OpenAI asks: `structuredContent` is the object, and the
  single text item is the same object as JSON. Both run under `read`
  scope, are listed on `/mcp/demo` over demo projects, and are operations
  `items.search` and `items.fetch` so tests and the audit see them like
  any other call.

## MCP authorization (`worker/oauth.ts`, `migrations/0006_v07.sql`, 0.7)

```sql
CREATE TABLE oauth_clients (id TEXT PRIMARY KEY,              -- metadata-document URL or a random id for registered clients
  kind TEXT NOT NULL,                                          -- 'cimd' | 'dcr'
  name TEXT, uri TEXT, logo_uri TEXT, redirect_uris TEXT NOT NULL, created_at TEXT NOT NULL, fetched_at TEXT,
  register_ip TEXT);                                           -- set for dynamic registration; counts the 10-an-hour limit
CREATE TABLE oauth_grants (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id), scope TEXT NOT NULL,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,  -- null = all projects
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
CREATE TABLE oauth_codes (code_hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE oauth_tokens (token_hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);   -- kind 'access' | 'refresh'
CREATE TABLE mcp_confirmations (token_hash TEXT PRIMARY KEY, principal TEXT NOT NULL, operation TEXT NOT NULL,
  args_hash TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE mcp_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, principal TEXT NOT NULL,  -- 'key:<id>' | 'grant:<id>'
  client TEXT, project_id INTEGER, operation TEXT NOT NULL, target TEXT, class TEXT NOT NULL, ok INTEGER NOT NULL, at TEXT NOT NULL);
```

- Metadata:
  - The protected resource document is `{resource: "<SITE_URL>/mcp",
    authorization_servers: ["<SITE_URL>"], scopes_supported: ["read",
    "write", "destructive"], bearer_methods_supported: ["header"],
    resource_name: app_name}`. The root copy says `resource:
    "<SITE_URL>"`, as RFC 9728 requires for that path.
  - The authorization server document lists the endpoints, plus
    `code_challenge_methods_supported: ["S256"]`, `grant_types_supported:
    ["authorization_code", "refresh_token"]`,
    `token_endpoint_auth_methods_supported: ["none"]`,
    `response_types_supported: ["code"]`, `response_modes_supported:
    ["query"]`, `scopes_supported: ["read", "write", "destructive"]`,
    `client_id_metadata_document_supported: true`,
    `registration_endpoint` and
    `authorization_response_iss_parameter_supported: true`. No OpenID
    scopes are listed, so ChatGPT does not ask for `openid`, `email` or
    `profile`.

  This is the same shape Spekkr's own MCP server publishes (checked live
  on 30 Nov 2026), and Grok Bot signs in to Spekkr with it.
- Client ID Metadata Documents: `client_id` is an `https` URL. The server
  fetches it with a 5-second timeout and a 64 KB limit, and only from
  public addresses. The document's `client_id` must equal its URL. The
  server caches it for 24 hours in `oauth_clients`. It must name at
  least one `redirect_uris` entry, and its auth methods must include
  `none` (R34). Unknown fields are ignored. `redirect_uri` matching is
  R34's rule, shared with registration in one `checkRedirectUri()`
  the same rule Spekkr's own authorization server applies.
- Registration (`/oauth/register`): `redirect_uris` is required (1-10, R34
  forms); `client_name`, `client_uri`, `logo_uri`, `application_type`,
  `grant_types`, `response_types` and `scope` are optional and kept when
  valid. The response is 201 with `client_id`, `client_id_issued_at`,
  `token_endpoint_auth_method: "none"` and the stored metadata. Errors are
  400 `invalid_redirect_uri` or `invalid_client_metadata`. `GET` is 405.
  There are 10 registrations an hour per IP, and the client is marked
  unverified.
- `authenticate()` gains a third path: `Bearer pho_…` gives `{user, via:
  'oauth', scope, projectId, grantId}`. It is accepted only by
  `handleMcp`; `handleApi` answers 401 for it.
- The consent screen is an app route (`/oauth/authorize?…`) rendered by
  `app.ts`. It reads the request with `GET /api/oauth/request?…`, which
  checks the client, redirect, PKCE and resource before anything is shown.
  Allow and Deny call `POST /api/oauth/decide` (cookie and Origin
  check), which returns the redirect URL with `code`, `state` and `iss`
  (or `error=access_denied`, also with `state` and `iss`).
  Errors that make the redirect unsafe (an unknown client or a bad
  redirect) are shown on the page. Everything else is sent back to the
  client's redirect.

## Plots (`shared/chart.ts`, `worker/plots.ts`, `worker/png.ts`, 0.7)

- `renderChart` turns `{type, series | rows, x, y, …}` into an SVG string,
  using the same palette (`color(i)`), axis rule (`niceMax`) and number
  formats as `app.ts`, so a plot and the Insight screen agree. The app's
  existing DOM charts are left alone. The new `SQLChart` and `StaticChart`
  tiles use `renderChart`, inserting its SVG.
- PNG: `@resvg/resvg-wasm`, initialized once per isolate, renders at the
  requested size at 2× for sharpness. Text uses one bundled OFL font
  (a Latin-1 subset of Adobe Source Sans 3, regular and bold, about 82 KB
  together, with its licence in `public/static/fonts/`). Glyphs it lacks
  render as boxes, which is noted
  in `spec.md` "Out of scope for 0.7".
- Storage: R2 `REPLAY` bucket, `plots/<pid>/<plot_id>/` holding
  `plot.json` (source, resolved chart settings, data, project time zone,
  creation time) plus `chart.png` and `chart.svg`. `plot_id` is a
  UUIDv7. The daily cron deletes unsaved plots over 30 days old. Deleting a
  project deletes `plots/<pid>/`.
- Routes (owner API):
  - `GET /api/projects/:id/plots` (latest 50);
  - `GET /plots/:plot_id`;
  - `GET /plots/:plot_id/chart.png`;
  - `GET /plots/:plot_id/chart.svg`;
  - `GET /plots/:plot_id/data.csv`;
  - `POST /plots/:plot_id/save` `{name, dashboard_id?, new_dashboard?}`.

  These are operations too (`plots.*`).
- Dashboard source: the grid is two columns. Tiles run with the
  dashboard's date range like the Dashboard screen, and the image is at
  most 2400 × 4000.
- `save_plot`:
  - An insight or query source makes an insight with that query, with
    `trendsFilter.display` set from the chart type where one exists.
  - SQL makes `{kind: "SQLChart", query, source, chart}`.
  - Data makes `{kind: "StaticChart", columns, rows, chart, captured_at}`.

  The store's insight validation accepts the two new kinds, and `/query`
  runs `SQLChart` through `sqlQuery`.

## Explain change (`worker/mcp/analysis.ts`, 0.7)

1. Run the trends query once over the window plus the baseline (4 weeks
   more for daily intervals, 8 intervals more otherwise).
2. Choose the interval: `at`, or the largest |z| against its own baseline
   (mean and standard deviation of the baseline intervals). The change is
   value minus baseline mean.
3. For each dimension, run the same query with a breakdown on it,
   limited to the chosen interval and its baseline intervals. Use the top
   25 values plus "Other". A value's contribution is its own change. Its
   share is that contribution divided by the total change. Dimensions are
   ranked by how much of the change their top 3 values explain.
4. Check data problems from `usage` (cap state and sampling on those
   days), `stats` and `definitions` (first seen), and the project's
   retention.
5. Return contributors sorted by |share|, at most 5 per dimension and 20
   in all. Also return up to three `next_queries` (for example the same
   series broken down by the top dimension), written as `run_query`
   inputs.

Breakdown queries run concurrently. The whole call is one heavy call. It
supports math `total`, `dau` and `unique_session`; property sums and
averages are explained by value only. Funnels are listed under "Not built
in 0.7".

## Recording summaries (`shared/replay-panels.ts`, 0.7)

`shared/replay-panels.ts` takes the console and network parsing out of
`replayPage` (`collect`) unchanged, so the screen and MCP read recordings
the same way. The summary pages through snapshots server-side (stopping
at 100 MB) and takes these from them:
- console rows;
- network rows;
- navigations (meta events);
- active time (gaps over 5 s between user input events count as idle).

It joins these with the session's events (`$pageview`, `$autocapture`
with `$el_text`, `$rageclick`, `$exception` with issue ids, custom
events). The text summary is built from the numbers, not by a model. For
example: "4 min 12 s, 2 min 40 s active, 3 pages. 2 console errors. POST
/api/checkout failed (500) at 2:31. Rage click on "Pay" at 2:35."

## MCP resources and prompts (`worker/mcp/prompts.ts`, 0.7)

- Resources are listed through templates. The schema resource is
  `get_schema`'s result. The docs resources are Markdown in
  `prompts.ts`. The plot resource is a PNG blob plus a JSON resource.
  `ttlMs` is 60 s for the schema, one day for docs and 30 days for plots.
- Prompts take arguments and return one user message that names the tools
  to use and what to produce:
  - `weekly_report(project_id, week?)`: key trends against the previous
    week, plots, `explain_change` for the largest move, new error issues,
    experiment status; it ends with a short report and offers
    `save_plot`.
  - `investigate_change(project_id, insight | event, date?)`.
  - `triage_errors(project_id, since?)`: new and rising issues, each with
    a recording summary when one exists, and suggested status and
    assignee as a list for the person to approve.
  - `experiment_readout(project_id, experiment_id)`.
- `playbooks.get(name, args)` returns the same message as text, so an agent
  in a client that does not offer prompts can follow a playbook. The
  instructions mention it in one clause.

## MCP safety (`worker/mcp/confirm.ts`, 0.7)

- An operation's class is fixed in `catalog.ts`. Where it depends on the
  arguments (`projects.update` by field; `flags.update` by whether the
  flag is or becomes on; `surveys.update` by status;
  `errors.suppression_rules.update` by `enabled`), a `classify(args,
  current)` function in the catalog row decides it, and the tests cover
  each branch.
- Confirmation token: 32 random bytes, base64url, stored as SHA-256 in
  `mcp_confirmations` with the principal, operation, SHA-256 of the
  canonical JSON of the arguments, and an expiry 5 minutes ahead. Using a
  token sets `used_at`, and a second use is `confirmation_used`. The
  elicitation path puts the same token in `requestState`.
- Previews are written by each destructive operation's `preview(args,
  current)` from current state. For example: "Delete project "Shop"
  (id 3): 1.2M events, 4,210 persons, 312 recordings, 18 insights. This
  cannot be undone."
- Rate limiting uses two Workers rate-limiting bindings, `MCP_CALLS`
  (120 per 60 s) and `MCP_HEAVY` (20 per 60 s), keyed by principal (or
  `ip:<CF-Connecting-IP>` for `/mcp/demo`, at a quarter of the limit). The
  bindings are per location and eventually consistent. That is enough to
  stop runaway loops, which is their job; they are not billing.
- Clipping walks each result once. Strings from captured fields (an
  allow-list of keys: `properties`, `person.properties`, `$el_text`,
  console text, survey answers, `$ai_input`, `$ai_output_choices`, …)
  over 1,000 characters become the first 1,000 plus `…[clipped]`.

## MCP client compatibility (0.7)

What each release-blocking client supports, and what the server does so
that one endpoint works for both (`spec.md` R38). Bracketed codes point to
the sources in `research.md` "MCP clients (0.7)". *Unverified* means no
document or test settles it yet; task 44 records the real answer, and the
server's choice already works whichever way it turns out.

| Area | Grok Bot connector | ChatGPT (developer mode, apps) | Server's choice |
|---|---|---|---|
| Transport | Remote HTTPS URL [G1]; Spekkr's JSON-only Streamable HTTP works [G4] | SSE or Streamable HTTP [O2] | Streamable HTTP, JSON responses only, no `GET` stream |
| Protocol revision | *Unverified*; Spekkr answers 2024-11-05 to 2026-07-28 and works [G4] | *Unverified*; OpenAI's own examples are stateless JSON servers built on the official SDKs [O4] | All five revisions; nothing depends on 2026-07-28 |
| Credentials | OAuth, or custom HTTP headers, or a typed client id and secret [G1] | OAuth, no auth, or mixed; no custom keys [O1, O2] | OAuth or a `phx_` key |
| Discovery | *Unverified* which documents it reads; works with Spekkr's [G2, G4] | 401 `resource_metadata`, then RFC 8414 or OpenID metadata [O1] | 401 with `resource_metadata` and `scope`; both protected resource paths |
| Client registration | *Unverified* which; Spekkr offers both and works [G2, G4] | Client ID Metadata Document (`none` or `private_key_jwt`), else registration, else a typed client [O1] | both, public clients, method `none` |
| Redirect URI | *Unverified*; Cursor uses `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback` [G3] | `https://chatgpt.com/connector_platform_oauth_redirect` when `iss` is handled, else `…/connector/oauth/{callback_id}` [O1] | any `https`, loopback on any port, or app scheme; exact match |
| PKCE, `resource`, `iss` | S256 and `resource` in Cursor [G3]; *unverified* for Grok Bot | S256 must be advertised; `resource` sent; `iss` required in every response once advertised [O1] | S256 only; `resource` optional; `iss` always |
| Annotations | not shown to the agent (observed) [G5]; Cursor approves by run mode [G3]; *unverified* for Grok Bot | `readOnlyHint` runs without asking; all else asks, can be approved for a conversation [O2] | all four set; risk split across three `call_*` tools; tokens |
| Elicitation | *Unverified* (Cursor supports it [G3]) | *Unverified* for a stateless server [O4] | forms only on 2026-07-28 when declared; token path always |
| Images in results | *Unverified* (Cursor supports them [G3]) | not reliable; an image-only result may show as `{}` [O5] | image added, never alone; text first |
| `structuredContent`, `outputSchema` | text observed on Spekkr [G5] | supported; `search` and `fetch` need both [O3, O6] | both, plus text |
| `search` and `fetch` | not needed | needed for deep research and company knowledge [O2, O6] | provided |
| Resources, prompts | *Unverified* | *Unverified* | offered; all content also via tools |
| Tool count, result size | *Unverified* | *Unverified* | 15 tools; R37 caps |

**Where the clients disagree, and the resolution:**

1. *Protocol revision.* 2026-07-28 is the newest revision, but neither
   client documents speaking it. The server answers every revision, and
   2026-07-28 only adds optional extras (`research.md` "Choices made for
   0.7", "Protocol revisions and transport").
2. *Streams.* ChatGPT accepts SSE, but nothing says Grok Bot handles an
   SSE answer to `POST`. The server never streams, so there are no
   progress notifications.
3. *Keys.* A Grok Bot connector can send a key in a header; ChatGPT
   cannot. Both OAuth and `phx_` keys work on `/mcp` (`research.md`
   "Choices made for 0.7", "Credentials over MCP").
4. *Client authentication.* ChatGPT's metadata document prefers
   `private_key_jwt`; Cursor registers as a public client. The server
   supports only `none`, which both list, and accepts a document whose
   methods include it.
5. *Asking for more access.* The MCP specification uses HTTP 403;
   ChatGPT expects a tool error with `_meta["mcp/www_authenticate"]`. The
   server sends the tool error, with words for clients that do neither
   (`research.md` "Choices made for 0.7", "Asking for more access").
6. *Approval.* ChatGPT decides from `readOnlyHint` and can remember an
   approval; Grok Bot's agent does not see annotations. The server's own
   token makes every destructive call preview first, whatever the client
   does.
7. *Images.* Grok Bot (through Cursor) may show them; ChatGPT may drop
   them. The text item always carries the numbers and the link.
8. *Metadata path.* ChatGPT may read the root protected resource document;
   others read the `/mcp` one. Both exist, and `resource` may be either
   value or absent.

## Screens (0.7)

- **Authorize** (`/oauth/authorize`): client name and host, "Unverified
  app" tag when registered without a metadata document, account, access
  choice, project choice, Allow and Deny.
- **Account**, new section "Connected apps": a table (app, access,
  projects, connected, last used, Revoke) and, under each, "Recent
  changes" (the last 50 audit rows).
- **Plot** (`/project/:id/plots/:plot_id`): title, chart (the stored SVG),
  data table (first 500 rows), "Download CSV", "Save to dashboard" (a
  picker with "New dashboard…"), "Open as insight" for query plots, and
  the time it was made and by which app.
- **Insights and Dashboard**: `SQLChart` and `StaticChart` tiles and
  editors. The SQL chart editor is the SQL box plus chart type, x, y and
  series pickers. The snapshot is read-only, with "Snapshot taken
  <date>" shown.
- **Usage**: "MCP calls" in "Requests this month".

## Cloudflare config (0.7)

```jsonc
"ratelimits": [
  { "name": "MCP_CALLS", "namespace_id": "1001", "simple": { "limit": 120, "period": 60 } },
  { "name": "MCP_HEAVY", "namespace_id": "1002", "simple": { "limit": 20, "period": 60 } }
]
```

Neither binding is required. Without them, limits are not enforced and
the Usage screen notes it. No new secrets are needed: OAuth tokens are
random and hashed, and nothing is signed. One optional variable,
`MCP_TRACE` (`"1"` turns on R38's request log), is off unless set.

## Tests (0.7)

- `tests/mcp.test.ts`, `tests/mcp-auth.test.ts`, `tests/plots.test.ts`,
  `tests/mcp-analysis.test.ts` and `tests/mcp-safety.test.ts` run in
  workerd like the rest. The MCP client in these tests is the official
  TypeScript SDK client, pointed at `SELF.fetch`, so the tests use a real
  client's wire format rather than hand-written JSON.
- Stored SVG files for `renderChart` are in `tests/fixtures/charts/`, one
  per type and theme. A change to the drawing shows as a diff to review.
- `e2e/mcp.ts` (`E2E_EMAIL=… npm run e2e:mcp` against `npm run dev`)
  runs the R37 journey with the official client's Streamable HTTP
  transport and its OAuth provider. Playwright approves the consent screen
  and opens the plot and dashboard links. It reuses the session the main
  e2e recorded, so the recording summary has real console output.
- `tests/mcp-compat.test.ts` replays the fixtures recorded from Grok Bot
  and ChatGPT (task 44): each recorded request is sent to `SELF.fetch` with
  tokens swapped for test ones, and the test checks the status, headers and
  the fields the client read. A fixture is plain JSON, so when a client
  changes, re-recording it shows the change as a diff.
- Before release, check by hand against a deployed instance with these
  real clients (task 53 lists the steps):
  - Grok Bot (connector with OAuth, and with a `phx_` header);
  - ChatGPT developer mode (OAuth through its metadata document;
    `/mcp/demo` with no auth);
  - MCP Inspector;
  - Claude Code (`claude mcp add --transport http analytics
    https://<host>/mcp`);
  - one desktop client (Claude or Cursor).

  For each, connect, ask for a weekly trend, a plot and a flag deletion,
  and note the protocol version the trace shows. Results go in
  `compat07.md`; screenshots of the consent screen, a plot in each client
  and the Connected apps table go in `shots07/`.

## Not built in 0.7

### Not recommended

- **A tool that captures events.** It would mix agent traffic into real
  data. An agent that needs test events can use posthog-node like any
  server.
- **A natural-language query tool.** The agent is already the language
  model. A hidden translation step would hide the query that produced a
  number.
- **A raw HTTP passthrough to `/api`.** It would skip the classes,
  confirmations and audit.
- **Managing personal API keys or grants over MCP.** See `research.md`
  "Choices made for 0.7", "Credentials over MCP".
- **Images of recordings or heatmaps over the real page.** These need a
  server-side browser, which stays out of scope.

- **Server-sent event responses.** Progress notifications would need
  every client to handle a stream on `POST`, and no feature needs them
  (`research.md` "Choices made for 0.7", "Protocol revisions and transport").

### Later

- An interactive chart for hosts that support MCP Apps (`ui://`
  resources), using the same `renderChart`. ChatGPT, Claude and Cursor
  render these, and it is the way to show a chart inside ChatGPT
  (`research.md` "Choices made for 0.7", "Charts in ChatGPT").
- A profile tool marked in metadata for ChatGPT's multi-account labels
  (it returns a stable opaque id for the connected user); without it,
  linking works but ChatGPT cannot label two connected accounts.
- OpenID Connect (`openid`, `email`, `userinfo`) for ChatGPT workspaces
  that restrict connectors by email domain.
- A heatmap image (points over a blank viewport, with scroll depth).
- `explain_change` for funnels (conversion change by breakdown).
- Alert notifications over `subscriptions/listen`.
- Scheduled reports, such as a weekly report sent by email.
