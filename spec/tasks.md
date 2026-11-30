# Tasks

Work in this order. Finish each check before the next task.

1. **Set up.** npm package (Node 22+), `wrangler.example.jsonc` and a copy
   as `wrangler.jsonc` from `design.md`, `spekkr.inputs.json`,
   `src/shared`, `src/worker`, `src/ui`, the UI build script and
   `scripts/copy-sdk.mjs`. Check: `npm run dev` serves a page titled
   `app_name` and `/static/array.js` returns posthog-js.
2. **Wire library (`src/shared`).** Body decoding, token rule, timestamp
   rules, distinct-id rules, UUIDv7, flag hash and property matching, date
   ranges and buckets. Check: `tests/vectors.test.ts` passes every vector
   in `test-vectors.json` except the HTTP ones.
3. **Schema and accounts (R1, R2).** D1 migration, sign-up policy, sign
   in/out, sessions, personal API keys, Origin check, projects. Check: the
   first account can sign up and a second cannot; with `ALLOWED_EMAILS`
   only listed emails can.
4. **Capture (R3).** Legacy and v1 routes, CORS, token lookup, error
   codes, normalization, queue producer and consumer, `ProjectStore.ingest`
   with dedupe. Check: the `capture_responses` vectors and an event sent to
   `/i/v0/e` is readable from the store after the queue delivers it.
5. **Persons and groups (R6).** Merge rules, `$set`/`$set_once`/`$unset`,
   illegal ids, personless events, groups. Check: the `persons` scenarios
   in `test-vectors.json` in the store test.
6. **SDK support (R4, R5).** `/flags`, `/decide`, remote config,
   `/static` with version rewrite, stubs. Check: the flag vectors over HTTP
   and posthog-js loads with no failed requests (no 404 for `surveys.js`).
7. **Queries (R7, R9).** Events query with cursor, trends (maths,
   breakdown, compare), funnels (ordered as the UDF, unordered), retention.
   Check: `tests/store.test.ts` numbers on the fixed dataset.
8. **Owner API (R8, R10, R11, R12).** Persons, insights, dashboards,
   flags, definitions, property values, stats, project settings, token
   reset, project delete, cron purge. Check: the HTTP tests.
9. **Web app (R13).** Every screen in `design.md`, desktop and 390 px.
   Check: by hand against the demo project (`scripts/demo-setup.mjs`).
10. **E2E (R14).** `npm run e2e` with the real posthog-js in Chromium and
    posthog-node; screenshots with `scripts/shots.mjs`.
11. **Deploy.** Follow `design.md` ("Deploy") with `ALLOWED_EMAILS` set,
    then point a real site's snippet at it and see events in Events.

0.2 (after 1-11, or on an existing 0.1 build):

12. **Event shards (R15).** `EventShard` class and binding, `eventsql.ts`
    primitives, head registry and `ingest_log`, two-phase trends, funnels,
    retention and events, legacy table as a pseudo-shard, purge and person
    deletion across shards. Check: `tests/shards.test.ts` (day shards,
    month shards and legacy agree) and every earlier test still passes.
13. **Session replay (R16).** R2 binding, D1 `0002_replay.sql`, `/s/`
    handler, queue metadata, `session_recordings`, snapshots API with field
    decompression, remote config `sessionRecording`, retention; then the
    rrweb-player bundle and the Session replay, person and events screens.
    Check: `tests/replay.test.ts` with the recorded fixtures, then a real
    posthog-js recording plays in the UI.
14. **Experiments (R17).** `shared/stats.ts`, experiment CRUD creating the
    multivariate flag, launch and stop, exposure and metrics, results and
    screens. Check: `tests/experiments.test.ts` (sampler vs closed form,
    the 200-person experiment).
15. **Surveys (R18).** Survey CRUD, `/api/surveys`, remote config
    `surveys`, results and screens. Check: the survey tests with the
    recorded events, and a survey shown and answered by posthog-js in a
    browser.
16. **E2E and screenshots.** `npm run e2e` (now with replay, survey and
    experiment checks); `scripts/demo-02.mjs` and `scripts/shots-02.mjs`.
17. **Upgrade a deployment.** `design.md` "Upgrading 0.1 → 0.2".

