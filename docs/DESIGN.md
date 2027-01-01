# symphony-board Design

`symphony-board` aggregates issues and pull/merge requests from GitHub and
GitLab into a local canonical store (SQLite by default, Postgres by opt-in),
emits a versioned JSON contract (`4.11.0`), and serves a UI that is read-only
toward providers. Writer-owned control planes handle local sync triggers and
config editing.

Rather than sinking GitLab items into a single-provider board such as GitHub
Projects v2 (where foreign items lose native identity and relationships), the
repo owns both the local model and the viewer. The first-class workflow concept
is the issue <-> PR/MR relationship: whether linked work is in flight,
fulfilled, or abandoned.

## Three Layers

```text
raw store -> canonical DB -> versioned contract
```

| Layer | Contents | Location | Versioning |
| --- | --- | --- | --- |
| Raw store | Latest opaque provider payload per entity (`raw`) | Same DB as canonical | `api_version` + `fetched_at` |
| Canonical DB | `source`, `item`, `item_label`, `edge`, `activity`, `repo_activity_bounds`, `review_thread`, `commit_files`, `sync_run`, `sync_state`, `meta` | `schema/sqlite/*.sql`, `schema/postgres/*.sql`, `src/db/*` | Driver-owned migrations |
| Contract | Consumer-facing serialized projection | `packages/contract`, `src/contract/*` | Semver `contract_version` |

- `normalize` maps raw provider payloads into canonical items, edges, and
  activities. It is strictly pure (no network, no DB writes).
- `buildContract` and `buildRangeContract` map canonical rows into a contract
  envelope. They are also pure.
- Retaining the latest raw payload per entity lets normalization and contract
  changes replay offline without re-fetching from providers.
- Network I/O lives in `src/sources/*`; database I/O lives in `src/db/*`.

## Identity

Stable item identity is `(source_id, external_id)`:

- `source_id` names a configured provider instance (e.g. `github:github.com`,
  `gitlab:gitlab.com`) and must not contain `|`.
- `external_id` is the provider's immutable global id (GitHub GraphQL node id or
  GitLab `gid://...`).
- `project_path` and `iid` are display and search metadata only; repositories
  can be renamed or transferred, so they never serve as primary identity.
  Display grouping (such as per-repo stats buckets) may use `(source_id,
  project_path)`.
- Contract item references encode as `<source_id>|<external_id>`. Consumers
  split on the first `|` only.

## Relationship Edges

Edges are typed, directed links reconciled by `(type, from, to)` so reports from
either endpoint deduplicate and converge.

| Type | Direction / meaning | Lifecycle |
| --- | --- | --- |
| `closes` | `change_request` -> `issue`; caches endpoint states | `declared` (in flight), `fulfilled` (merged + closed), `broken` (closed unmerged) |
| `mentions` | Cross-reference events/notes not duplicating `closes` | `null` |
| `relates` | GitLab issue links parsed from system notes | `null` |
| `parent` | Program tracker -> row's issue (GitHub) | `null` |
| `blocks` | Prerequisite row's issue -> dependent row's issue (GitHub) | `null` |

### Program Tracker Edges

A program tracker is an issue whose body contains a `## Phase table` section
with at least one valid row (`workflow::tracking` is not required for edge
extraction). `src/model/tracker.ts` is a pure, lenient parser matching the
vendored conformance corpus in `test/fixtures/tracker-row-grammar/`: malformed
rows contribute nothing and never throw.

- The tracker reports `parent` and `blocks` in one canonical direction only
  (never `child` or `blocked_by`).
- A row without an issue ref is a gate and contracts transitively onto its
  prerequisites (with cycle guards). Unknown ids, self-edges, and duplicates are
  dropped.
- To keep `normalize` pure, GitHub `fetch` resolves text refs (`owner/repo#N` or
  `#N`) in aliased GraphQL batches of 50 and stores `__trackerRefs` on the
  issue's raw payload (matching GitLab's `__mentions` / `__relates` split).
- Because any issue author can write a phase table, resolution is bounded
  silently in table order (exceeding a bound never fails a sweep):

