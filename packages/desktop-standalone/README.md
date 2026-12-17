# @symphony-board/desktop-standalone

Self-contained macOS Tauri app bundling `@symphony-board/ui` **plus** the Node
24 runtime, sync daemon, SQLite store, and HTTP server (`src/cli/app-server.ts`)
in one `.app`—no Docker or external server required.

| | `packages/desktop` (thin) | `packages/desktop-standalone` |
| --- | --- | --- |
| UI | bundled | bundled |
| Sync daemon, SQLite, tokens | on a server / Docker host | inside app data dir |
| Needs Docker or a server | yes | no |

## How It Works

1. Prepares `~/Library/Application Support/com.sympoies.symphony-board.standalone/`
   (`config/sources.json`, `secrets.env`, `data/`, `logs/`). New installs seed a
   GitHub source for `sympoies/symphony-board` with no token.
2. Starts the bundled Node sidecar running `src/cli/app-server.ts` on
   `127.0.0.1:8787` (loopback only). If port 8787 is already serving, it adopts
   the existing daemon instead of starting a second SQLite writer.
3. Stops the daemon when the app quits.

Default cadence is tuned for personal PATs: incremental sync every 600 s and a
wall-clock full sweep every 86400 s (1 day), stored as `sync.interval_seconds`
and `sync.full_interval_seconds` in `sources.json` (falling back to `INTERVAL` /
`FULL_EVERY` if omitted).

## First-Run Setup

1. Open the app. Until a PAT is saved, navigation stays locked on
   **Settings -> Sources**.
2. Paste your GitHub PAT. The app validates it against the provider API before
   writing it to `secrets.env` (write-only; values are never displayed back).
3. Save and run the first sync. Daemon logs live in `logs/app-server.log`.

Sources, repos, tokens, and cadence remain editable in **Settings -> Sources**
and apply on the next sync run without restarting.

## Develop & Build

Run from the repository root with the `.node-version` toolchain active:

```sh
fnm use
pnpm install
pnpm desktop-standalone:dev
pnpm desktop-standalone:build
```

The build runs `packages/desktop-standalone/scripts/prepare-node-sidecar.sh` to
copy the active Node 24 binary into `src-tauri/binaries/`.

Release bundle output:

```text
packages/desktop-standalone/src-tauri/target/release/bundle/macos/Symphony Board Standalone.app
```

Local builds are unsigned and not notarized. To install a downloaded unsigned
release zip, see
[docs/running.md](../../docs/running.md#installing-unsigned-macos-release-zips).