0.3 (after 1-17):

18. **Actions (R19).** `shared/elements.ts` (chain parser, selectors),
    `shared/actions.ts`, SQL step compiler plus shard JS pre-pass,
    `ActionsNode` in trends, funnels, retention and experiments; Actions
    screens. Check: selector and action tests.
19. **Cohorts (R20).** `worker/cohorts.ts`, tables, calculation (save,
    hourly cron, on demand), static input, cohort filters everywhere,
    cohort flag conditions; Cohort screens. Check: cohort tests.
20. **Streaming funnels and paged surveys (R26).** Two-pass funnels in
    person batches; survey results by cursor. Check: batch size 3 equals
    one pass.
21. **SQL (R22).** `worker/sqlquery.ts`, `/sql`, HogQLQuery; SQL screen.
    Check: SQL tests.
22. **Local evaluation and continuity (R23, R24).** Definitions endpoints
    with ETag; hash key overrides from `$anon_distinct_id`. Check:
    continuity test, HTTP 401/304 tests, posthog-node in the e2e.
23. **Survey targeting (R25).** Hidden targeting flags, conditions,
    iterations, partial merge; editor and results. Check: survey tests.
24. **Replay settings and heatmaps (R21, R26).** D1 `0003_v03.sql`,
    remote config mapping, paged snapshots, console/network panels,
    heatmap and scroll APIs and screen. Check: the tests, then
    `conform03/` against `wrangler dev`.
25. **E2E and screenshots.** `npm run e2e` (49 checks);
    `scripts/shots-03.mjs`.
26. **Upgrade a deployment.** Apply `0003_v03.sql`, deploy (adds the
    hourly cron). Existing data needs no migration.

0.4 (after 1-26):

27. **Cold tier (R27).** `worker/cold.ts` (records, `compileCold`,
    `buildColdQuery`, `basinSql`), `prepareSelect` shared from
    `sqlquery.ts`, `source: "cold"` on `/sql`, `cold_tier` in
    `/api/config`, the source picker on the SQL screen. Check:
    `tests/cold.test.ts`.
28. **Basin setup and deploy.** Bucket with Basin Catalog, stream (schema
    in `design.md` "Cold tier"), the one token, sink, pipeline, catalog
    maintenance; `COLD_STREAM` binding, `BASIN_*` vars and the
    `BASIN_TOKEN` secret (keep secrets on later uploads). Check: send
    events, wait about two minutes, and a cold SQL query returns them
    while an event older than the retention period is excluded.
29. **Ingest-only hostnames (0.4.1, opt-in since 0.4.2).** `INGEST_HOSTS`
    and `ingestHost()` in `worker/env.ts`, host check in `worker/index.ts`
    after the SDK routes (`design.md` "Hostnames"). Check: the
    "ingest-only hostnames" HTTP tests (preflight, capture, `/flags`,
    `/_health`, page redirect, 421 on a cookie write; an unlisted host
    serves the full app).

0.5 (after 1-29):

30. **Usage limits and sampling (R30).** D1 `0004_v05.sql`;
    `worker/usage.ts` (limits, `gateEvents`, cap state), `shared/sample.ts`;
    store `applyEventCap`, `usage_daily`, `syncCapState`, replay caps with
    chunk deletion; `quota_limited` on capture and `/s/`; remote config
    switches. Check: the caps tests in `tests/v05.test.ts`.
31. **Usage screen and cost estimate (R30).** `store.usage()`,
    `estimateCost()` with list prices, the Usage screen and Settings form.
    Check: usage tests; e2e "usage page".
32. **Alerts (R30).** `alerts` table, thresholds, daily spike in the cron,
    `worker/alerts.ts` with the optional `EMAIL` binding and
    `ALERT_EMAIL_FROM`; unread badge. Check: alert tests (stub binding).
33. **Error tracking (R28).** `worker/errors.ts` (exception list,
    fingerprint), issue tables, `recordOccurrence`, issues API, screens,
    remote config `autocaptureExceptions`. Check: error tests with the REA
    fixtures (`tests/fixtures/v05-errors.json`, recorder in
    `research.md`); e2e exception checks.
