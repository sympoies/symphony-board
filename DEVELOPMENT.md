# Development Guide

Setup, repository layout, validation gates, and change checklists for
`symphony-board`. Read [AGENTS.md](AGENTS.md) before editing; see
[docs/README.md](docs/README.md) for the full documentation map.

## Core Principles

- **Keep the three layers separate:** raw store, canonical DB, and versioned
  contract. The database schema is internal, not the consumer API.
- **Keep pure logic pure:** provider network calls live in `src/sources/*`, DB
  IO in `src/db/*`, orchestration in `src/sync-engine.ts`, and `normalize` /
  `buildContract` stay pure and replayable.
- **Immutable identity:** key items on `(source_id, external_id)`, never on
  mutable `project_path` or `iid`.
- **Disappearance rule:** only a full, complete sweep may soft-delete unseen
  items or intra-source edges. Partial, failed, and incremental runs never
  tombstone.
- **One writer per store:** `board` in Docker, `app-server` in the standalone
  app. Read-only API, UI, thin clients, and the `live` webhook receiver never
  write to the canonical store.
- **No secrets in git:** config stores env-var names only. Never commit `.env`,
  `config/sources*.json`, `*.db`, Postgres dumps, or `data/`.

## Toolchain

- **Node >= 24** (`fnm use` from `.node-version`): backend TypeScript runs
  directly via built-in type stripping (no backend build step or `dist/`).
- **pnpm >= 11** (pinned by `packageManager` in `package.json`).
- **SQLite** via built-in `node:sqlite` (`DatabaseSync`, default; commands pass
  `--disable-warning=ExperimentalWarning`). **Postgres** (optional, selected by
  `db_url_env`) via `postgres.js`.
- **TypeScript** (`tsc --noEmit`) for type checking, **c8** for logic-tier
  coverage, **lefthook** for the local pre-push hook.

## Repository Layout

```text
config/                       example and demo source configs
docker/                       Dockerfiles, entrypoint, nginx config, compose files
docs/                         architecture, contract, runbook, API ref, devlog
manifests/                    shared metadata (e.g. forge labels)
schema/sqlite/                SQLite DDL migrations
schema/postgres/              Postgres DDL migrations
scripts/                      read-only helpers, CI, demo, and release scripts
scripts/fixtures/             provider fixture seeders and UI probe
shared/                       pure calendar, timestamp, and provider-link helpers
site/                         GitHub Pages landing page and frozen demo contract
src/
  auth.ts                     credential resolution and auth pools
  config.ts                   config loading and validation
  log.ts                      logger with in-memory ring buffer
  provider-links.ts           backend provider URL helpers
  sync-engine.ts              fetch -> raw -> normalize -> reconcile -> upsert
  sync-runner.ts              sequential multi-source runner and checkpoints
  cli/                        init-db, sync, emit-contract, validate-contract,
                              sync-daemon, range-api, app-server,
                              review-candidates, live-receiver,
                              live-telegram-bridge
  contract/                   builder, commit-files, validator, version constants
  db/                         Store interface, factory, SQLite & Postgres drivers
  lib/                        concurrency and timezone helpers
  live/                       webhook receiver, HMAC verify, event store, Telegram
  model/                      pure canonical helpers (refs, labels, edges, tracker)
  server/                     shared read-only HTTP handlers
  sources/                    GitHub/GitLab fetchers and pure normalizers
test/                         backend node --test suite and fixtures

packages/
  contract/                   JSON Schema + mirrored TypeScript DTOs
  ui/                         Vite + React web UI, logic tests, render-smoke
  desktop/                    thin macOS Tauri shell
  desktop-standalone/         macOS Tauri shell + bundled Node sidecar
  desktop-updater/            in-place release update linked by both macOS shells
  android/                    thin Android Tauri shell
```

## Validation Gates

Run the normal backend gate before pushing (also enforced by the pre-push hook):

```sh
pnpm run typecheck
pnpm test
pnpm run check:app-versions
```

Add the extra gates that match your change:

