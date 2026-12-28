# Contract Specification

The contract is Layer 3: the serialized JSON projection consumed by the UI and external readers. It is derived from the canonical store (SQLite or Postgres) whenever `emit` or `/api/range` runs — never the database schema or stored truth.

Current emitted version: `4.11.0`. The UI supports contract major `4` and warns on any other major. Consumers must check the envelope's `contract_version`, not the private metadata version in `packages/contract/package.json`.

| File | Role |
| --- | --- |
| `packages/contract/contract.schema.json` | Normative JSON Schema (draft 2020-12) |
| `packages/contract/types.ts` | TypeScript DTO mirror (type-only) |
| `src/contract/version.ts` | `CONTRACT_VERSION` and `GENERATOR` |
| `src/contract/validate.ts` | Zero-dependency producer validator |

## Envelope

Skeletal top-level fields (`sync_run` and `range_query` occur in separate responses) (`additionalProperties: false` in the schema):

```jsonc
{
  "contract_version": "4.11.0",
  "generated_at": "2026-06-08T00:00:00.000Z",
  "generator": "symphony-board/<app-version>",
  "timezone": "UTC",
  "sync_run": { "mode": "full", "source_scope": null, "status": "ok", "sources": [] },
  "sources": [
    { "source_id": "github:github.com", "kind": "github", "host": "github.com", "display_name": "GitHub", "last_success_at": "...", "last_status": "ok", "color": "#1f6feb" }
  ],
  "items": [ { "id": "github:github.com|ISSUE_1", "...": "ItemDTO" } ],
  "edges": [ { "type": "closes", "from": "...", "to": "...", "...": "EdgeDTO" } ],
  "activities": [ { "source_id": "...", "external_id": "...", "kind": "commit", "action": "committed", "occurred_at": "...", "...": "ActivityDTO" } ],
  "review_threads": [ { "id": "github:github.com|PRRT_1", "...": "ReviewThreadDTO" } ],
  "activity_daily": { "timezone": "UTC", "from": "2025-02-01", "to": "2026-06-08", "total": 0, "by_kind": {}, "days": [] },
  "actor_directory": { "identities": [] },
  "commit_file_stats": { "repos": [] },
  "repos": [ { "source_id": "github:github.com", "project_path": "acme/api", "color": "#e0af68" } ],
  "aggregates": [ { "scope": "global", "window": {}, "stats": {} } ],
  "item_window": { "scope": "boardWindow", "window": {}, "primary_items": 0, "edge_endpoint_items": 0, "activity_target_items": 0, "total_items": 0, "truncated": false },
  "repo_stats": [ { "source_id": "...", "project_path": "...", "items": 0, "by_state": {}, "by_kind": {} } ],
  "repo_metrics": [ { "source_id": "...", "project_path": "...", "window": {}, "totals": {}, "series": [], "data_quality": {} } ],
  "range_query": { "kind": "time_range", "timezone": "UTC", "from": "...", "to": "..." }
}
```

