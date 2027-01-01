# Runtime and Control API Reference

Operational companion to [DESIGN.md](DESIGN.md) (architecture),
[CONTRACT.md](CONTRACT.md) (work-item contract), and [running.md](running.md)
(setup commands, Docker usage, and GitHub `auth_pools`).

## Service Topology

| Service / Process | Role | Store access | Default port / bind | Config & cadence reload |
| --- | --- | --- | --- | --- |
| `board` (`src/cli/sync-daemon.ts`) | Loop daemon, sole writer, sync/config/log/probe control routes | Sole writer (canonical DB) + writes `contract.json` | `:8080` internal (`SYNC_CONTROL_PORT`, not host-published) | Ignores `config.sync` (env `INTERVAL` / `FULL_EVERY` / `SKIP_INITIAL_FULL` only). Re-reads config per run & on control/probe routes; keeps startup `ctx.sources` (see below). |
| `api` (`src/cli/range-api.ts`) | Read-only range, stats, capabilities, graph, discovery | Read-only canonical DB + read-only `contract.json` | `:8081` internal (`PORT`, not host-published) | Re-reads config fresh per request. |
| `web` (`docker/ui-nginx.conf`) | Static SPA, `/contract.json(.gz)`, reverse proxy | Read-only `contract.json` (no DB) | `127.0.0.1:8080` (SQLite) / `127.0.0.1:18080` (PG) -> `:8080` | Dynamic Docker DNS (`127.0.0.11`, `valid=10s`); no reload needed on upstream recreate. |
| `live` (`src/cli/live-receiver.ts`) | Webhook receiver + SSE/snapshot (two listeners) | Sole writer (`live.db`); no canonical DB, config, or tokens | Reads `:8090` internal; webhook `127.0.0.1:18090` (SQLite) / `18091` (PG) -> `:8091` | Env vars only (`LIVE_BIND_HOST=127.0.0.1` default outside Compose). |
| `app-server` (`src/cli/app-server.ts`) | Single-process standalone server (`board` + `api` + contract) | Sole writer via one lock; read routes open store read-only | `127.0.0.1:8787` (`HOST` / `PORT`) | Re-reads config fresh per run and per request (including `sources` and `config.sync`). |

**Key deployment differences:**

- **Docker stacks:** `docker/compose.yaml` (SQLite, bind-mounted `config/` and
  `data/`, `INTERVAL=120`) and `docker/compose.pg.yaml` (Postgres
  `127.0.0.1:15432`, named volumes, `db_url_env: "SYMPHONY_DB_URL"`,
  `INTERVAL=${SYNC_INTERVAL:-300}`). Both set `FULL_EVERY=30`.
- **Docker config reload caveat:** `sync-daemon.ts` ignores `config.sync` and
  reads only `INTERVAL` / `FULL_EVERY` / `SKIP_INITIAL_FULL`. It re-reads
  config fresh per sync run and on `/api/config`, `/api/secrets`, `/api/secrets/validate`,
  `/api/token-rate-limits`, and `/api/commit-files`, **but** keeps the startup
  `ctx.sources` list for `GET /api/sync-control` and `POST /api/sync-runs`
  `source_id` validation until `board` restarts. `app-server.ts` recomputes
  `ctx.sources` and `config.sync` on every request.
- **Standalone cadence:** `app-server.ts` reads `config.sync`
  (`interval_seconds` default `600`, `full_interval_seconds` default `86400`)
  and schedules full sweeps by **wall-clock elapsed time** since the latest
  finished full `sync_run` (`shouldRunStandaloneFullSync`), not `iteration %
  fullEvery === 0`.

The Docker `board` healthcheck requires a contract plus either a contract age
within `max(30 minutes, 2 × INTERVAL)` or a `sync-progress.json` heartbeat
within ten minutes. Normally the daemon refreshes that file once per minute
only after a new successful provider response (2xx). During a reserve pause
it writes `resume_at` on entry or restart and refreshes it each minute.
A stale wait cannot extend contract freshness. At the deadline a waiting
heartbeat stops counting immediately, even if just written. Health then
requires a new provider heartbeat or a fresh contract published at or after
reset. Custom deployments can run the same `src/cli/healthcheck.ts` probe.