| Change area | Commands | Notes |
| --- | --- | --- |
| **UI or contract** | `pnpm --filter @symphony-board/ui run build`<br>`pnpm --filter @symphony-board/ui run test`<br>`pnpm --filter @symphony-board/ui run smoke`<br>`pnpm --filter @symphony-board/ui run build:dev`<br>`pnpm --filter @symphony-board/ui run smoke:dev` | `smoke` and `smoke:dev` (StrictMode) run headless Chrome; both run in CI. |
| **Store, driver, or schema** | `pnpm run test:pg-e2e`<br>`pnpm run test:pg-compose` | Requires Docker. `pnpm test` stays Docker-free. |
| **Contract output** | `pnpm run emit --out data/contract.json`<br>`pnpm run validate --in data/contract.json` | Also update docs checked by `test/contract-docs.test.ts`. |
| **Sources or sync engine** | `node --disable-warning=ExperimentalWarning src/cli/sync.ts --dry-run` | Fetches and normalizes without writing. Pass `--source <id>` to scope. |
| **Logic coverage** | `pnpm coverage` | Covers backend `.ts` and UI `.ts` only; `.tsx` is gated by render-smoke. |
| **Shell scripts** | `shellcheck scripts/*.sh scripts/ci/*.sh scripts/demo/*.sh` | Runs in CI on tracked shell scripts. |
| **Desktop apps** | `pnpm desktop:build`<br>`pnpm desktop-standalone:build` | macOS; standalone bundles the active Node 24 binary. |
| **Desktop updater** | `cargo test` in `packages/desktop-updater` | macOS only. `clients.yml` runs it, checks both desktop shells and builds the Android app when their packages change. |
| **Android app** | `pnpm android:build:apk` | Requires Android SDK/NDK; see [packages/android/README.md](packages/android/README.md). |

Desktop release packaging accepts only Apple Silicon (`aarch64-apple-darwin`).
With no `--target`, the packaging script checks the Rust host target and
rejects Intel macOS and other targets. Coordinate scheduled browser or
desktop acceptance with the test owner.

Useful CLI utility: `pnpm run review-candidates` (discovery over the local
canonical store).

### Fixture Rules

- **No hardcoded near-future TTL dates:** `test/no-time-bomb-fixtures.test.ts`
  rejects near-future ISO dates on TTL keys (`expires_at`, `fetched_at`, etc.).
  Use `relativeExpiry()` from `test/helpers/clock.ts`, or inject a fixed clock
  and annotate the literal with `// fixed-clock: <reason>`.
- **Tracker grammar corpus:** `test/fixtures/tracker-row-grammar/` is copied
  byte-for-byte from `agent-runtime-kit`. Never edit files inside it in place;
  refresh by recopying the whole directory.
- **No live provider calls in CI:** prefer fixtures or throwaway projects over
  production repos.

## Common Change Paths

### Adding a Source

1. Implement `Source` in `src/sources/types.ts` (`fetch` impure, `normalize`
   pure) using immutable provider global IDs for `external_id`.
2. Register it in `src/sources/registry.ts`.
3. Add pagination, watermark, and normalization tests.
4. Run the backend gate and, when credentials are available, `--dry-run`.

DB and contract rarely need changes because `kind`, edge `type`, labels, and
project paths are open strings.

### Changing the DB Schema

1. Add a new numbered migration under **both** `schema/sqlite/` and
   `schema/postgres/`. Never edit an applied migration.
2. Append it to `MIGRATIONS` in both `src/db/sqlite.ts` and `src/db/postgres.ts`
   with matching version numbers. (SQLite tracks `PRAGMA user_version`; Postgres
   tracks `meta.schema_version`.)
3. Prefer additive changes. For SQLite column rewrites, use
   create-new / copy / drop-old / rename.
4. Add tests to `test/store-conformance.test.ts` and run `pnpm test` plus
   `pnpm run test:pg-e2e`.

The active driver is selected by config in `src/db/factory.ts` (`db_url_env` for
Postgres, `db_path` for SQLite).

### Changing the Contract

Follow [docs/CONTRACT.md](docs/CONTRACT.md#changing-the-contract):

1. Update `packages/contract/contract.schema.json` and
   `packages/contract/types.ts` together.
2. Bump `CONTRACT_VERSION` in `src/contract/version.ts` (minor for additive
   optional/nullable fields; major for breaking changes).
3. Update `src/contract/validate.ts` and `test/validate.test.ts` if using a new
   JSON Schema keyword.
4. Update producer/consumer code, tests, and the docs checked by
   `test/contract-docs.test.ts`.
5. Run backend, UI, and contract validation gates.

### Changing the UI

1. Keep contract loading in `packages/ui/src/contract.ts`, pure view-model logic
   in `packages/ui/src/model.ts`, and persistent preferences in
   `packages/ui/src/viewconfig.ts`.
2. Keep Settings read-only toward providers; local writer actions (manual sync,
   config/token edits) go through the daemon's capability-gated control plane.
3. Run the UI gate and root `pnpm run typecheck`.

### Changing Desktop or Android Shells

- Keep `packages/desktop` and `packages/android` as thin shells with no local
  DB, daemon, or tokens.
- Keep `packages/desktop-standalone` state strictly in the user's Application
  Support directory, never inside the bundle or repo.
- Run the matching app build gate plus the UI gate when shared UI code changes.

## Git Hooks

`pnpm install` runs `scripts/install-hooks.sh` (via `prepare`) to install the
lefthook pre-push hook (`typecheck` + `test`) without modifying any globally
managed `core.hooksPath`. See [scripts/install-hooks.sh](scripts/install-hooks.sh)
for details.

`pnpm-workspace.yaml` restricts dependency postinstall scripts to `esbuild` and
`@tauri-apps/cli`.
