# Running Symphony Board

Operational guide for configuring sources, running one-shot or Docker syncs,
enabling Live webhooks, and installing the client apps. For HTTP route tables,
control-plane flags, and exact cadence semantics, see the
[runtime and control API reference](runtime-control-reference.md).

## Configure Sources

```sh
cp config/sources.example.json config/sources.json
$EDITOR config/sources.json

export GITHUB_TOKEN="$(gh auth token)"
# export GITLAB_TOKEN="glpat_xxx"   # only if a GitLab source is configured
```

Config references credentials by **env-var name**—never inline tokens or private
keys. See the inline `$comment` notes in
[config/sources.example.json](../config/sources.example.json) for all fields
(including `timezone`, `color`, `identities`, `exclude_actors`, and
`commit_branches`).

### GitHub Auth Pools

GitHub sources support PATs, GitHub App bot pools, and per-source/per-repo
routing via `auth_pools` and `auth_policy`:

| `auth_policy.mode` | Pool kind | Behavior |
| --- | --- | --- |
| `pat` | `kind: "pat"` | Uses `token_env`, failing over to `fallback_token_envs` only on primary rate-limit exhaustion. Use PATs from **different** GitHub accounts (same-account PATs share quota). |
| `bot` | `kind: "github_app"` | Each `apps[]` entry sets `app_id_env`, `installation_id_env`, and one of `private_key_env`, `private_key_base64_env`, or `private_key_path_env`. With `strategy: "budget_aware"`, routes to the bot with the highest observed remaining quota (rotating while unobserved). |
| `bot_then_pat` | both | Uses `budget_aware` bot routing first; falls back to the PAT pool only when bot tokens are unavailable or primary-rate-limited. |
| `inherit` | (repo scope) | Uses the enclosing source's `auth_policy`. |

Legacy `token_env`, `github_app`, `token_pools`, and `strategy: "round_robin"`
(aliased to `budget_aware`) remain supported.

- **Inspect quota:** open Diagnostics (`#/debug`, toggled with `Cmd+/` or
  `Ctrl+/`) -> `Rate limit` (`GET /api/token-rate-limits`). It probes one
  lightweight GraphQL query per credential and displays metadata only (never
  token or key values).
- **Trace selection:** set `SYNC_AUTH_TRACE=1` temporarily to log which
  credential label and strategy each request uses. Leave off in normal runs.

### Common Source Options

- `"enabled": false` — keeps a source in config while skipping it in every sync
  (including explicit `--source` runs). Useful for temporarily unreachable hosts
  (e.g., behind a VPN).
- `"commit_files_per_sweep": 50` — bounds how many commits' changed-file lists
  are fetched after each sweep (one provider request each, newest-first up to 1
  year back). Set to `0` to disable; with nothing collected, the Commits page
  shows commit scopes instead of Hot files.
- `SYNC_RESOLVE_CONCURRENCY=4` — per-source concurrency for resolving
  individual items (page fetches stay sequential). Set to `1` for fully
  sequential fetches. Raising it speeds up large repos but risks secondary rate
  limits.

## One-Shot CLI Sync

```sh
pnpm run init-db
node --disable-warning=ExperimentalWarning src/cli/sync.ts --dry-run
pnpm run sync
pnpm run emit --out data/contract.json
pnpm run validate --in data/contract.json
```

Sources with `"enabled": false` or unresolved credential env vars are skipped
with a warning. `--dry-run` fetches and normalizes without writing.

Useful flags:

```sh
node --disable-warning=ExperimentalWarning src/cli/sync.ts --incremental
node --disable-warning=ExperimentalWarning src/cli/sync.ts --source github:github.com
node --disable-warning=ExperimentalWarning src/cli/sync.ts --config path/to/sources.json --dry-run
```

## Run the UI Locally

The UI loads `./contract.json` relative to the app. The tracked
`packages/ui/public/contract.json` is a sample for development and smoke tests.

```sh
# Explore against the tracked sample:
pnpm --filter @symphony-board/ui dev
```

To preview a real sync in Vite, emit into gitignored `data/`, copy temporarily,
and restore the tracked sample before committing:

```sh
pnpm run emit --out data/contract.json
pnpm run validate --in data/contract.json
cp data/contract.json packages/ui/public/contract.json
pnpm --filter @symphony-board/ui dev
git restore packages/ui/public/contract.json
```

Vite serves only a static file. To test `/api/range` (including the default
`this week` range), use the Docker stack below.

## Docker Compose

Both stacks run the same four services:

- **`board`** — sole canonical-store writer; loops `sync` + `emit` and serves
  writer-owned control routes (plus `GET /api/logs` when
  `LOG_CONTROL_ENABLED=1`, enabled in both compose files).
- **`api`** — read-only sidecar serving `/api/range`, `/api/activity-daily`,
  `/api/stats`, `/api/ingest-freshness`, `/api/capabilities`, `/api/graph-neighborhood`,
  `/api/review-candidates`, and `/api/actionable`.
- **`live`** — least-privilege webhook receiver with its own `live.db` and
  adjacent delivery queue (`<LIVE_DB_PATH>.queue.db`). Persist their directory
  so pending deliveries survive restarts. The default volume covers both.