| Field | Type | Schema Required | Emitted When | Since | Notes |
| --- | --- | --- | --- | --- | --- |
| `contract_version` | `string` | Yes | Always | `1.0.0` | Semver `X.Y.Z`; consumers branch on major |
| `generated_at` | `string` (date-time) | Yes | Always | `1.0.0` | ISO-8601 UTC emit timestamp |
| `generator` | `string` | Yes | Always | `1.0.0` | `<name>/<root package.json version>` |
| `timezone` | `string` | No | Always | `3.1.0` | Configured IANA zone (`"UTC"` default) |
| `sync_run` | `SyncRunDTO` | No | Sync runner checkpoints | `4.10.0` | Omitted by standalone `emit` and `/api/range` |
| `sources` | `SourceDTO[]` | Yes | Always | `1.0.0` | Source health and display color (`[]` if none) |
| `items` | `ItemDTO[]` | Yes | Always | `1.0.0` | Bounded item set since `2.0.0`; see [Items](#items) |
| `edges` | `EdgeDTO[]` | Yes | Always | `1.0.0` | Windowed relationships + pinned tracker edges |
| `activities` | `ActivityDTO[]` | No | Always | `1.2.0` | Newest-first feed; 30-day window on static emit since `4.0.0` |
| `review_threads` | `ReviewThreadDTO[]` | No | Always | `4.1.0` | Thread detail rows for loaded change requests |
| `activity_daily` | `ActivityDailyDTO` | No | Always | `4.0.0` | Sparse daily counts; full history on static, in-range on `/api/range` |
| `actor_directory` | `ActorDirectoryDTO` | No | Always | `4.7.0` | Canonical identity and bot map for `activities[].actor` |
| `commit_file_stats` | `CommitFileStatsDTO` | No | File pass enabled or cached | `4.9.0` | Per-repo changed files/dirs; absent when unused |
| `repos` | `RepoDTO[]` | No | Always | `1.1.0` | Sparse per-repo highlight colors (`[]` if none) |
| `aggregates` | `AggregateDTO[]` | No | Always | `1.3.0` | Pre-computed totals over full live canonical set |
| `item_window` | `ItemWindowDTO` | Yes* | Always | `2.0.0` | Primary window metadata and support counts |
| `repo_stats` | `RepoStatsDTO[]` | Yes* | Always | `2.0.0` | Un-windowed live item counts per configured repo |
| `repo_metrics` | `RepoMetricDTO[]` | No | Always | `2.2.0` | Window-scoped per-repo analytics |
| `range_query` | `RangeQueryDTO` | No | `/api/range` only | `2.1.0` | Never emitted by static `emit` |

*\*`types.ts` marks `item_window` and `repo_stats` optional so pre-v2 fixtures still type-check; `contract.schema.json` requires both.*

Each `sources[]` row requires `source_id`, `kind` (open string, e.g. `github`, `gitlab`), and `host`, plus nullable `display_name`, `last_success_at` (date-time), `last_status` (`"ok" | "partial" | "error" | null`), and `color`.

**Defensive consumer reads:** read optional fields as `env.timezone ?? "UTC"`, `env.sync_run`, `env.activities ?? []`, `env.review_threads ?? []`, `env.activity_daily`, `env.actor_directory`, `env.commit_file_stats`, `env.repos ?? []`, `env.aggregates ?? []`, `env.repo_metrics ?? []`, and `env.range_query`. Consumers must ignore unknown fields within a supported major.

## Refs

Item, review-thread, and edge endpoint identifiers use a composite string ref (`^[^|]+\|.+$`):

```text
<source_id>|<external_id>
```

- `source_id` must never contain `|`.
- Split on the **first** `|` only.
- Do not parse `external_id`; GitLab global IDs contain `:` and `/`.

## Timezone

Top-level `timezone` is the configured IANA zone (default `"UTC"`). Absolute timestamps (`generated_at`, `updated_at`, `occurred_at`, etc.) remain ISO-8601 UTC; only calendar bucketing honors `timezone`:

- UI `today` / `this week` presets and heatmap day cells align to this zone.
- `GET /api/range` expands `from` / `to` dates to local day boundaries (`00:00:00.000` / `23:59:59.999`).
- `activity_daily` groups events by local `YYYY-MM-DD` day.
- `repo_metrics[].series` starts `day`/`week`/`month` buckets at local midnight and sub-day `2h`/`4h`/`6h` buckets at local even-hour boundaries.

## Config-Gated Projection

Config (`config/sources.json`) is the source of truth for what is surfaced. Any source or `(source_id, project_path)` absent from config is omitted at emit time from every contract surface on both static emits and `/api/range` (as well as review-candidates discovery):

`sources[]`, `repos[]`, `repo_stats[]`, `repo_metrics[]`, `items[]`, `edges[]`, `activities[]`, `review_threads[]`, `activity_daily`, `actor_directory`, and `commit_file_stats`.

- Gating is emit-time only; the canonical store retains removed sources/repos, so re-adding them to config restores their history without re-syncing (see `docs/DESIGN.md`).
- A disabled source (`"enabled": false`) remains declared in config and keeps appearing; only absence from config hides a source or repo.

## Display Metadata

Display colors come from config (`sources[].color` and sparse `repos[]` rows with required `source_id`, `project_path`, `color`). They are never stored in the canonical store and can be changed by re-emitting without re-fetching.

- Accepted formats: `#rgb` and `#rrggbb`. Consumers should re-validate before using in CSS.
- UI precedence: `browser repo override -> repos[] color -> sources[].color -> no highlight`.

## Items

`items[]` is a **bounded** payload (since `2.0.0`): complete for `item_window`, plus support rows for emitted edge endpoints, activity targets, and pinned program trackers. Do not derive full totals, full repo inventory, or a complete open-work queue from `items[]` — use `aggregates[]`, `repo_stats[]`, or the operational `GET /api/actionable` endpoint.

Schema-required fields: `id`, `source_id`, `kind`, `state`, `url` (the producer always emits all non-additive fields; `types.ts` marks only `body`, `review_threads`, `comments`, and `window_reasons` optional).

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `Ref` | Composite immutable identity `<source_id>\|<external_id>` |
| `source_id` | `string` | Source identifier |
| `external_id` | `string` | Provider immutable global ID |
| `kind` | `string` | Open vocabulary; known values: `issue`, `change_request` |
| `project_path` | `string \| null` | Mutable repo/project display path |
| `iid` | `integer \| null` | Mutable per-project number |
| `url` | `string` | Provider web URL |
| `title` | `string \| null` | Item title |
| `body` | `string \| null` | Optional (`4.5.0+`). Bounded display text (GitHub `body`, GitLab `description`); may end with a truncation marker |
| `state` | `ItemState` | `"open" \| "closed" \| "merged"` (`merged` for `change_request` only) |
| `state_raw` | `string \| null` | Raw provider state string |
| `state_reason` | `string \| null` | e.g. `completed`, `not_planned`, `duplicate`, or `null` |
| `is_draft` | `boolean \| null` | Draft status |
| `author` | `string \| null` | Author display string |
| `created_at` | `string \| null` | ISO-8601 UTC date-time |
| `updated_at` | `string \| null` | ISO-8601 UTC date-time |
| `closed_at` | `string \| null` | ISO-8601 UTC date-time |
| `merged_at` | `string \| null` | ISO-8601 UTC date-time |
| `labels` | `LabelDTO[]` | `{ name, scope, color }`; `name` verbatim, `scope` parsed from `scope::value` |
| `review_state` | `ReviewState \| null` | `"approved" \| "changes_requested" \| "review_required" \| null` |
| `ci_state` | `CiState \| null` | `"passing" \| "failing" \| "pending" \| "none" \| null` |
| `merge_state` | `MergeState \| null` | `"mergeable" \| "conflicting" \| "blocked" \| "unknown" \| null` |
| `review_threads` | `{ open, total } \| null` | Optional (`3.3.0+`). Resolvable thread counts for `change_request` as of last sync; `null` for issues/unreported |
| `comments` | `{ total } \| null` | Optional (`4.6.0+`). Provider-native comment count (GitHub PR `totalCommentsCount`, issue `comments.totalCount`; GitLab `userNotesCount`) |
| `milestone` | `string \| null` | Milestone name |
| `demand` | `integer \| null` | Broader attention score (comments + reactions/upvotes where available) |
| `last_seen_at` | `string \| null` | Latest successful observation in the canonical store |
| `window_reasons` | `ItemWindowReason[]` | Optional. One or more of `primary`, `edge_endpoint`, `activity_target`, `program_tracker` |

- `review_threads` is a point-in-time snapshot as of the item's last sync (like `ci_state`), not per-event state. GitHub paginates `PullRequest.reviewThreads.isResolved` to completion (leaving the sweep partial on failure/cap); GitLab computes `open = resolvableDiscussionsCount - resolvedDiscussionsCount`.
- Use `comments.total` for provider-aligned comment bubbles and `demand` for attention ranking.
- Ignore unrecognized `window_reasons` values. On legacy pre-v2 payloads, missing `window_reasons` means `primary`.

## Edges

Schema-required fields: `type`, `from`, `to`.

| Field | Type | Notes |
| --- | --- | --- |
| `type` | `string` | Open vocabulary: `closes`, `relates`, `mentions`, `parent`, `blocks` (and never-emitted inverses `child`, `blocked_by`) |
| `from` | `Ref` | Source endpoint (not necessarily the item declaring the edge) |
| `to` | `Ref` | Target endpoint |
| `from_state` | `ItemState \| null` | Endpoint state observed/reconciled at sync |
| `to_state` | `ItemState \| null` | Endpoint state observed/reconciled at sync |
| `lifecycle` | `EdgeLifecycle \| null` | `"declared" \| "fulfilled" \| "broken"` for `closes`; `null` for all other types |

- **`closes`**: `from` is a change request, `to` is an issue. `declared` = unresolved; `fulfilled` = change request merged and target closed; `broken` = change request closed unmerged.
- **Program tracker edges** (from an issue whose body has a `## Phase table` with at least one valid row, emitted in one direction only):
  - `parent`: `from` is the tracker issue, `to` is an issue named by a row (deduplicated per issue).
  - `blocks`: `from` is the prerequisite issue, `to` is the waiting issue, per `· after` dependency. A row without an issue ref is a gate; dependencies on a gate resolve transitively to the gate's own prerequisites. Read current endpoint state from `items[]`, as `from_state`/`to_state` reflect the tracker's last sync.
  - Only refs in the source's configured repositories resolve. Per-tracker bounds (in table order): first 500 phase-table rows read, first 200 distinct refs resolved, at most 1,000 `blocks` edges emitted. Removed rows drop their edges on the next full sweep.
- **Windowing**: `edges[]` emits relationships touching the primary item window, plus tracked endpoint rows in `items[]` (`edge_endpoint`). Exception: a pinned program tracker's `parent` edges and `blocks` edges between two children of pinned trackers are always emitted. Full lifecycle counts live in `aggregates[]`.

## Activities

See the [activities reference](contract-activities-reference.md) for provider mappings, review threads and actor identity.

`activities[]` is a newest-first feed of events (separate from current item state). Static `contract.json` windows `activities[]` to the **trailing 30 days** anchored to `generated_at` (since `4.0.0`); use `activity_daily` for trailing-12-month history or `GET /api/range` for wider raw spans. Row identity is the composite `source_id|external_id` (`id` and `summary` were removed in `4.0.0`).

Schema-required fields: `source_id`, `external_id`, `kind`, `action`, `occurred_at`.

| Field | Type | Notes |
| --- | --- | --- |
| `source_id` | `string` | Source identifier |
| `external_id` | `string` | Provider event ID or stable derived ID |
| `kind` | `string` | Open vocabulary: `issue`, `change_request`, `commit`, `push`, `branch`, `tag`, `repository`, `review`, `comment`, … |
| `action` | `string` | Open vocabulary: `opened`, `closed`, `merged`, `committed`, `pushed`, `force_pushed`, `created`, `deleted`, `approved`, `changes_requested`, `reviewed`, `dismissed`, `commented`, … |
| `project_path` | `string \| null` | Mutable repo/project display path |
| `target_kind` | `string \| null` | Target object kind when known |
| `target_ref` | `Ref \| null` | Immutable composite ref when targeting a tracked item |
| `target_iid` | `integer \| null` | Target per-project number |
| `title` | `string \| null` | Display title; falls back to target item's title when unstored |
| `url` | `string \| null` | Primary provider link (`null` when intentionally unlinked; no `target_url`) |
| `actor` | `string \| null` | Raw actor display string |
| `occurred_at` | `string` | ISO-8601 UTC event timestamp |
| `details` | `object \| null` | Open provider-specific JSON object (common keys below) |
| `first_seen_at` | `string \| null` | ISO-8601 UTC first observation |
| `last_seen_at` | `string \| null` | ISO-8601 UTC latest observation |

Common optional `details.*` keys:

| Key | Applies To | Semantics |
| --- | --- | --- |
| `sha` | `commit` | Full commit SHA |
| `message`, `body` | `commit` | Commit subject and optional message body |
| `branch`, `ref` | `commit` | Primary branch/ref (default branch whenever reachable from it) |
| `branches`, `refs` | `commit` | Full branch/ref membership when reachable from multiple branches (default first, side branches alphabetical) |
| `additions`, `deletions` | `commit` | Whole non-negative line counts, emitted as a pair or absent. Absent = unknown (render as unknown, not `0`) or **merge commit** (omitted to avoid double-counting against first parent) |
| `merge` | `commit` | `true` for commits with >1 parent; absent otherwise (never `false`). Distinguishes merges from unreadable counts (no backfill for pre-`4.8.1` rows) |
| `default_branch` | `commit` | Repo's default branch as of the storing sweep; absent = unknown (not "side branch") |
| `change_request` | `commit` | Three-state PR/MR link: `{ ref, iid }` found, `null` looked up and none, absent = unknown (never read absent as `null`) |
| `actor_avatar_url` | Supported events | Absolute HTTP(S) avatar URL when the provider links the matching actor account |
| `actor_profile_url` | Supported events | Provider-reported actor profile URL (e.g. GitHub review/comment author, including `/apps/<slug>` for App bots) |
| `node_id` | GitHub review comment | Matches `review_threads[].comments[].id` |

- **Commit feed**: covers the default branch plus live side branches discovered via push events, merged per SHA into one row. Branch membership reflects the last sweep that read the commit.
- **`details.change_request` lookup** (best effort; failures never mark a sweep incomplete, and a later upsert with a failed lookup drops an earlier link until re-read):
  - **GitHub**: rides on the existing GraphQL line-count query (merges included), checks up to 3 PRs, accepts only same-repo PRs (preferring merge commit match, then merged). Emits `{ ref, iid }` or `null` on success; absent on failure or if >3 PRs with none in-repo. Imported history reports `null`.
  - **GitLab**: one merged-MR listing per project per sweep (bounded to 1 day before the oldest default-branch commit being stored), matching merge, squash, and head commits. Emits `{ ref, iid }` or absent — never `null`.
- **URLs**: set only when reliable (item pages, commits, repos, branch/tag refs, push compare or fallback commit). GitHub comments link to `html_url`; GitLab comments stay `null` unless normalized.
- **Comment targets & titles (`4.9.1+`)**: GitLab sets `target_ref` in `normalize` from `note.noteable_id` / `target_id` (commit comments and pushes have none). GitHub REST comments lack a node ID, so `emit` resolves `(source, project_path, target_kind, target_iid)` against a unique live item and emits its immutable ref (`null` if renamed, deleted, or ambiguous). Rows with a target and no stored title inherit the target's title. Comment bodies are never emitted in `activities[]`; match GitHub `details.node_id` or GitLab `url` `#note_<id>` against `review_threads[].comments[].id`.
- **Review activities (`kind: "review"`)**: GitHub emits one row per submitted PR review dated by `submittedAt` (`approved`, `changes_requested`, `reviewed`, `dismissed`; `PENDING` skipped). GitLab emits one `review`/`approved` row per `MergeRequest.approvedBy` dated by `merged_at ?? updated_at` (approximate). Counting `approvedBy` (not the `approved` boolean) avoids vacuous approvals on MRs without approval rules.

## Review Threads

Top-level `review_threads[]` (`4.1.0+`) is the current provider review-thread inbox for loaded change requests (filtered to the same item projection as `items[]` on both static and `/api/range` emits).

Schema-required fields: all except `last_comment_at`.

| Field | Type | Notes |
| --- | --- | --- |
| `id`, `source_id`, `external_id` | `Ref`, `string`, `string` | Provider thread identity |
| `project_path` | `string \| null` | Repository display path |
| `target_ref`, `target_iid` | `Ref`, `integer \| null` | Owning change request |
| `title`, `url` | `string \| null` | Owning title and thread URL |
| `is_resolved`, `is_outdated` | `boolean`, `boolean \| null` | Current resolution and outdated state |
| `resolved_by` | `string \| null` | Resolver display string |
| `path`, `line`, `start_line` | `string \| null`, `integer \| null` | Diff location metadata |
| `comments_total` | `integer` | Total comments in the thread |
| `comments` | `ReviewThreadCommentDTO[]` | Preview capped to the **oldest** comments: `{ id, author, avatar_url?, body, url, created_at, updated_at }` (all required except optional nullable `avatar_url`, `4.2.0+`) |
| `last_comment_at` | `string \| null` | Optional (`4.3.0+`). True newest-comment instant independent of preview cap; prefer for recency sorting, falling back to `comments[]` then `last_seen_at` |
| `last_seen_at` | `string \| null` | Latest observation timestamp |

GitHub reads `PullRequest.reviewThreads` (`avatarUrl` for avatars, `comments(last:1)` for `last_comment_at`). GitLab reads the MR Discussions REST API for **resolvable** discussions only, resolving relative `avatar_url` values against the source host.

## Actor Directory

`actor_directory` (`4.7.0+`) maps raw `activities[].actor` strings to canonical identities and flags bots, using the same `actor_key` grouping, config `identities[]`, deterministic display-name selection, and bot/exclusion rules as `repo_metrics[].top_actors` (since `actor_key` is not emitted on `ActivityDTO`).

Shape: `{ identities: Array<{ name: string, actors: string[], bot: boolean }> }`.

- **Grouping**: identities are joined **only** by the stored `actor_key` (so two name spellings sharing an `email:<hash>` merge with no config) and explicit config `identities[]` (bridging different keys). The producer never guesses a merge from a shared display string (e.g. `root`, `Ubuntu`); under-merging is deliberate and resolved by adding the facet to `identities[]`.
- **Addressable set**: `actors[]` contains every distinct raw `activities[].actor` resolving to the identity plus `name` itself (so a config-declared `name` may not appear in `activities[]`). Only non-empty display strings are published; opaque keys are never emitted.
- **Contested strings**: each raw actor string resolves to **at most one** identity. A string held by multiple identities is published under none of them (consumers rank it on its own), except when it is exactly one declared identity's `name`. Two config identities declared with the same `name` and observed only under that string publish neither. An identity with no remaining uncontested strings is omitted.
- **Keyless backfill fold**: a group whose rows carry no stored `actor_key` (pre-backfill rows) folds into the **single** stored identity sharing that display string, contributing its bot marker. If multiple stored identities share the string, it is contested and not folded.
- **Bot flag**: `bot` is `true` for auto-detected service accounts (GitHub `[bot]` suffix, GitLab `project_`/`group_<id>_bot_…`) or `exclude_actors[]` matches. A merged identity is a bot only when **every** facet is bot-marked. Hide bots from rankings only; keep their rows in totals.
- **Ordering**: `identities` is sorted by `name` and each `actors[]` is sorted.

## Commit File Stats

[Field examples and limits](contract-activities-reference.md#commit-file-stats)

`commit_file_stats` (`4.9.0+`) is an optional per-repository aggregate of the files and directories changed most by **non-merge** commits in the emitted `activities[]` (trailing 30 days on static emit, requested span on `/api/range`). Merge commits are excluded to avoid double-counting against the first parent. Only paths and line counts are aggregated; patch text is never stored.

- **Envelope shape**: `{ repos: RepoCommitFileStatsDTO[] }`, one entry per repo with at least one non-merge commit in the window, sorted by `(source_id, project_path)`.
- **Repo fields**: `source_id`, `project_path`, `commits` (non-merge commits in window), `scanned` (subset with a file list), `truncated` (scanned commits whose file list the provider capped), `files` (total distinct paths touched), `top_files` (max 20), `top_dirs` (max 12). Because file data catches up over bounded sweep passes, rankings cover only `scanned` commits.
- **Entry fields** (`top_files` / `top_dirs`): `path`, `commits`, `additions`, `deletions`, `authors`, `shas`.
  - Ordered by `commits` desc, then `additions + deletions` desc, then `path` asc.
  - Directories are at most the first two path segments ending in `/` (`./` for repo root) and count each commit once regardless of how many files inside it the commit touched.
  - `authors` counts distinct raw canonical-store `actorKeys` (falling back to `activity.actor?.trim()`). Unlike `repo_metrics[].top_actors`, `buildCommitFileStats` does **not** apply config `identities[]` merges or `exclude_actors` bot filtering.
  - `shas` holds up to 100 newest-first 12-character prefixes of `activities[].details.sha`; `commits` is the full count.
- **Absence vs empty**: omitted when no enabled source runs the file pass **and** the store holds no file lists for the window. Present with `scanned: 0` means collection is active (or another source/cached file list triggered emission) and those commits are not scanned yet.
- Consumers can merge `top_files`/`top_dirs` across visible repos, but cannot re-rank for a subset of commits (e.g. one author or branch).

## Activity Daily

[Daily buckets and read endpoint](contract-activities-reference.md#activity-daily)

`activity_daily` (`ActivityDailyDTO`, `4.0.0+`) provides sparse per-day, per-kind activity counts so the trailing-12-month Activity Overview renders without fetching unbounded raw `activities[]`.

- **Scope difference**:
  - Static `contract.json` buckets the **full canonical activity history** for configured repos (`total` matches that full count).
  - `GET /api/range` buckets all in-range activities, including non-commit events when `view=commits`.
- **Fields**: `timezone` (matches envelope), `from` / `to` (`YYYY-MM-DD`; `to` is `generated_at`'s local calendar day, `from` is the earliest active day or `to` when empty), `total` (sum of all bucket counts), `by_kind` (open count map matching sum of `days[].by_kind`), and `days[]` (ascending, sparse — zero-count days omitted; each `{ date, count, by_kind }`). Align trailing-window rendering to `to` / `generated_at`, not the viewer's wall clock.

### `GET /api/activity-daily`

The read-only API sidecar and standalone `app-server` serve the full-history aggregate directly from the emitted `contract.json` (no store query):

```text
GET /api/activity-daily  ->  { "activity_daily": ActivityDailyDTO | null }
```

Windowed clients using `/api/range` fetch this route to keep the trailing-12-month overview full. Returns `null` on pre-`4.0.0` contracts and `404` before the first emit.

## Aggregates

`aggregates[]` (`1.3.0+`) holds authoritative pre-computed totals over the full live canonical set (for configured repos) before item windowing.

| Scope | Meaning |
| --- | --- |
| `global` | Full canonical live totals for all items and edges |
| `boardWindow` | Board item-window totals; selected by `item_updated_at` |
| `graphWindow` | Graph overview totals; selected by `edge_endpoint_updated_at`, `stats.items` = rendered graph nodes |
| `focus` | Focus-local subgraph totals; schema-supported, never backend-emitted |

Each row has `scope`, `window` (`{ kind: "full" | "active_since" | "focus", basis, since, days, edge_filter: "all" | "no_mentions" | null }`), and `stats` (`{ items, by_state, by_kind, by_lifecycle }`, with open count maps).

Backend emits: `global` (`full`), `boardWindow` (`full` + `1w`, `2w`, `1mo`, `3mo`), and `graphWindow` (`full` + `1w`, `2w`, `1mo`, `3mo` with `edge_filter: "no_mentions"`). Use a row only when its scope, window, and edge filter exactly match the view; local computation from `items[]` is complete only inside `item_window`.

## Item Window

`item_window` describes the bounded `items[]` payload. Static emits use `scope: "boardWindow"`, `basis: "item_updated_at"`, and a **90-day** `active_since` preset relative to `generated_at`.

| Field | Type | Notes |
| --- | --- | --- |
| `scope` | `"boardWindow"` | Primary window scope |
| `window` | `AggregateWindowDTO` | Window descriptor |
| `primary_items` | `integer` | Loaded rows belonging to the primary window |
| `edge_endpoint_items` | `integer` | Loaded rows outside the primary window included for emitted edge endpoints |
| `activity_target_items` | `integer` | Optional (`4.4.0+`). Loaded rows outside the primary window included to resolve **any** in-range activity's `target_ref` (`4.9.1+`) or commit `details.change_request` (`4.8.2+`). Emitted as `0` on static/full projections |
| `total_items` | `integer` | Full live canonical item count before windowing |
| `truncated` | `boolean` | `true` when at least one live item is omitted from `items[]` |

Counts for `edge_endpoint_items` and `activity_target_items` are per reason when a row carries both.

**Program tracker pin (`4.8.0+`, static and `/api/range`):** an item is pinned when **all three** hold: `state === "open"`, exact label `workflow::tracking` (triager-controlled gate so arbitrary issue authors cannot pin rows), and at least one live outgoing `parent` edge. At most **100** trackers are pinned per projection (newest `updated_at`, ties broken by ascending `id`).

- Pinned trackers are always emitted with `program_tracker` in `window_reasons`. Outside the primary window they do **not** get `primary` (and do not count in `primary_items`); as endpoints of emitted edges they also carry `edge_endpoint` and count in `edge_endpoint_items`.
- Their `parent` edges and `blocks` edges whose two endpoints are both children of pinned trackers are always emitted (bringing children as `edge_endpoint` rows and their `review_threads[]`).
- Closed trackers and `closes` edges into children are **not** pinned. `primary_items`, `aggregates[]`, `repo_stats[]`, and `repo_metrics[]` are unaffected by the pin.

## Range Query

`GET /api/range` returns the same `ContractEnvelope` shape with `range_query` set to `{ kind: "time_range", timezone, from, to }` (inclusive UTC timestamps expanded at `timezone`'s day boundaries). Static `emit` **never** emits `range_query`. The handler validates the query and opens the configured canonical store read-only.

The UI adds `&view=commits` to the date query (`4.11.0`) until a page that needs
the complete range is opened. The response
sets `range_query.view` to `"commits"`, keeps only commit activities and the
items named by their `details.change_request.ref` without `body`, and returns
empty `edges[]` and `review_threads[]`. Window metadata, item reasons and
all summaries (including `activity_daily`) still describe the complete
projection. Unknown views return HTTP 400.

Omit `view` for the full range. Differences from static `emit`:

- **Primary items**: filtered by `updated_at` in the closed `[from, to]` interval. Note: `item_window.window` is still emitted as `{ kind: "active_since", basis: "item_updated_at", since: range.from, days: null, edge_filter: null }`; read the upper bound from `range_query.to`.
- **Edges**: included when touching a primary item or when a tracked endpoint was updated inside `[from, to]`, plus pinned tracker edges.
- **Support items**: outside-window items are added for tracked edge endpoints (`edge_endpoint`), pinned program trackers (`program_tracker`), and targets named by any in-range activity's `target_ref` or commit `details.change_request` (`activity_target`).
- **`activities[]`**: filtered to `occurred_at` in `[from, to]` (not capped to 30 days).
- **`activity_daily`**: buckets only the in-range `activities[]` (not full history).
- **`review_threads[]` & `commit_file_stats`**: scoped to the range's loaded items and `activities[]`.
- **`aggregates[]` & `repo_stats[]`**: unchanged — remain full live canonical totals over configured repos.
- **`sync_run`**: omitted.

## Repo Stats

`repo_stats[]` provides un-windowed live item inventory per configured repository, keyed by `(source_id, project_path)` (`project_path` nullable):

- `items`: full live item count for the repo.
- `by_state`, `by_kind`: open count maps over those live items.

## Repo Metrics

[Metric definitions and scoring](contract-repo-metrics-reference.md)

`repo_metrics[]` (`2.2.0+`) provides window-scoped per-repository analytics keyed by `(source_id, project_path)`. Do not treat it as full inventory (use `repo_stats[]`).

| Field | Required | Notes |
| --- | --- | --- |
| `source_id`, `project_path` | Yes | Repo bucket key (`project_path` nullable) |
| `repo_url` | No | Optional nullable canonical GitHub/GitLab repo URL (`3.2.0+`); display only |
| `window` | Yes | `{ kind: "time_range" \| "active_since", basis: "repo_activity", from, to, bucket }`. `bucket` is `2h`, `4h`, `6h` (1–3 day windows tiled into 12 local-clock points, `3.5.0+`), `day`, `week`, or `month`. Treat unknown widths as opaque points |
| `totals` | Yes | `RepoMetricStatsDTO` for the full window |
| `series` | Yes | Array of `{ bucket_start, bucket_end, stats: RepoMetricStatsDTO }` |
| `top_actors` | No | Bounded canonical actor summaries (not an unbounded directory) |
| `data_quality` | Yes | `{ activity_available, observed_since, last_activity_at, notes }`. Both timestamps are **all-time** repo bounds (may lie outside `window`; `null` if none) |

**Stats (`RepoMetricStatsDTO`):** required counts `items_active`, `items_opened`, `items_closed`, `change_requests_opened`, `change_requests_closed`, `change_requests_merged`, `activities`, `commits`, `pushes`, `comments`, `reviews`, `approvals`, `edge_declared`, `edge_fulfilled`, `edge_broken`; optional additive counts `activity_score` (`2.4.0+`) and `unresolved_review_threads` (`3.3.0+`, sum of `review_threads.open` across active change requests); and open breakdown maps `by_item_state`, `by_item_kind`, `by_activity_kind`, `by_activity_action`, `by_edge_type`, `by_edge_lifecycle`, `by_review_state`, `by_ci_state`, `by_merge_state`, `by_label_scope`.

- **`activity_score`** (unweighted sum, `number >= 0`; `items_active` and `pushes` excluded; treat as an opaque sortable signal):
  `commits + max(0, items_opened - change_requests_opened) + change_requests_opened + change_requests_merged + comments + reviews + approvals`.
- **`reviews` vs `approvals`**: activity-event counts, not current `review_state` counts. On GitHub `approvals <= reviews`; on GitLab every review event is an approval so `approvals == reviews`. Compare `approvals` across providers.
- **Coverage badge** (derived client-side from `data_quality` against `window`): `no data` (`!activity_available`), `idle` (`last_activity_at` before `window.from`), `partial` (`observed_since` inside `window`), else `active`.

### Actor Identity

`top_actors[]` groups by canonical `actor_key` (never raw display string), so one person collapses across usernames and commit names.

| Field | Required | Notes |
| --- | --- | --- |
| `actor_key` | Yes | Opaque, non-PII scheme-prefixed key: `provider-user:<source_id>:<username>`, `email:<hash>`, `name:<normalized>`, or `person:<slug>` (config-merged). Username wins over email |
| `display_name` | Yes | Config declared name if matched, else most frequent raw name (tie-broken case-insensitively, then by code unit) |
| `actor` | Yes | Backward-compatible copy of `display_name`; render `display_name` and key lists on `actor_key` |
| `aliases` | No | Other distinct observed names, sorted; omitted when none |
| `profile_url` | No | Nullable provider profile URL (`3.4.0+`, e.g. `https://<host>/<username>` or GitHub App `/apps/<slug>`). Emitted for `provider-user` and `person` rows using a username **observed on that source**; omitted for `email`/`name` keys and unsupported sources |
| `activities`, `commits`, `items_opened`, `change_requests_merged` | Yes | In-window non-negative integer counts |

- **Config `identities[]`**: read at emit time (never stored, never exposes raw email) to merge distinct keys into `person:<slug>`. Global unless `source_ids[]` scopes the entry. Changing it does not change the contract version.
- **Bot exclusion**: `top_actors[]` omits GitHub `[bot]` suffixes, GitLab `project_`/`group_<id>_bot_…` accounts, and config `exclude_actors[]` matches. Excluded actors still count in `totals` and `series`.

## Sync Checkpoints

Optional `sync_run` (`4.10.0+`) is emitted by the sync runner after each committed source leg (the last leg uses the final emit). A scheduled incremental loop iteration publishes only the final emit, so it never shows `running`; full sweeps and manual runs publish every checkpoint. A failed leg does not block committed data from another source. Dry-runs, refused writer leases, and all-failed runs emit nothing. Standalone `emit` and `/api/range` omit `sync_run` (absence means current-run completeness is unknown, not complete).

```json
{
  "mode": "full",
  "source_scope": null,
  "status": "running",
  "sources": [
    { "source_id": "github:github.com", "status": "ok" },
    { "source_id": "gitlab:gitlab.example", "status": "pending" }
  ]
}
```

- `mode`: `"full" | "incremental"`. `source_scope`: `null` for all sources, or the selected `source_id`.
- `sources[]`: every source selected for the run (including ones not yet in the store). Per-source `status`: `pending` (not yet committed; retains prior stored data, never proves freshness), `ok`, `partial`, `error`, `skipped` (disabled or missing credentials).
- Top-level `status`: `running` at intermediate checkpoints, then the worst completed outcome (`error` > `partial` > `ok`; `skipped` is neutral) at the final checkpoint.
- A consumer gating on a full all-source sync must require `mode: "full"`, `source_scope: null`, `status: "ok"`, and every expected source present with `status: "ok"` (`skipped` does not prove coverage). A single-source gate may accept that source's `ok` full-leg checkpoint while siblings are `pending` or failed.
- `sources[].last_status` and `last_success_at` remain historical stored health. `generated_at` and file mtime (used for container health) reflect publication, not full all-source completion.

## Operational Endpoints (Not Contract)

The read-only API sidecar and standalone `app-server` expose operational routes outside `ContractEnvelope` (they do not carry or bump `contract_version`):

- Full route table (including `GET /api/actionable` and `GET /api/activity-daily`): [runtime-control-reference.md](runtime-control-reference.md#http-routes).
- Focused canonical-history traversal (`GET /api/graph-neighborhood`, schema `symphony-board-graph-neighborhood/1`, including `scope=program`): [runtime-control-reference.md](runtime-control-reference.md#graph-neighborhood-query). Note that `item.body` is stripped from graph-neighborhood node payloads.

## Version Rules

- **patch** (`X.Y.z`): clarification or producer behavior refinement; no shape or breaking semantic change.
- **minor** (`X.y.0`): additive only. New top-level fields must be optional and/or nullable. A new field on an **optional or newly-added** object may be schema-`required` when always emitted (old consumers ignore unknown fields). Old consumers must keep working.
- **major** (`x.0.0`): breaking shape or semantic change — removed/renamed/repurposed fields, narrowing an emitted collection, or tightening `required` on an object existing consumers depend on.

Hard rules: never remove or repurpose a field within a major; consumers ignore unknown fields within a supported major; producers validate strictly before emitting.

## Changing The Contract

1. Update `packages/contract/contract.schema.json` and `packages/contract/types.ts` in the same commit.
2. Bump `CONTRACT_VERSION` in `src/contract/version.ts`.
3. Update `docs/CONTRACT.md`, `packages/contract/README.md`, `README.md`, and `docs/DESIGN.md` (enforced by `test/contract-docs.test.ts`).
4. Update `test/contract.test.ts`, plus `src/contract/validate.ts` and `test/validate.test.ts` if using a new JSON Schema keyword.
5. Update UI model/loading code when consuming the change.
6. Run validation:

```sh
pnpm run typecheck && pnpm test
pnpm --filter @symphony-board/ui run build && pnpm --filter @symphony-board/ui run test && pnpm --filter @symphony-board/ui run smoke
pnpm run emit --out data/contract.json && pnpm run validate --in data/contract.json
```

## Validation

`emit` validates the envelope before writing and refuses invalid JSON. Validate an existing file with:

```sh
pnpm run validate --in data/contract.json
```

`src/contract/validate.ts` is a focused, zero-dependency validator implementing the core draft 2020-12 subset (`$ref`, `type`, `enum`, `pattern`, `format: "date-time"` via `Date.parse`, `minimum`, `required`, `additionalProperties`, `properties`, `items`). It currently does **not** enforce `minLength` or `minItems` keywords present in `contract.schema.json`. `--no-validate` on `emit` is an emergency escape hatch only.

## Version History

### v4

| Version | Kind | Summary |
| --- | --- | --- |
| `4.11.0` | minor | Added optional `range_query.view` for the [Commits projection](#range-query). |
| `4.10.0` | minor | Added optional top-level `sync_run` checkpoint coverage for per-source publication. |
| `4.9.1` | patch | Filled `target_ref` / `title` on comment rows; `/api/range` includes the target of any in-range activity as `activity_target`. |
| `4.9.0` | minor | Added optional top-level `commit_file_stats` per-repo changed file/directory aggregates. |
| `4.8.2` | patch | Documented optional `details.change_request` on commits (`{ ref, iid }`, `null`, or absent); `/api/range` includes those change requests as `activity_target`. |
| `4.8.1` | patch | Documented optional `details.merge` (`true` on multi-parent commits) and `details.default_branch` on commit rows. |
| `4.8.0` | minor | Added `items[].window_reasons` value `program_tracker` to pin up to 100 open `workflow::tracking` trackers (and their `parent` / child-to-child `blocks` edges). |
| `4.7.3` | patch | Documented one-way `parent` and `blocks` edges emitted from program tracker phase tables (GitHub). |
| `4.7.2` | patch | Documented optional `details.actor_avatar_url` on supported activity rows. |
| `4.7.1` | patch | Documented optional `details.additions` / `details.deletions` pair on non-merge commit rows. |
| `4.7.0` | minor | Added optional top-level `actor_directory` mapping raw `activities[].actor` strings to canonical identities and bot flags. |
| `4.6.0` | minor | Added optional nullable `items[].comments` (`{ total }`) for provider-native discussion comment counts. |
| `4.5.0` | minor | Added optional nullable `items[].body` for bounded provider issue/PR/MR descriptions. |
| `4.4.0` | minor | Added `items[].window_reasons` value `activity_target` and optional `item_window.activity_target_items` for range review targets. |
| `4.3.0` | minor | Added optional nullable `review_threads[].last_comment_at` for true newest-comment timestamp independent of preview cap. |
| `4.2.1` | patch | Made `config/sources.json` the source of truth at emit time; unconfigured sources/repos are omitted from all surfaces (no store purge). |
| `4.2.0` | minor | Added optional nullable `review_threads[].comments[].avatar_url`. |
| `4.1.0` | minor | Added optional top-level `review_threads[]` detail rows for loaded change requests. |
| `4.0.0` | major | Windowed static `activities[]` to trailing 30 days; removed activity `id` and `summary`; added optional top-level `activity_daily`. |

### v3

| Version | Kind | Summary |
| --- | --- | --- |
| `3.5.0` | minor | Added sub-day `repo_metrics[].window.bucket` widths (`2h`, `4h`, `6h`) tiling 1–3 day windows into 12 points. |
| `3.4.0` | minor | Added optional nullable `repo_metrics[].top_actors[].profile_url`. |
| `3.3.0` | minor | Added optional nullable `items[].review_threads` (`{ open, total }`) and optional `repo_metrics[].totals.unresolved_review_threads`. |
| `3.2.1` | patch | Populated `details.branches` / `details.refs` on multi-branch commits; clarified `details.branch` / `details.ref` as primary branch. |
| `3.2.0` | minor | Added optional nullable `repo_metrics[].repo_url`. |
| `3.1.1` | patch | Aligned `repo_metrics[].series` bucket boundaries to the envelope `timezone`. |
| `3.1.0` | minor | Added optional top-level `timezone` and relaxed `range_query.timezone` from `"UTC"` literal to any IANA zone string. |
| `3.0.0` | major | Removed `repo_metrics[].data_quality.truncated` (always `false`; use `item_window.truncated` and coverage timestamps). |

### v2

| Version | Kind | Summary |
| --- | --- | --- |
| `2.5.0` | minor | Added `repo_metrics[].data_quality.last_activity_at` (all-time latest activity instant). |
| `2.4.0` | minor | Added optional `activity_score` to `repo_metrics` stats (later recalibrated to the current unweighted event sum). |
| `2.3.0` | minor | Added canonical actor identity fields (`actor_key`, `display_name`, `aliases`) to `repo_metrics[].top_actors[]`. |
| `2.2.1` | patch | Added `kind: "review"` activity ingestion and clarified `reviews` / `approvals` as activity-event counts. |
| `2.2.0` | minor | Added optional top-level `repo_metrics[]` for window-scoped per-repo analytics. |
| `2.1.0` | minor | Added optional top-level `range_query` metadata for `GET /api/range` responses. |
| `2.0.0` | major | Windowed `items[]` and `edges[]` (with `window_reasons`); added required `item_window` and `repo_stats[]`. |

### v1

| Version | Kind | Summary |
| --- | --- | --- |
| `1.3.0` | minor | Added optional top-level `aggregates[]` for scope/windowed server-computed totals. |
| `1.2.0` | minor | Added optional top-level `activities[]` developer event feed. |
| `1.1.0` | minor | Added `sources[].color` and optional sparse top-level `repos[]` highlight colors. |
