# @symphony-board/desktop

Thin macOS Tauri shell for `@symphony-board/ui`. It connects to a running
`symphony-board` server over HTTP(S) and contains no SQLite store, provider
tokens, sync daemon, or API sidecar.

## Develop & Build

Run from the repository root:

```sh
fnm use
pnpm install
pnpm desktop:dev     # launch in dev mode
pnpm desktop:build   # build release .app
```

Default server URL is `http://localhost:8080/` (matching the Docker SQLite
stack). Change it under **Settings -> Connection & sync -> Server** (expand
`Connection & sync` when collapsed).

Release bundle output:

```text
packages/desktop/src-tauri/target/release/bundle/macos/Symphony Board.app
```

The app [updates itself](../../docs/running.md#client-updates) from GitHub Releases
through `packages/desktop-updater`, which the standalone app shares.

Local builds require no paid Apple Developer Program membership and are not
notarized. To install a downloaded unsigned release zip, see
[docs/running.md](../../docs/running.md#installing-unsigned-macos-release-zips).