- **`web`** — read-only nginx serving the built UI, `/contract.json`, and
  proxying `/api/*` to the owning service.

> **Important:** `docker compose -f docker/compose*.yaml` looks for `.env` in
> `docker/`, not the repo root. Always pass `--env-file .env` when running from
> the repo root so `${VAR}` overrides (`SYMPHONY_*`, `LIVE_*`,
> `WEBHOOK_GITHUB_SECRET`, etc.) are applied. In `compose.yaml`, only `board`
> mounts repo-root `.env` via `env_file:` (in `compose.pg.yaml`, both `board`
> and `api` do).

### SQLite Stack (Default, Port 8080)

`board` runs as non-root `node` (UID 1000), so ensure `data/` is writable by UID
1000 before starting:

```sh
cp .env.example .env
$EDITOR .env   # set GITHUB_TOKEN (and GITLAB_TOKEN if needed)

cp config/sources.example.json config/sources.json
$EDITOR config/sources.json

mkdir -p data && sudo chown 1000:1000 data   # Linux; on macOS Docker Desktop handles UID mapping

docker compose --env-file .env -f docker/compose.yaml up -d --build
docker compose --env-file .env -f docker/compose.yaml ps
open http://localhost:8080
```

### Postgres Stack (Opt-In, Port 18080)

Uses an isolated Compose project (`symphony-board-pg`), loopback-only ports
(`18080` web, `15432` Postgres), and named volumes for Postgres data and the
emitted contract:

```sh
cp config/sources.pg.example.json config/sources.pg.json
$EDITOR config/sources.pg.json

docker compose --env-file .env -f docker/compose.pg.yaml up -d --build
docker compose --env-file .env -f docker/compose.pg.yaml ps
open http://localhost:18080
curl -fsS http://localhost:18080/api/stats
```

`sources.pg.example.json` sets `"db_url_env": "SYMPHONY_DB_URL"`. If you
override `SYMPHONY_PG_USER`, `SYMPHONY_PG_PASSWORD`, or `SYMPHONY_PG_DATABASE`,
update `SYMPHONY_DB_URL` to match. Run
`docker compose --env-file .env -f docker/compose.pg.yaml down -v` to remove the
Postgres data and contract volumes.

### Default Cadence

| Stack | Incremental interval | Full sweep |
| --- | --- | --- |
| SQLite (`compose.yaml`) | `INTERVAL=120` s | every `FULL_EVERY=30` runs (~1 h) |
| Postgres (`compose.pg.yaml`) | `INTERVAL=${SYNC_INTERVAL:-300}` s | every `FULL_EVERY=30` runs (~2.5 h) |
| Standalone macOS app | `sync.interval_seconds=600` s | every `sync.full_interval_seconds=86400` s (1 day, wall-clock) |

Set `FULL_EVERY=1` in Docker to request a full sweep every loop. A pending
reserve pause takes precedence over this cadence and the startup rules below.

The Docker daemon also runs a full sweep on every start. Set
`SKIP_INITIAL_FULL=1` to start with an incremental run when the store already
holds a finished full sweep; an empty store still gets a full first sweep.
`FULL_EVERY` counts from each start, so a daemon that restarts more often than
that never reaches its own full sweep. To run full sweeps only from an external
scheduler, also set `FULL_EVERY` very high and request them with
`POST /api/sync-runs` (`{"mode": "full"}`).