## HTTP Routes

All API and contract responses set `Cache-Control: no-store`. In Docker, `web`
proxies specific paths to `board` and `live`, and falls through `/api/` to
`api`.

| Owner | Method | Path | Purpose / notes |
| --- | --- | --- | --- |
| `web` / `app-server` | `GET` | `/contract.json` | Emitted contract (`web` uses `gzip_static`; `app-server` uses mtime-keyed gzip cache). `404` before first emit. |
| `web` / `app-server` | `GET`, `HEAD` | `/contract.json.gz` | Raw precompressed bytes (`HEAD` recovers encoded length in native clients). |
| `api` / `app-server` | `GET` | `/api/range` | Range-scoped contract projection (`?from=YYYY-MM-DD&to=YYYY-MM-DD`). Optional [`view=commits`](CONTRACT.md#range-query) trims the payload. Opens store read-only; sets `X-Encoded-Length` when gzipped. |
| `api` / `app-server` | `GET` | `/api/activity-daily` | Full-history `activity_daily` aggregate read from emitted `contract.json` (mtime-cached, no DB query). |
| `api` / `app-server` | `GET` | `/api/capabilities` | Route availability, Live probe (`LIVE_READ_BASE_URL`), and non-secret webhook setup hints. No DB handle; never returns secrets. |
| `api` / `app-server` | `GET` | `/api/graph-neighborhood` | Bounded canonical-history neighborhood or tracker program scope; see [Graph Neighborhood Query](#graph-neighborhood-query). |
| `api` / `app-server` | `GET` | `/api/ingest-freshness` | Compare polled GitHub activity with Live ingestion (`ingest-freshness/1`). Optional `max_lag_seconds=1..604800` enables a health verdict. |
| `api` / `app-server` | `GET` | `/api/stats` | Portable overview (row counts, breakdowns, recent `sync_run` via `?runs=`, default 20, max 200) plus driver-specific `db` (see below). |
| `api` / `app-server` | `GET` | `/api/review-candidates` | Review-cleanup candidates over full canonical store (`repo`, `pr`, `days`, repeated `actor`, `all_actors`, `limit`). |
| `api` / `app-server` | `GET` | `/api/actionable` | Open-work buckets over full canonical store (`repo`, `source`, `limit`, `stale_days`, `include_unconfigured`). |
| `board` / `app-server` | `GET` | `/api/sync-control` | Probe: `{enabled, sources[], current, last, paused_full?, interval_seconds, full_every, full_interval_seconds}`. Always served. |
| `board` / `app-server` | `GET` | `/api/sync-runs/current` | Active `RunStatus` (`{current}`), or `null`. |
| `board` / `app-server` | `GET` | `/api/sync-runs/last` | Last finished `RunStatus` (`{last}`), or `null`. |
| `board` / `app-server` | `POST` | `/api/sync-runs` | Start manual sync (`202` accepted, `409 run_active` if busy). Gated by `SYNC_CONTROL_ENABLED` + header. |
| `board` / `app-server` | `GET`, `PUT` | `/api/config` | Read or atomically replace validated config document (256 KiB limit). Gated by `CONFIG_CONTROL_ENABLED` (+ header on `PUT`). |
| `board` / `app-server` | `GET`, `PUT` | `/api/secrets` | Write-only secrets: `GET` returns set/unset booleans only; `PUT` sets `{env, value}` or removes with `value: null`. Gated by `CONFIG_CONTROL_ENABLED` (+ header on `PUT`). |
| `board` / `app-server` | `POST` | `/api/secrets/validate` | Probes provider API with `{source_id, env, value}` before saving. **Docker caveat:** `ui-nginx.conf` uses exact-match `location = /api/secrets`, so this route is reachable only via standalone `app-server.ts`, not proxied in Docker. |
| `board` / `app-server` | `GET` | `/api/logs` | Writer's 1,000-entry in-memory log ring buffer (`?after=<seq>`). Lost on restart; poller resets if `latest_seq` drops. Gated by `LOG_CONTROL_ENABLED`. |
| `board` / `app-server` | `GET` | `/api/token-rate-limits` | On-demand GitHub GraphQL rate-limit probe. Metadata-only (no tokens/keys/JWTs); GitHub App bots ordered before PATs. |
| `board` / `app-server` | `GET` | `/api/commit-files` | On-demand per-file diffstat for one commit (`?source_id&project_path&sha`); see notes below. |
| `live` (webhook) | `POST` | `/webhooks/<provider>` | Public-ingress webhook target (`:8091`). HMAC-verified over raw bytes; dual-secret rotation. |
| `live` (reads) | `GET` | `/api/live` | Realtime SSE stream (`:8090`, `proxy_buffering off`, 3600s read timeout). Supports `Last-Event-ID` across 2 MiB replay chunks. |
| `live` (reads) | `GET` | `/api/live-snapshot` | Recent `live-event/1` rows, paged by `before=<next_before>` at the row limit or 8 MiB. |
| `live` (reads) | `GET` | `/api/live-status` | `live-status/1` reports wired sources, start time, newest stored `received_at`, last accepted and rejected delivery times, rejection status/class and rolling one-hour counts. In-memory counters reset on restart. |
| `board` / `api` / `app-server` / `live` | `GET` | `/healthz` | Liveness probe returning `200 {ok: true}`. Served on both `live` listeners (`:8090` and `:8091`). |

**Route notes:**

- **Ingestion health** is operational and independent of `contract_version`.
  Freshness returns Live status, `sync_latest_activity_at`, `live_latest_ingest_at`
  and `lag_seconds` for receiver sources and allowlisted repositories. Future
  activity counts at `observed_at` for lag. Raw timestamps and `activity_warnings`
  (`future_activity`, `invalid_activity_timestamp`) remain diagnostic.
  A threshold adds `healthy` and `unhealthy_reasons`, with HTTP 503 for
  `live_unreachable` or `lag_exceeded`. Only the latter can also report
  `only_rejected_deliveries`. Rejections with a delivery ID can occur before
  signature verification and cannot independently fail health.

- **`/api/stats` `db` block:** SQLite returns `path`, `size_bytes`,
  `wal_size_bytes`, `page_size`, `page_count`, `schema_version` (`404` before
  the SQLite file exists). Postgres returns `driver` (`"postgres"`), `database`,
  `schema`, `size_bytes`, `server_version`, `schema_version`, and optional
  `lease_pid` when the connection holds the writer lease.
- **`/api/commit-files`:** Requires a full 40- or 64-char hex `sha` and plain
  path segments (no empty, `.`, `..`, leading `-`, encoded, query, or fragment
  parts; GitHub owners may contain `_` but not `.`). Malformed requests return
  `400`; operational failures (unknown source, unconfigured project, missing
  token, provider error, `config_error`) return `200` with an `error` code and
  `message`. Allowlist checks run **before** the cache; config refusals are
  never cached. Successful responses are cached in-memory (up to 200 entries, no
  TTL); provider failures are cached for 60s. Concurrent identical requests
  share one in-flight lookup. GitHub caps at 300 files (`truncated: true`,
  `total_scope` covers whole commit); GitLab pages diffs (`total_scope` covers
  listed files). GitHub resolves `commits/{sha}` across a repository's fork
  network.

## Safety and Capabilities

Every mutating control route requires the same-origin custom header
`X-Symphony-Sync-Control` (forces a CORS preflight the server never answers,
blocking blind cross-site form POSTs without a shared secret).

| Flag | `sync-daemon.ts` | Docker Compose | `app-server.ts` | Routes gated | Header required |
| --- | --- | --- | --- | --- | --- |
| `SYNC_CONTROL_ENABLED` | OFF | ON (`1`) | ON | `POST /api/sync-runs` (status `GET`s always open) | `POST` |
| `CONFIG_CONTROL_ENABLED` | OFF | OFF | ON | `GET/PUT /api/config`, `GET/PUT /api/secrets`, `POST /api/secrets/validate` | `PUT`, `POST` |
| `LOG_CONTROL_ENABLED` | OFF | ON (`1`) | ON | `GET /api/logs` | None |

Disabled `GET /api/config`, `GET /api/secrets`, and `GET /api/logs` return `200
{ enabled: false, ... }` without leaking config, secrets, or log entries.
Disabled mutating routes return `403`.

- **Write-only secrets:** Values are never stored in `config/sources.json` or
  returned by any route. `PUT /api/secrets` writes owner-only `KEY=VALUE` lines
  to `SYMPHONY_SECRETS_FILE` (preserving comments). At sync/probe time, auth
  resolution overlays a fresh read of that file over `process.env`, so
  credential edits apply without restart. See [running.md](running.md) for
  `auth_pools` configuration and Docker opt-in instructions.
- **Server-side validation:** `PUT /api/config` runs `configErrors()` and
  returns every validation error in one `400` round trip; invalid documents
  never reach disk. Unowned keys (`identities`, `exclude_actors`, unknown future
  keys) round-trip untouched. Writes use atomic temp-file + rename. Body limits
  are 256 KiB for `PUT /api/config` and 16 KiB for `/api/sync-runs` and
  `/api/secrets*`.
- **Manual sync payload & status:** `POST /api/sync-runs` accepts `{mode?:
  "incremental"|"full", dry_run?: boolean, source_id?: string|null}` (defaults:
  incremental, write, all sources). `RunStatus` includes `run_id`, `trigger`
  (`manual` / `scheduled`), `mode`, `dry_run`, `source_scope`, `status`
  (`running` / `ok` / `partial` / `error` / `skipped`), `started_at`,
  `finished_at`, `emitted`, `totals` (`items`, `edges`, `activities`,
  `soft_deleted`, `soft_deleted_edges`), `sources[]`, `active_source_id`, and
  `error`.

## Sync and Cadence

- **Reserve pause:** With `github_full_sweep_reserve` configured, a waiting
  sweep adds `paused_full` to `GET /api/sync-control`. It contains the logical
  sweep's `run_id`, `source_scope` (null for all sources), `status: "paused"`
  and UTC `resume_at`. The field disappears at reset. A pause leaves `current`
  free and `last` unchanged. Either can describe an independent incremental.
  Recheck the control endpoint when the active slot clears or changes hands.
  See [reserve sizing and rollback](running.md#leave-github-budget-for-incremental-syncs).

- **Serialization and `409` adoption:** `SyncController` owns a single
  in-process run slot (plus the database writer lease across processes). A `POST
  /api/sync-runs` while active returns `409 {error: "run_active", current}`; the
  UI adopts and polls that run instead of showing an error. A scheduled tick
  arriving while a run is active is **skipped** (never queued).
- **Loop cadence:** `runLoop` runs at a fixed rate: `cadenceDelayMs` deducts
  elapsed run time from the interval and skips missed deadlines without burst
  catch-up. Docker `sync-daemon.ts` runs a full sweep on iteration 0 and every
  `FULL_EVERY` iterations; with `SKIP_INITIAL_FULL=1`, iteration 0 is
  incremental when the store holds a finished full `sync_run` from any source
  (`ok`, or `partial` with at least one item or activity). Standalone
  `app-server.ts` uses `shouldRunStandaloneFullSync` (wall-clock elapsed time
  since the last finished full `sync_run`).
- **Per-source checkpoints:** `src/sync-runner.ts` syncs selected sources
  sequentially and emits committed data after each leg (`emitted` flips `true`
  after the first successful checkpoint). An incremental loop iteration skips
  the intermediate emits and publishes once, after its last leg; full sweeps and
  manual runs keep the per-leg emits. An all-failed run, dry-run, or refused
  writer lease emits nothing. Intermediate emit failures retry at the next leg;
  a final emit failure fails the run. See [Sync
  Checkpoints](CONTRACT.md#sync-checkpoints). The UI triggers one reload on each
  newly observed finished, non-dry run with `emitted: true` (including failed
  runs that published an earlier checkpoint).
- **Dry-run:** `dry_run: true` executes fetch and normalize without acquiring
  the writer lease, opening a write transaction, or emitting a contract.
- **Source enablement & removal:** Setting `"enabled": false` pauses a source
  (skipped by scheduled and source-scoped manual runs) while keeping it in
  sync-control and the emitted projection. Removing a source or project stops
  syncing it without deleting stored rows, and omits it from every emitted
  projection; re-adding it restores history without re-syncing. See
  [Config-Gated Projection](CONTRACT.md#config-gated-projection).
- **Standalone first-run onboarding:** A fresh standalone install seeds a
  minimal GitHub config (`sympoies/symphony-board`, `token_env:
  "GITHUB_TOKEN"`). While the token is missing, the UI locks navigation to
  Settings -> Sources until the PAT is validated via `POST
  /api/secrets/validate` and saved via `PUT /api/secrets`.

## Graph Neighborhood Query

`GET
/api/graph-neighborhood?ref=<item-ref>&depth=<1..5>&mentions=<direct|all>&scope=<neighborhood|program>`
serves canonical-history graph inspection outside the windowed contract
envelope. It carries its own operational schema tag,
`symphony-board-graph-neighborhood/1`, and does not carry or bump
`contract_version`. Every request opens the configured store read-only and
closes it.

| Parameter | Default | Values / validation |
| --- | --- | --- |
| `ref` | *(required)* | `<source_id>|<external_id>`; missing/invalid -> `400`, unknown focus -> `404` |
| `depth` | `1` | Integer `1..5` (validated even when ignored by `scope=program`) |
| `mentions` | `all` | `all` (expand mentions through depth) or `direct` (incident mentions are hop-1 leaves only) |
| `scope` | `neighborhood` | `neighborhood` or `program`; other values -> `400` |

**Response shape:**

- `focus_ref`, `requested_depth`, `reached_depth`.
- `nodes[]`: `ref`, shortest `hop`, and resolved `ItemDTO` when tracked
  (`src/server/graph-neighborhood.ts` strips `item.body` from resolved items).
- `edges[]`: original directed edges for the induced neighborhood (traversal
  treats edges as undirected for membership only, with deterministic ordering
  across cycles).
- `complete`, ordered `limit_reasons` (`depth`, `nodes`, `edges`), fixed limits
  (`5` hops, `200` nodes, `500` edges), and returned node/edge counts.

**Program scope (`scope=program`):**

- Ignores `depth` and `mentions` (both remain validated if supplied) and always
  returns `requested_depth: 2`. Callers should omit `depth` so they can detect
  older servers that ignore `scope` and return `requested_depth: 1`.
- Returns the tracker at hop 0, its `parent` children at hop 1, all `blocks`
  edges into children (outside blockers at hop 2), and all `closes` edges into
  children (change requests at hop 2). Excludes `mentions`, `relates`, and
  children's outgoing non-program edges. An item with no `parent` out-edges
  returns `200` with one node and no edges.
- Under the 200-node / 500-edge bounds, children past the node cap are cut in
  ref order (`nodes`), and edges are prioritized as `parent`, child-to-child
  `blocks`, `closes`, then outside blockers (`edges`). Each step reads at most
  2,000 edge rows before filtering to program edge types; hitting that bound
  also reports `edges`.
- Static/local-file clients cannot call this endpoint; they compute a fallback
  from loaded edges and label the limitation.
