# Releasing

Publishing a GitHub Release builds and publishes three public artifact sets:

| Artifact | Workflow | Details |
| --- | --- | --- |
| `ghcr.io/sympoies/symphony-board` | `publish-image.yml` | Backend daemon (`linux/amd64`, `linux/arm64`) |
| `ghcr.io/sympoies/symphony-board-web` | `publish-image.yml` | Read-only nginx UI (`linux/amd64`, `linux/arm64`) |
| `Symphony-Board-vX.Y.Z-macos-arm64-unsigned.zip`<br>`Symphony-Board-Standalone-vX.Y.Z-macos-arm64-unsigned.zip`<br>`SHA256SUMS-vX.Y.Z-macos-arm64.txt` | `publish-image.yml` | Unsigned Apple Silicon macOS bundles (see [docs/running.md](docs/running.md#installing-unsigned-macos-release-zips)) |
| Signed universal Android APK | `release-apk.yml` | Built and attached independently (see [packages/android/README.md](packages/android/README.md#ci-build--publish-the-apk-on-release)) |

Images are public and contain no secrets, config, databases, or emitted
contracts.

The macOS and Android asset names are also what installed clients look for when
they [update themselves](docs/running.md#client-updates); the version, size and
SHA-256 come from GitHub's release API, so there is no separate update manifest.
Renaming an asset strands every installed client on its current version: change
`packages/ui/src/app-update.ts` first and ship that under the old names.

## Versioning

Releases use SemVer tags (`vX.Y.Z`) matching the root `package.json` version.
The emitted contract version (`contract_version`) is independent.

Bump the root `package.json` in lockstep with the three Tauri apps (`desktop`,
`desktop-standalone`, `android`). For each app, update:

- `packages/<app>/package.json`
- `packages/<app>/src-tauri/Cargo.toml`
- `packages/<app>/src-tauri/Cargo.lock` (the `symphony-board-<app>` entry)
- `packages/<app>/src-tauri/tauri.conf.json`

Verify with `pnpm run check:app-versions` (also enforced in CI). `packages/ui`
(pinned at `0.1.0`) and `packages/contract` (own version) are intentionally
excluded.

Image tags published for a release: `X.Y.Z` (always) and `latest` (only on
non-prerelease GitHub Releases).

## Cutting a Release

`scripts/release.sh --execute` requires a clean working tree on `main`, matching
`origin/main`.

```sh
scripts/release.sh --dry-run
scripts/release.sh --execute
```

| Flag | Behavior |
| --- | --- |
| `--dry-run` | Prints the release plan without mutating anything. |
| `--execute` | Creates the GitHub Release, confirms `publish-image.yml` started, prints its URL, and exits. Use `--wait` to block and verify locally instead. |
| `--resume --version vX.Y.Z` | Re-attaches to an in-flight `publish-image` run for a Release created by this script (e.g., if `--wait` was interrupted) and runs verification. Reads the prerelease flag from the Release. |
| `--verify-only --version vX.Y.Z` | Re-checks published GHCR manifests and macOS Release assets without creating a release. |
| `--version X.Y.Z` | Explicit version override (default: root `package.json`). |

## What the Workflow Verifies

`.github/workflows/publish-image.yml` runs on `release: published`:

1. **Version gate:** runs `scripts/check-release-version.sh` to verify the tag
   matches root `package.json` and all three Tauri apps.
2. **Publish job:** builds `linux/amd64` images, smoke-tests backend (validator
   + dry-run emit) and UI (nginx + mounted contract), pushes multi-arch
   (`linux/amd64`, `linux/arm64`) images to GHCR, and verifies anonymous public
   manifest pulls.
3. **Desktop job (parallel):** runs `scripts/package-desktop-release.sh` on the
   native Apple Silicon runner (`macos-26`) and uploads both `.zip` bundles and
   `SHA256SUMS` to the Release.
4. **Release-complete job:** checks that all three macOS desktop assets are
   attached to the Release. *(Note: the signed Android APK is published by
   `release-apk.yml` separately and is not checked by `release-complete` or
   `release.sh --verify-only`.)*

### Testing a Workflow Change or Re-publishing

`publish-image.yml` also supports `workflow_dispatch` against an **existing**
tag (it checks out `refs/tags/<tag>`):

```sh
gh workflow run publish-image.yml --ref <branch> -f tag=v1.27.5
```

- By default (`push=false`), it builds and smoke-tests without pushing to GHCR,
  uploading desktop assets, or dispatching downstream.
- With `-f push=true`, it pushes the tag's images and uploads the desktop
  assets (useful to recover a failed build), but **never** moves `:latest` or
  triggers downstream dispatches—both are strictly gated to real
  `release: published` events.

## Optional Downstream Dispatch

Non-prerelease GitHub Releases can trigger `repository_dispatch` via repository
Actions variables and secrets:

- **Deployment repo** (fires after GHCR manifests are verified; waits for the
  correlated downstream run to succeed):
  - `DEPLOY_DISPATCH_REPOSITORY` (variable, `owner/repo`)
  - `DEPLOY_DISPATCH_WORKFLOW` (variable, workflow filename)
  - `DEPLOY_DISPATCH_TOKEN` (secret, dispatch + Actions read scope)
  - `DEPLOY_DISPATCH_EVENT_TYPE` (optional variable, default `symphony-board-release`)
- **Homebrew tap** (fires after both `publish` and `desktop` jobs finish):
  - `HOMEBREW_TAP_DISPATCH_REPOSITORY` (variable, `owner/repo`)
  - `HOMEBREW_TAP_DISPATCH_TOKEN` (secret, dispatch scope)
  - `HOMEBREW_TAP_DISPATCH_EVENT_TYPE` (optional variable, default `symphony-board-release`)

## Pulling and Running Published Images

```sh
SYMPHONY_IMAGE_TAG=1.27.5 docker compose --env-file .env -f docker/compose.yaml pull
SYMPHONY_IMAGE_TAG=1.27.5 docker compose --env-file .env -f docker/compose.yaml up -d --no-build
```

To rebuild locally from source instead:

```sh
docker compose --env-file .env -f docker/compose.yaml up -d --build
```