For thin local automation that needs the full open-work queue, query
`GET /api/actionable` (the contract's `items[]` payload is windowed).

### Leave GitHub budget for incremental syncs

Set the top-level `github_full_sweep_reserve` in the sources JSON to a positive
integer, for example `"github_full_sweep_reserve": 4500`. The setting is off
when omitted. It applies separately to each GitHub App installation.

Estimate the busiest hour of incremental GraphQL use **per installation**.
Include every board sharing it and allow headroom for other clients and the
largest project already in flight. For example, for 4,000 points of expected
incremental traffic and 500 points of headroom, try 4,500. Check remaining
points at reset and adjust. Leave room in the installation's budget for the
sweep itself. A higher reserve can spread a sweep over more windows.

At or above the threshold a project can start. Below it the sweep finishes
admitted work, skips ahead to other eligible installations and waits when
none can proceed. Reaching the reserve alone never triggers PAT fallback.
The header and Settings show **Full sweep paused until** with the UTC reset
time. Incrementals can still run and spend the reserve.

Both schedulers resume saved work on the first available tick at or after
reset, including after a restart. For a one-shot CLI run, repeat the full
command with the same configuration and source selection after reset.
To go back, let the pending sweep finish, then remove the setting. If you
already changed it, restore the original configuration to finish the sweep.

## Manual Sync and Config Control

- **Manual sync (`SYNC_CONTROL_ENABLED`):** enabled by default in Docker
  Compose. Clicking **Sync** in the header triggers an incremental sync of all
  sources (a browser reload only re-reads the last emitted `contract.json`).
  Settings -> Connection & sync exposes full sweep, dry-run, and source-scoped
  runs. Remove `SYNC_CONTROL_ENABLED` to make the daemon timer-only.
- **In-app config editor (`CONFIG_CONTROL_ENABLED`):** off by default in Docker
  (there is no user auth layer), on by default in the standalone macOS app. To
  opt in on a trusted private host, add a Compose override and make `config/`
  writable by UID 1000:

```yaml
services:
  board:
    environment:
      CONFIG_CONTROL_ENABLED: "1"
      SYMPHONY_SECRETS_FILE: config/secrets.env
    volumes:
      - ${SYMPHONY_CONFIG_DIR:-../config}:/app/config
```

Token writes are write-only (never read back). Keep this surface behind a
private network such as Tailscale. See the
[runtime reference](runtime-control-reference.md#safety-and-capabilities) for
exact gating and reload behavior.

## Live Event Stream

An optional realtime webhook feed streams GitHub events into the **Live** UI tab
(separate from the contract pipeline, which remains the source of truth).

1. Set `WEBHOOK_GITHUB_SECRET` (and `WEBHOOK_GITHUB_SECRET_PREVIOUS` during
   rotation) in `.env` and start `live` with `--env-file .env`:

   ```sh
   docker compose --env-file .env -f docker/compose.yaml up -d live
   ```

2. Expose **only** the webhook listener (`/webhooks/*`, loopback port `18090` on
   SQLite / `18091` on Postgres) publicly over HTTPS. Keep SSE/snapshot reads
   (`/api/live*`) behind your private network or authenticated UI edge.
3. Optional variables in [`.env.example`](../.env.example): `LIVE_EVENT_TTL_DAYS`
   (default `30`), `LIVE_MAX_ROWS` (default `50000`), `LIVE_PROJECT_ALLOWLIST`,
   and non-secret UI hint fields (`LIVE_WEBHOOK_PUBLIC_URL`,
   `LIVE_WEBHOOK_PROVIDER`, `LIVE_WEBHOOK_EVENTS`).

Thin clients reuse the single `Settings -> Connection & sync -> Server` URL for
both board and Live reads; there is no separate Live URL setting.

### Telegram Bridge

Running with `SYNC_MODE=live-telegram` starts a cursor-preserving
Live-to-Telegram bridge. Connection setup and Telegram calls default to a 30 s
timeout (`LIVE_TELEGRAM_CONNECTION_TIMEOUT_MS`, max 5 min; released once SSE
headers arrive). A rapid-failure loop exits after 10 min
(`LIVE_TELEGRAM_RESTART_AFTER_MS`) so the container restart policy can recreate
it.

## Desktop and Android Apps

All three Tauri shells reuse `@symphony-board/ui`:

| App | Package guide | Summary |
| --- | --- | --- |
| Thin macOS client | [packages/desktop/README.md](../packages/desktop/README.md) | Connects to a running server (defaults to `http://localhost:8080/`). No local DB or tokens. |
| Standalone macOS app | [packages/desktop-standalone/README.md](../packages/desktop-standalone/README.md) | Bundles Node 24, sync daemon, SQLite, and UI. Stores state in `~/Library/Application Support/com.sympoies.symphony-board.standalone/`. |
| Thin Android client | [packages/android/README.md](../packages/android/README.md) | Connects to a running server over your tailnet/HTTPS (no default URL). |

### Installing Unsigned macOS Release Zips

GitHub Releases ship unsigned, un-notarized Apple Silicon `.zip` bundles
(`Symphony-Board-vX.Y.Z-macos-arm64-unsigned.zip` and
`Symphony-Board-Standalone-vX.Y.Z-macos-arm64-unsigned.zip`). Use the helper to
extract, strip `com.apple.quarantine`, copy into `/Applications`, and open:

```sh
scripts/install-release-app.sh ~/Downloads/Symphony-Board-vX.Y.Z-macos-arm64-unsigned.zip
# Or omit the path to pick the newest matching zip in ~/Downloads:
scripts/install-release-app.sh
```

Or clear quarantine manually with `xattr -dr com.apple.quarantine "<app>"`.

### Client Updates

The two macOS apps and the Android app check this repository's latest stable
GitHub Release on launch, then hourly while open. When it is newer and carries
the client's asset, a notice offers it; **Later** hides that version until the
next launch. Pre-releases are never offered. The web UI updates with its server.

| Client | After you accept |
| --- | --- |
| macOS apps | Downloads the zip, checks its size and SHA-256, swaps the app in place and restarts. |
| Android | Downloads the APK, checks its size, SHA-256, package, version and signing key, then opens Android's installer. Confirm there and choose **Open**. The first update also asks you to allow installs from Symphony Board. |

Any mismatch is refused with a message, and the installed version keeps running.
The checksum proves the file is the one GitHub published; the macOS builds are
unsigned, so nothing beyond the release itself vouches for them.

The first version with this feature must be installed by hand. The macOS app must
be in a folder your user can write to. After an in-app update, Homebrew still
records the version it installed.

## Inspection Helpers

```sh
scripts/db-summary.sh
scripts/contract-summary.sh
```

See [scripts/README.md](../scripts/README.md) for the full helper catalog.