| Bound | Value | Why |
| --- | --- | --- |
| Resolvable repositories | Source's configured projects (case-insensitive) plus tracker's own repo | Prevents probing untracked repos accessible to the sync token |
| Rows read per phase table | 500 | Gate contraction multiplies rows into edges |
| Distinct refs looked up per tracker | 200 (after repo filter) | Bounds GraphQL round trips per sweep |
| `blocks` edges per tracker | 1,000 | Prevents quadratic blow-up across gates |

- `NOT_FOUND` / `FORBIDDEN` targets yield no edge and do not fail the sweep. Any
  other lookup error marks the source partial and leaves the watermark unchanged
  so edge soft-delete does not run on an incomplete tracker.
- `edge.discovered_from` records provenance as `from`, `to`, `both`, or
  `neither` (used when a tracker reports a `blocks` edge between two other
  items). Tracker edges are intra-source and follow the disappearance rule
  below.

## Activity Records

Activity records are timestamped events stored in `activity` and projected as
optional `activities[]`, keeping `item` focused on current workflow state.
Sources populate activity from canonical item transitions (opened, closed,
merged) and provider REST surfaces (comments, commits, pushes, branch/tag
create/delete). `kind`, `action`, and `details` are open vocabulary.

- **Comment `target_ref` resolution:** GitLab event payloads carry the numeric
  database id embedded in the item's GraphQL global id, so `normalize` sets
  `target_ref` directly. GitHub REST comments carry no node id for their issue
  or PR, so `mapRows()` (`src/contract/build.ts`, shared by `buildContract` and
  `buildRangeContract`) runs `resolveActivityTargets()` to match repository,
  kind, and number against live items. A miss or ambiguity leaves `target_ref`
  `null`; this is display resolution, not identity. Comment bodies stay out of
  the contract except where `review_threads[]` carries them.
- **Commit feeds and side branches:** Commit rows keep the subject in `title`
  and optional body in `details.body`. Push/project events fetched in the same
  sweep discover live side branches without listing every branch; each
  discovered branch is compared against the default branch and merged per SHA
  (`details.branch` / `details.branches`, `details.default_branch`,
  `details.merge`). Deleted branches stop being discovered while keeping
  existing rows. Per-source `commit_branches: "default"` restricts discovery to
  the default branch. `details.change_request` links commits to their PR/MR when
  the provider exposes it.

### Actor Identity

Because raw `actor` display strings split one person across usernames and git
author names, normalization derives a deterministic, pure `actor_key`
(`src/model/actor.ts`) with precedence **username -> email -> name**:

1. `provider-user:<source_id>:<username>` — merges issues, PRs/MRs, pushes, and
   account-linked commits under one key.
2. `email:<hash>` — hashed commit author email for account-less authorship (raw
   emails never enter the canonical DB or contract).
3. `name:<normalized>` — lowercased, whitespace-collapsed display name.

Optional `identities[]` in `config/sources.json` explicitly maps usernames,
emails, or names into `person:<slug>` at emit time inside `buildRepoMetrics`
(never stored in the DB, optionally scoped via `source_ids[]`). `top_actors[]`
also drops obvious bot markers (GitHub `[bot]`, GitLab
`project_`/`group_<id>_bot_…`) plus configured `exclude_actors[]`; excluded
actors still count in `totals` and `series`.

## Disappearance Rule

"Not fetched this run" never means "deleted" (auth, rate limits, or network
errors cause incomplete runs).

- Every observed item, edge, and review thread updates `last_seen_at`.
- Only a **full and complete** sweep may set `deleted_at` via
  `softDeleteUnseenItems`, `softDeleteUnseenEdges`, and
  `softDeleteUnseenReviewThreads`.
- Partial, failed, and incremental runs never soft-delete.
- Re-seen items and edges revive on the next upsert.
- Edge soft-delete is scoped to intra-source edges; a single-source sweep cannot
  prove a cross-source link vanished.

**Resumable GitHub full sweeps.** With `github_full_sweep_reserve`, the unit
of complete coverage for item and review thread removal is one project.
SQLite and PostgreSQL commit its data, scoped removals and completion marker
in one transaction. An interrupted project can be read again. Edge removal
and full watermark advancement still require complete source coverage.

