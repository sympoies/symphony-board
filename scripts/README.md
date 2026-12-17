# scripts/

Repository helper scripts. Most are read-only; CI scripts write only their
declared outputs.

## Read-Only Inspection & Checks

| Script | Purpose |
| --- | --- |
| `contract-summary.sh [contract.json]` | Counts sources, items, edges, and activities in a contract (default `data/contract.json`; needs `jq`). |
| `db-summary.sh [db_path]` | Summarizes sources, live/tombstoned rows, and recent sync runs in SQLite using `PRAGMA query_only` (default `data/symphony.db`; needs `sqlite3`). |
| `check-app-versions.sh` | Verifies `packages/{desktop,desktop-standalone,android}` match root `package.json` across `package.json`, `Cargo.toml`, `Cargo.lock`, and `tauri.conf.json` (needs `jq`). |
| `check-release-version.sh <tag>` | Runs `check-app-versions.sh` and checks `<tag>` matches root `package.json`. Used by `publish-image.yml` and `package-desktop-release.sh`. |

## Local Install & Deploy

| Script | Purpose |
| --- | --- |
| `install-hooks.sh` | Installs the lefthook pre-push hook (wired as `prepare` in `package.json`) into the repo's hooks dir without altering any global `core.hooksPath`. See script header for details. |
| `install-release-app.sh [PATH] [options]` | macOS only. Extracts an unsigned release `.zip` (or takes a `.app`), strips `com.apple.quarantine`, copies to `/Applications`, and opens it. Defaults to the newest matching file in `~/Downloads`. Options: `--no-install`, `--no-open`, `--resign`, `--downloads-dir DIR`. |
| `active-compose-file.mjs` | Prints `docker/compose.pg.yaml` when `SYMPHONY_BOARD_ENV=postgres`, else `docker/compose.yaml` (exit 2 on invalid value). |
| `lib/repo-env.mjs` | Shared `.env` / environment reader used by `active-compose-file.mjs`. |

## Release

| Script | Purpose |
| --- | --- |
| `release.sh [--dry-run\|--execute\|--resume\|--verify-only] [--version X.Y.Z]` | Cuts or verifies a GitHub Release (GHCR images + macOS bundles). See [RELEASING.md](../RELEASING.md). |
| `package-desktop-release.sh [options]` | Builds thin and standalone macOS `.app` bundles, zips them as unsigned release assets, and writes `SHA256SUMS`. |

## Demo

| Script | Purpose |
| --- | --- |
| `demo/build-demo-contract.sh` | Regenerates `site/demo-contract.json` from public-only `config/sources.demo.json` using a throwaway `data/demo.db`. Needs `GITHUB_TOKEN` and `GITLAB_TOKEN`. |
| `demo/narrow-landing-window.mjs [contract.json] [days]` | Idempotent post-step that narrows only `item_window.window` on a frozen demo contract to a trailing N-day landing window. |

## CI

| Script | Purpose |
| --- | --- |
| `ci/coverage.sh` | Runs backend and UI `.ts` logic coverage via `c8`, merges LCOV, and enforces the line floor. React `.tsx` is gated by render-smoke instead. |
| `ci/coverage-summary.sh [lcov]` | Emits a Markdown coverage summary for CI job summaries and PR comments. |
| `ci/coverage-badge.sh [lcov] [out.svg]` | Renders the SVG coverage badge published to the `coverage-badge` branch. |
| `ci/pg-e2e.sh` | Runs the store-conformance suite and live e2e against a throwaway Postgres container (`pnpm run test:pg-e2e`; needs Docker). |
| `ci/pg-compose-smoke.sh` | Builds images, starts an isolated `compose.pg.yaml` stack, validates the served contract, and checks `/api/stats` reports `driver: "postgres"` (`pnpm run test:pg-compose`; needs Docker). |
| `ci/dispatch-release.sh <owner/repo>` | Sends a `repository_dispatch` from `publish-image.yml` (stdin payload, requires HTTP 204) and optionally waits for a correlated downstream run. Needs `DISPATCH_TOKEN`. |

## Fixtures & Package Scripts

- Provider fixture seeders and UI probe: [scripts/fixtures/README.md](fixtures/README.md)
- Standalone Node sidecar helper: `packages/desktop-standalone/scripts/prepare-node-sidecar.sh`
- Android generated-project setup: `packages/android/scripts/prepare-generated-android.mjs`