34. **Source maps (R29).** `shared/sourcemap.ts`, symbol set upload/list/
    delete, symbolication at ingest, `scripts/upload-sourcemaps.mjs`.
    Check: vectors "source_maps", HTTP upload test, `scripts/shots-05.mjs`.
35. **Upgrade a deployment.** Apply `0004_v05.sql` (additive; existing
    projects keep no limits and exception autocapture off), deploy. For
    email alerts add the `send_email` binding and `ALERT_EMAIL_FROM` on a
    sender domain onboarded to Email Sending.

0.6 (after 1-35):

36. **HTML fallback and public demo (R13, R32).** `worker/routing.ts`;
    D1 `0005_v06.sql` (`projects.public_demo`); `PUBLIC_DEMO` var,
    `demoApi()` and `redact()` in `worker/api.ts`; UI banner and write
    lock. Check: "HTML fallback" and "public demo" in `tests/v06.test.ts`;
    e2e public-demo checks with `PUBLIC_DEMO=1`.
37. **Usage counters (R30).** `worker/meter.ts`, `recordEdgeUsage`,
    `dropped_past_cap`, request types in `estimateCost`, 10 s project
    cache, Usage screen. Check: "usage counters and cost" tests; e2e
    dropped-past-cap.
38. **Error tracking 0.6 (R28, R29).** Releases, per-release maps and
    retroactive symbolication, merge/split with aliases, assignment,
    grouping and suppression rules (remote config and ingest), server
    stacks, index maps, `upload-sourcemaps.mjs --release`, store upgrade.
    Check: v06 error tests, vectors "source_map_sections",
    "suppression_rules", "releases"; e2e error checks.
39. **LLM analytics (R31).** AI endpoints in `worker/capture.ts`,
    `shared/llm-pricing.ts`, `eventsql.llmRows`, `worker/llm.ts`, API and
    screens. Check: "LLM analytics" tests, vectors "llm_costs", e2e LLM
    checks.
40. **Cold Trends and pruning (R27).** `buildColdTrends`/`runColdTrends`,
    Trends Source picker, `scripts/cold-prune.py` and its workflow
    example. Check: "cold Trends" tests; `python3 -m unittest
    scripts/test_cold_prune.py`.
41. **Demo data and screenshots.** `scripts/demo-setup.mjs` (every
    screen, `public_demo`), `scripts/shots-06.mjs`. Check: `shots06/`.
42. **Upgrade a deployment.** Apply `0005_v06.sql`, deploy; set
    `PUBLIC_DEMO=1` only on a demo instance.

0.7 (after 1-42):

43. **Groundwork.** Add a `ROUTES` table to `api.ts` that `ownerApi`
    dispatches on, with no change in behaviour. Export `runApi()`. Move
    the console and network parsing to `shared/replay-panels.ts` and use
    it in `replayPage`. Check: `npm test` and `npm run e2e` pass unchanged.
44. **Compatibility probe (R38).** Before the real tools exist, record what
    each client actually sends, to settle the points `research.md` "MCP
    clients (0.7)" marks unverified. Build the endpoint skeleton (both
    handshakes, JSON only, 405, one `echo` tool returning text, an image
    and `structuredContent`), the OAuth skeleton (metadata, metadata
    documents, registration, authorize with a stub consent, token) and
    `MCP_TRACE`. Deploy it to a test instance and connect a Grok Bot
    connector, a ChatGPT developer mode connector and a Responses API call.
    Save the traces, tokens removed, as `tests/fixtures/clients/*.json`,
    and write in `compat07.md` for each client: protocol version,
    capabilities, registration path, redirect URI, scopes asked for,
    `resource` sent or not, and whether the image and the annotations
    reached the model. Check: the three fixtures exist; `compat07.md`
    answers every unverified point or says why it cannot; any answer that
    contradicts the spec is settled, and the spec updated, before task 45.
45. **MCP endpoint and catalog (R33).** `worker/mcp/server.ts` (five
    revisions, `server/discover`, lists, errors, 405, 421, Origin),
    `catalog.ts` with every row and exclusion, and the four catalog tools
    and `call_*`, using personal-key auth. Add
    `scripts/gen-catalog-doc.mjs`. Check: `tests/mcp.test.ts`
    "protocol", "results", "parity" and "operations"; MCP Inspector lists
    the tools against `npm run dev` with a personal key.