Between projects the writer releases the run slot and lease. When all
remaining installations are below the reserve, the store retains the logical
sweep ID, scope, configuration signature, progress and earliest reset.
Both schedulers restore a compatible pause before choosing the next run.
The control endpoint reports it separately from active and finished runs.
An incremental publication cannot finish the sweep. The emitted contract
and its status enums stay unchanged.

**Sync fetch resilience:**

- GitHub retries network failures, HTTP 502/503/504 and non-JSON GraphQL
  successes within three attempts per request. Delays default to 2 and 6 s
  (`SYNC_TRANSIENT_RETRY_DELAYS_MS` can change the delays). On persistent
  gateway or non-JSON errors a full issue or PR sweep retries the same cursor
  once at half size and keeps that size for the repo. The cap stays at 4,000
  records per connection. Remaining pages or exhausted retries mean partial
  coverage. Auth, rate limits and client timeouts never trigger resizing.
- A full GitHub sweep that meets a secondary rate limit sends nothing, waits,
  and reads the affected project and kind again from its first page. It waits as
  long as `Retry-After` says, or until the reset when the hourly budget is empty
  too, else 1, 2 and 4 minutes. One sweep waits at most three times and
  8 minutes in total, because it holds the run slot that incremental syncs need.
  After that a limited read leaves it partial. Incremental syncs never wait.
- GitLab retries per-item GraphQL `Timeout on validation of query` errors
  with the same delays. Exhaustion preserves the item and marks the source
  partial so unknown notes cannot retire edges.
- GitHub PR discovery splits by mode: full sweeps read the rich paginated PR
  connection; incremental sweeps page identity, number, and `updatedAt` down to
  the stored watermark, then resolve rich payloads only for fresh PRs.
- The watermark is per source. A failed issue, PR/MR, or activity fetch in any
  project keeps it unchanged, in full and incremental sweeps, so the next
  incremental reads what that project missed. A project that always fails
  therefore holds it back for the whole source. A failed default-branch lookup
  fails the activity fetch.
- Stopping at a cap with pages left is partial. A sweep without a stored
  watermark or a full sweep that only stops at its cap (4,000 records per
  connection) still advances the watermark: the unread items are older than
  every item read. A GitHub incremental PR probe or a GitLab incremental issue
  or MR list that stops at its cap (2,000) keeps it and resolves none of them.
  Later incrementals stop at the same cap, so the next full sweep reads those
  items.

## Provider Mapping

| Dimension | GitHub | GitLab | Canonical / contract |
| --- | --- | --- | --- |
| Item kind | Issue / PullRequest | Issue / MergeRequest | `issue` / `change_request` |
| Identity | GraphQL node id | GraphQL global id | `external_id` |
| State | `OPEN`, `CLOSED`, `MERGED` | `opened`, `closed`, `merged`, `locked` | `open`, `closed`, `merged` |
| Closing edge | PR and issue endpoints | Issue-side `relatedMergeRequests` (superset of strict closes) | `closes` |
| Cross-reference | `CrossReferencedEvent` | Parsed system notes (untracked targets dropped) | `mentions` / `relates` |
| Program structure | Tracker phase table (resolved at fetch) | Not implemented | `parent` / `blocks` |
| Labels | Flat names | Scoped labels | Verbatim `name` + parsed `scope` |
| Review / CI / merge | `reviewDecision` / `statusCheckRollup` / `mergeable` | Approval fields / `headPipeline.status` / `detailedMergeStatus` | Nullable `review_state` / `ci_state` / `merge_state` |
| Activity | Comments, commits, repo events REST | Commits, project events REST | `activities[]` |

Raw provider state stays in `state_raw`; the full payload stays in `raw`.

## Contract

The versioned contract is defined by `packages/contract/contract.schema.json`
(normative JSON Schema), `packages/contract/types.ts` (TypeScript DTOs),
`src/contract/version.ts` (`CONTRACT_VERSION`), and `src/contract/validate.ts`
(strict producer validator).

