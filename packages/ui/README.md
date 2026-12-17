# @symphony-board/ui

Read-only Vite + React web UI for `symphony-board`. It imports DTO types from
`@symphony-board/contract` (major v4), fetches `./contract.json`, and never
accesses databases, provider APIs, or backend source modules directly.

Browser dependencies and the build step live here; the backend stays buildless.

## Pages

Default tab order (customizable per device in Settings): Live (when enabled),
Commits, Activity, Metrics, Board, Graph, Items, Reviews, Settings.

| Page | Route | Primary data | Purpose |
| --- | --- | --- | --- |
| **Board** | `#/board` | `items[]`, `aggregates[]` | 5 columns (`Trackers`, `Open`, `Closed`, `Follow-up`, `Change requests`). `Trackers` pins open `workflow::tracking` issues with program progress across date ranges. |
| **Graph** | `#/graph` | `edges[]`, `/api/graph-neighborhood` | React Flow relationship graph. Focusing an item loads up to 5 hops (200 nodes / 500 edges); focusing a tracker opens its dependency-ordered program view (`scope=program`). |
| **Activity** | `#/activity` | `activities[]`, `activity_daily` | Virtualized, newest-first event feed with inline detail, quoted review comments, and wide-screen overview/ranking panes. |
| **Commits** | `#/commits` | `activities[]`, `commit_file_stats`, `/api/commit-files` | Commit-only SCM log grouped by date with repo/branch/author filters (`actor_directory`), diff stats, merge tags, Hot files, and on-demand changed-file tree. |
| **Items** | `#/items` | `items[]` | Newest-updated issue and PR/MR lookup list scoped by the shared date range. |
| **Reviews** | `#/reviews` | `review_threads[]` | Review-thread inbox with resolved/outdated state, file/line metadata, and comment previews. |
| **Metrics** | `#/repo-analytics` | `repo_metrics[]` | Per-repo totals, trend bars, top actors, coverage badge, and deep-links to Activity, Commits, and Reviews. |
| **Live** | `#/live` | `/api/live`, `/api/live-snapshot` | Opt-in realtime webhook feed (off by default); does not read the contract. |
| **Settings** | `#/settings` | `localStorage`, `repo_stats[]`, optional `/api/config` | Display preferences (`Connection & sync`, `Appearance`, `Navigation`, `Board & repositories`, `Commits`, `Live`) plus the writer-owned **Sources** tab when enabled. |
| **Diagnostics** | `#/debug` | `/api/stats`, `/api/logs`, `/api/token-rate-limits` | Hidden troubleshooting page toggled with `Cmd+/` or `Ctrl+/`; renders even if the contract fails to load. |

Board, Graph, Activity, Commits, Items, and Metrics share one URL-backed date
range (`today`, `yesterday`, `this week`, `last week`, `1w`, `1mo`, `3mo`,
`6mo`, `1y`). Static contracts serve the emitted window; custom ranges query
`/api/range` (locked to the snapshot when built with
`VITE_SYMPHONY_BOARD_STATIC`).

Highlight color resolution: browser repo override → `repos[]` color →
`sources[].color` → none.

For architecture and API details, see [docs/DESIGN.md](../../docs/DESIGN.md#ui)
and [docs/runtime-control-reference.md](../../docs/runtime-control-reference.md).
For manual sync and Live setup, see [docs/running.md](../../docs/running.md).

## Commands

Run from the repository root with `pnpm --filter @symphony-board/ui <script>`:

| Script | Purpose |
| --- | --- |
| `dev` | Start Vite dev server against `packages/ui/public/contract.json`. |
| `build` | Type-check and build production bundle to `dist/`. |
| `build:standalone` | Type-check and build standalone macOS bundle to `dist-standalone/` (points at `http://127.0.0.1:8787/`). |
| `build:dev` | Build React StrictMode bundle to `dist-dev/` for `smoke:dev`. |
| `typecheck` | Run `tsc -p tsconfig.json --noEmit`. |
| `test` | Run pure view-model and preference unit tests (`test/*.test.ts`). |
| `smoke` | Run headless-Chrome render-smoke against `dist/`. |
| `smoke:dev` | Run render-smoke against `dist-dev/` (StrictMode; also run in CI). |
| `smoke:standalone` | Run render-smoke against `dist-standalone/`. |
| `preview` | Preview the built `dist/` bundle locally. |

## Previewing Real Data Locally

`packages/ui/public/contract.json` is a tracked sample contract—never commit
live provider data to it. To inspect a real sync in Vite, emit to `data/`, copy
temporarily, and restore when done:

```sh
pnpm run emit --out data/contract.json
pnpm run validate --in data/contract.json
cp data/contract.json packages/ui/public/contract.json
pnpm --filter @symphony-board/ui dev
git restore packages/ui/public/contract.json
```

For `/api/range`, manual sync, and Live testing, run the Docker Compose stack
(see [docs/running.md](../../docs/running.md#docker-compose)).

## Smoke Test

`render-smoke.mjs` loads the built app in headless Chrome and verifies:

- **All pages & navigation:** every route renders without console errors,
  including deep-link search, focus routing, and configured display colors.
- **Date ranges & summaries:** shared range presets, default-range setting, and
  scoped Board/Graph summaries via mocked `/api/range`.
- **Trackers & Graph:** pinned tracker progress, relation-type toggles and
  legend, tracker program view (`scope=program` and fallback), and focus reload
  behavior.
- **Commits & Activity:** virtualized large feeds, responsive layout tiers
  (phone reader, compact split, laptop, wide), merge-commit tagging,
  change-request links, Hot files pane, and Activity detail/ranking panes.
- **Control plane:** mocked `/api/sync-control` states (idle, running, reload
  on completion) and Settings advanced manual-sync controls.

Set `CHROME_BIN` if Chrome is not installed at the default path.