46. **Authorization (R34).** `0006_v07.sql`, `worker/oauth.ts`, the
    metadata documents, metadata-document clients and registration,
    `checkRedirectUri()`, PKCE, `resource`, `iss` on every response,
    rotation, revoke and `securitySchemes`. Add the Authorize screen and
    Account "Connected apps". Check: `tests/mcp-auth.test.ts`; the
    registration and token parts of `tests/mcp-compat.test.ts`; Claude
    Code connects with OAuth against `npm run dev`.
47. **Safety (R37).** Classes and `classify`, scopes and project binding,
    the scope error with `mcp/www_authenticate`, confirmations (token,
    and forms for 2026-07-28), the two rate-limit bindings, clipping and
    the captured-data marker, audit with its 90-day cleanup, and metering
    with "MCP calls" on Usage. Check: `tests/mcp-safety.test.ts`.
48. **Plots (R35).** `shared/chart.ts` with stored SVG fixtures,
    `worker/png.ts` with resvg-wasm and the font, `worker/plots.ts`
    (storage, routes, expiry, project delete), the `plot` tool for all
    five sources with its text-first result, and the Plot screen. Check:
    `tests/plots.test.ts` (minus `save_plot`); the Worker bundle stays
    under 10 MB.
49. **Saved plots (R35).** `SQLChart` and `StaticChart` in the store,
    `/query`, the Insight editor and dashboard tiles, `save_plot`, and the
    Plot screen's save. Check: the `save_plot` tests; the new tiles in
    `shots07/`.
50. **Agent analysis (R36).** `explain_change`, `summarize_recording`,
    `recordings.console` and `recordings.network`,
    `projects.verify_installation`, `flags.evaluate` and
    `projects.snippet`; `run_query` and `run_sql` with `render`. Check:
    `tests/mcp-analysis.test.ts`.
51. **Resources, prompts, search and demo (R33, R34, R38).** The four
    resources and `get_schema`'s `docs`, the four prompts and
    `playbooks.get`, `search` and `fetch`, and `/mcp/demo`. Check: their
    tests, including the fixture comparison of `search` and `fetch`; MCP
    Inspector reads the docs resource and runs `weekly_report`.
52. **End to end and docs.** `e2e/mcp.ts`; a README section "Connect an
    agent" covering Grok Bot, ChatGPT, the Responses API, Claude, Claude
    Code, Cursor and a personal key in a header (R38). Check: `npm run
    e2e:mcp` passes.
53. **Client compatibility (R38).** On a deployed test instance, with
    `MCP_TRACE=1`:
    - **Responses API:** `npm run compat:responses` with a `phx_` key,
      then once more with an OAuth access token taken from a grant.
    - **ChatGPT:** in developer mode, add `<SITE_URL>/mcp` with OAuth;
      sign in and choose "Read, change and delete"; ask for last week's
      signups, a plot of them, and to delete a test flag; check that the
      text names the numbers and the Plot link, that ChatGPT asks before
      `call_destructive`, and that the preview comes before the delete.
      Add
      `/mcp/demo` with "No authentication" and run `search` then `fetch`
      for a demo insight. Try deep research on "our signup trend" and
      check that it cites an insight URL.
    - **Grok Bot:** in Connect apps, choose "Add a custom connector",
      type "Remote HTTPS", Server URL `<SITE_URL>/mcp`, "Add plugin", then
      Authenticate; ask for the same three things;
      check the tools appear and the delete waits for the preview. Add a
      second connector with the header `Authorization: Bearer phx_…` and
      no OAuth, and run one query.
    - Claude Code, MCP Inspector and one desktop client (`design.md`
      "Tests (0.7)").

    Check: every step passes; `compat07.md` records date, client and
    version where shown, protocol version from the trace, and the result;
    screenshots are in `shots07/`; fixtures are re-recorded if anything
    changed since task 44.
54. **Upgrade a deployment.** Apply `0006_v07.sql`, add the two
    `ratelimits` bindings, and deploy. Existing personal keys work on
    `/mcp` right away; nothing changes for the SDKs.