- Current major: **v4**. Current emitted version: **`4.11.0`**.
- Semver rules: patch = clarification only; minor = additive optional/nullable
  fields; major = breaking shape or semantics. Consumers branch on major and
  ignore unknown fields within a major.
- Field-level definitions and full version history live in
  [CONTRACT.md](CONTRACT.md).

## UI

See the [UI pages reference](ui-pages-reference.md) for per-page behavior.

The UI (`packages/ui`) is a read-only React/Vite consumer supporting contract
major v4 (warning on mismatch). It never imports `src/db`, `src/sources`, or
provider APIs.

It ships as a web SPA and in **three** Tauri shells (using the Tauri HTTP plugin
as a client-side transport bridge and the opener plugin for external links):

| Shell | Platform | Backend model |
| --- | --- | --- |
| `packages/desktop` | macOS | Thin client; defaults to `http://localhost:8080/` |
| `packages/android` | Android | Thin client; no localhost default — uses `VITE_SYMPHONY_BOARD_SERVER_URL` or Settings |
| `packages/desktop-standalone` | macOS | Bundles a Node sidecar running `src/cli/app-server.ts` |

Inside a shell the UI also reads this repository's latest GitHub Release to offer
a [client update](running.md#client-updates). The UI only selects the release;
the native shell downloads, verifies and installs it, and accepts only this
repository's release assets.

### Pages

| Page | Route | Purpose | Primary data source |
| --- | --- | --- | --- |
| Live | `#/live` | Opt-in realtime webhook feed (off by default) | `/api/live-snapshot`, `/api/live` (SSE) |
| Commits | `#/commits` | Provider-neutral commit log, digest, and optional per-file diffstat | `activities[]`, `activity_daily`, `commit_file_stats`, `/api/commit-files` |
| Activity | `#/activity` | Newest-first event feed with virtualized list, detail pane, and rhythm overview | `activities[]`, `/api/activity-daily` |
| Metrics | `#/repo-analytics` | Per-repo totals, trend bars, and coverage badges (`active`, `partial`, `idle`, `no data`) | `repo_metrics[]` |
| Board | `#/board` | Status columns (`Open`, `Closed`) plus Spotlight cross-cut lanes (`Trackers`, `Follow-up`, `Change requests`) | `items[]`, `edges[]`, `aggregates[]` |
| Graph | `#/graph` | Relationship overview, focused multi-hop subgraph, and tracker program view | `edges[]`, `items[]`, `/api/graph-neighborhood` |
| Items | `#/items` | Newest-updated cross-source issue and PR/MR lookup list | `items[]` |
| Reviews | `#/reviews` | Current provider review-thread inbox with resolved/outdated state and previews | `review_threads[]` |
| Settings | `#/settings` | Browser-local preferences plus capability-gated Sources editor | `localStorage`, `/api/config`, `/api/secrets` |
| Diagnostics | `#/debug` | Hidden (Cmd/Ctrl+/), renders before contract load gates | `/api/stats`, `/api/logs`, `/api/token-rate-limits`, `/api/capabilities` |

Key UI invariants:

- **Board `Trackers` lane** selects issues labeled `workflow::tracking` only
  (never by `parent` edges alone, since any author can write a phase table).
  Open trackers are pinned into every projection via window reason
  `program_tracker` (capped at 100); `packages/ui/src/program.ts` computes child
  progress (`done`, `blocked`, `in review`, `ready`) shared with Graph's program
  view.
- **Metrics** maps `RepoCoverage` enum `ok` -> `"active"`, `partial` ->
  `"partial"`, `stale` -> `"idle"`, and `no_activity` -> `"no data"`. Non-zero
  metric cells deep-link to Activity or Commits; non-zero `Threads` cells
  deep-link to **Reviews** with unresolved filters.
- **Settings** opens `Appearance` by default and opens `Connection & sync` by
  default when `!serverBaseUrl && !standalone` (all standard web browsers and
  unconfigured thin clients). Display preferences filter and style views
  locally; the daemon keeps syncing all configured sources.
- **Selected range is the download:** The shared date-range picker drives the
  primary contract fetch. The UI fetches `/api/range` for the active window
  (default `1w` on Android, otherwise `this week` from Sunday in the contract's `timezone`) and uses
  the static pre-gzipped `./contract.json` as a fast-path only when the selected
  range matches the emitted trailing 90-day window. The range picker has a
  device ceiling of **1 year** on desktop/web and **30 days** on Android (no
  unbounded "all history"). The complete range is only
  requested when a page that needs it is opened; until then Live, Settings and
  Commits share the slim Commits view, so a cold start on Live does not put the
  complete download in front of Commits. Per-server cold-start caching distinguishes the full range and the slim Commits view;
  `X-Encoded-Length` preserves compressed transfer size for Diagnostics, and
  `Content-Length` advertises the response size. Proxies may still split the
  body. Android groups gzip bytes into 256 KiB reads (plus a final partial
  read) before passing them to the WebView for decompression. Wide
  context (`aggregates`, `repo_stats`, `sources`) stays on `/api/range`, and
  trailing 12-month rhythm reads `/api/activity-daily`.
- **Static/demo builds** (such as GitHub Pages) lock the range picker to the
  bundled `./contract.json` snapshot and disable Live toggles based on the
  build-time `VITE_SYMPHONY_BOARD_STATIC` flag — not by catching a `/api/range`
  404.

## Process and Writer Boundaries

One writer owns the canonical store in every deployment; read-only surfaces open
the store read-only per request and close it.

| Process | Role | Store access |
| --- | --- | --- |
| `board` (`sync-daemon.ts`) | Scheduled + manual sync loop, contract emit, sync/config/log/probe control routes | Sole writer of canonical store |
| `api` (`range-api.ts`) | Range queries, capabilities, stats, graph neighborhood, review/actionable discovery | Read-only canonical store + read-only `contract.json` |
| `web` (nginx) | Static SPA, `/contract.json(.gz)`, reverse proxy to `api`, `board`, and `live` | Read-only `contract.json` (no DB) |
| `live` (`live-receiver.ts`) | Webhook verification, delivery queue, append-only `live.db`, SSE + snapshot | Sole writer of `live.db` (no canonical store) |
| `app-server` (`app-server.ts`) | Single-process standalone server combining `board` + `api` + `/contract.json` | Sole writer (via one lock); read routes open store read-only |

Full port tables, route routing, capability flags, and cadence details live in
[runtime-control-reference.md](runtime-control-reference.md). Deployment
commands live in [running.md](running.md).

**Why config stays JSON:** TOML was rejected because the writer-owned UI editor
would overwrite comments and hand-formatting (no mature comment-preserving JS
writer exists), and adding a parser would add a runtime dependency for config
alone. JSON fits a machine-written, schema-validated document directly.

## Commit File Stats

Commit activity rows carry line totals (`details.additions` /
`details.deletions`) because both providers return them cheaply in batch.
Per-file breakdowns require one REST call per commit (GitHub GraphQL omits file
lists; GitLab serves raw unified diffs) and would be wiped whenever an activity
upsert replaced `details`. Per-file stats therefore take two separate paths:

1. **On-demand (one commit):** `GET /api/commit-files` is served by the writer
   (`board` or `app-server`) because it needs config, token resolution, and
   outbound provider access. It never writes to the raw store, canonical DB, or
   contract. See
   [runtime-control-reference.md](runtime-control-reference.md#http-routes) for
   parameters, caching, and error semantics.
2. **Background file pass (range aggregate):** After each source's sweep
   commits, the engine queries `listCommitFileCandidates` (newest first, 1-year
   lookback) and fetches up to `commit_files_per_sweep` commits (default `50`;
   `0` disables). Results land in a dedicated `commit_files` table (migration
   `0013` on both drivers) keyed by the commit activity's `(source_id,
   external_id)` so activity upserts never erase them. Raw payloads use distinct
   external id `commit_files:<activity id>` so they do not overwrite the
   commit's raw record.

Key invariants:

- **Allowlist before cache:** On-demand requests require full 40/64-char hex
  SHAs and plain path segments, and verify the project against active configured
  projects before consulting the cache. (GitHub resolves `commits/{sha}` across
  a repo's fork network, bounding by repository network rather than exact commit
  set.)
- **No patch text:** Shared readers (`src/sources/commit-files.ts`) keep path,
  status, and line counts only. GitLab diff hunks are counted and discarded;
  GitHub `patch` fields are never read.
- **Every queued commit gets a final answer:** `ok` (file list), `unavailable`
  (404/410/422, unconfigured repo, or isolated per-commit failure), or `merge`
  (recorded without a request). Token failures (401/429/rate-limit) stop the
  pass immediately; isolated failures are marked `unavailable` only if another
  commit succeeded in the same pass (otherwise the pass aborts after 8 failures
  without poisoning the queue).
- **Never fails the sweep:** A stopped pass leaves remaining commits queued and
  reports separately so a decoration never blocks full-sweep soft-deletion. Dry
  runs skip the pass.
- **Contract projection:** Emitted as `commit_file_stats` (omitted entirely when
  no enabled source runs the pass and no file rows exist for the window).

## Live Event Stream

An independent realtime pipeline runs alongside `raw -> canonical DB ->
contract.json`:

```text
GitHub webhook -> HMAC verify -> durable SQLite queue -> 202
  -> asynchronous ingestion -> append-only live-event/1 -> snapshot + SSE -> Live UI page
```

It shares only the `source_id` vocabulary with the canonical pipeline — it never
touches the canonical store, contract, sync engine, or Activity tab. Because
webhooks are not automatically retried on receiver downtime, the feed is
best-effort freshness; periodic sync remains the system of record.

- **Two-listener trust boundary:** `src/live/receiver.ts` enforces the
  public/private split on separate ports and threads. The two listeners share
  a durable queue.
  - *Webhook listener* (public HTTPS ingress target, loopback-published in
    Compose): serves only `POST /webhooks/<provider>` and `GET /healthz`.
    Verified via constant-time HMAC over raw bytes with dual-secret rotation
    (`WEBHOOK_GITHUB_SECRET` / `_PREVIOUS`), request/header timeouts, and a
    connection cap. Serves no read routes.
  - *Reads listener* (compose-network only): serves internal `/healthz` and
    proxied `/api/live` (SSE), `/api/live-snapshot` and `/api/live-status`.
    Slow SSE subscribers past a buffer cap are evicted.
- **Read limits:** Snapshot pages stop at the row limit or 8 MiB of stored
  data (at least one available row). The UI follows `truncated` pages newest
  first with `before=<next_before>` (oldest sequence), keeping `since` fixed
  until all pages succeed before advancing to `max_seq`. SSE resumes exceeding
  2 MiB within the row limit send an ordered prefix and close. EventSource
  reconnects with `Last-Event-ID` for the rest.
- **Acknowledgement and recovery:** The receiver verifies the signature, checks
  JSON, delivery identity and project scope, and persists one scrubbed payload
  before returning 202. Ping and out-of-scope deliveries bypass the queue.
  Unsupported actions can be accepted and produce no events. A single consumer
  resumes on startup. The queue uses `<LIVE_DB_PATH>.queue.db` so event writes
  cannot block intake on the SQLite writer lock. Each delivery commits all
  event ordinals in one transaction before dequeue. A crash between those
  steps replays through the unique event index. Only fresh rows are broadcast.
  A failed job gets a later retry time behind currently ready work.
  Snapshot polling and SSE replay read committed events. Neither periodic sync
  nor the Live client can reconstruct a webhook that never reached storage.
- **Ingestion health:** The read API compares Live status with polled activity
  through [ingest freshness](runtime-control-reference.md#http-routes).
  Quiet periods alone do not imply a stalled receiver.
- **Least-privilege receiver:** Holds the Live databases and webhook secret (via
  env interpolation, not the repo `.env` file). It has no canonical DB handle,
  no provider token, no config mount, and runs with a read-only rootfs, dropped
  capabilities, and bounded memory/CPU.
- **Store and retention:** Dedicated SQLite file outside the `Store` interface
  and Postgres gates. Deduplicates on `(source_id, event_id, ordinal)` (allowing
  `push` fan-out to one `category: "commit"` row per commit), assigns monotonic
  `seq` for SSE `Last-Event-ID`, scrubs secret-bearing raw fields, and trims by
  TTL (default 30 days) and row cap (default 50,000). A small actor-profile
  metadata cache enriches rows with `avatar_url` / `profile_url` at read time
  (no image bytes stored, no mutation of append-only rows), emitting post-ack
  id-less `event: live-update` SSE frames merged by `seq`.
- **Pure adapter:** `WebhookProvider` mirrors pure `normalize`. GitHub ships;
  GitLab is designed against the same interface but stubbed.
- **Two-gate coverage:** A repo appears in Live only when it is both
  **allowlisted** (`LIVE_PROJECT_ALLOWLIST`; empty accepts all, non-empty is
  fail-closed before persist) and **delivering** signed webhooks. Missing
  webhook = silent; unlisted repo = dropped.

## Storage and Drivers

Persistence sits behind an async `Store` interface (`src/db/store.ts`) declaring
**36** methods (14 write, 16 read, 2 lease, 2 operational, 2 lifecycle).
Hand-rolled SQL avoids an ORM over a small, stable surface;
`test/store-conformance.test.ts` runs against every driver as the swap
guarantee.

| Aspect | SQLite (`src/db/sqlite.ts`) | Postgres (`src/db/postgres.ts`) |
| --- | --- | --- |
| Selection | `db_path` (default) | `db_url_env` (env-var name, lazy-loaded via `src/db/factory.ts`) |
| Runtime library | Built-in `node:sqlite` (WAL mode) | `postgres.js` (zero transitive deps) |
| DDL / version | `schema/sqlite/*.sql` (`PRAGMA user_version`) | `schema/postgres/*.sql` (`meta.schema_version`) |
| Instant ordering | `julianday()` | `::timestamptz` |
| Read-only snapshot | Deferred read transaction (`query_only`) | `REPEATABLE READ READ ONLY` (`default_transaction_read_only = on`) |
| Writer lease | `BEGIN EXCLUSIVE` on sibling `<db>-lease` | `pg_try_advisory_lock` keyed by `current_schema()` |

- **Writer lease:** `Store.acquireWriterLease()` is acquired before every
  non-dry sync run; if held, the run finishes as `status: "skipped"` (benign).
  Dry runs are leaseless. Session/file-scoped locks auto-release if the holder
  crashes, with no TTL machinery.
- **Read-only opens** (`openConfiguredStoreReadOnly`) never migrate and refuse
  older-than-expected schemas.
- **Watermark monotonicity:** Postgres uses `GREATEST` so an interleaved older
  run cannot regress a source's watermark.

## Runtime Notes

- **Buildless backend:** Runs directly on Node 24 with native type stripping. A
  pnpm workspace isolates `packages/contract` and `packages/ui`.
  `packages/contract` stays type-first at runtime so the backend Docker image
  needs no workspace package resolution.
- **Timezone:** Optional `timezone` in `config/sources.json` (default `"UTC"`,
  any IANA zone) is emitted on the contract envelope. Calendar-day bucketing
  (presets, `/api/range` day expansion, heatmap, commit days,
  `repo_metrics[].series`) honors the zone via dependency-free `shared/time.ts`
  (`Intl.DateTimeFormat`). Stored instants (`generated_at`, `updated_at`,
  `occurred_at`) remain ISO-8601.
- **Provider links:** `shared/provider-links.ts` builds pure GitHub/GitLab URLs
  (including self-hosted hosts) for both producer and UI. Exact emitted
  permalinks take precedence over reconstructed URLs. Missing identities and
  name-only commit authors stay unlinked; comments/reviews require exact
  permalinks.
- **Validation and contributor workflow:** See
  [DEVELOPMENT.md](../DEVELOPMENT.md).

## Non-Goals

- **Raw history** beyond the latest snapshot per entity (a future `raw_history`
  migration can add it).
- **Providers beyond GitHub and GitLab.**
- **Provider write-back** from the UI (no editing issues, labels, or PR/MRs).
- **Splitting UI or contract into separate repositories.**
- **Cursor pagination or infinite scroll** beyond explicit date ranges.
