# @symphony-board/android

Thin Android Tauri v2 shell for `@symphony-board/ui`. It connects to a running
`symphony-board` server over HTTP(S) and contains no database, provider tokens,
sync daemon, or backend sidecar.

## Prerequisites

- Android Studio, SDK Platform Tools, Build Tools, Command-line Tools, and NDK
  (version pinned in `ndk-version.json`)
- `JAVA_HOME`, `ANDROID_HOME`, and `NDK_HOME`
- Rust Android targets for your target ABIs:

```sh
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
```

## Commands

Run from the repository root:

```sh
pnpm android:info
pnpm android:init       # run once to generate src-tauri/gen/android (gitignored)
pnpm android:dev
pnpm android:run
pnpm android:build
pnpm android:build:apk  # runs tauri android build --apk --ci
```

Set `VITE_SYMPHONY_BOARD_SERVER_URL` at build time to preconfigure a server URL.
Otherwise, Android has no default URL and opens to
**Settings -> Connection & sync -> Server**.

Before dev/build, `packages/android/scripts/prepare-generated-android.mjs`
applies system-bar insets and writes the adaptive launcher icon (plus an API
24–25 fallback, removing Tauri's default PNGs). After an icon change, uninstall
and reinstall the app so Android refreshes its launcher cache.

## Release Signing

Release APKs update in place only when signed with the **same key**.
`packages/android/scripts/prepare-generated-android.mjs` injects a release
`signingConfig` when a keystore is configured (see
`packages/android/scripts/lib/android-signing.mjs`); otherwise release builds
stay unsigned and `debug` is unaffected.

- **Local:** copy `packages/android/keystore.properties.example` to
  `packages/android/keystore.properties` (gitignored) and point `storeFile` at
  your `.jks`.
- **CI:** set repo secrets `ANDROID_KEYSTORE_BASE64`,
  `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD`.

Create a keystore once and back it up securely:

```sh
keytool -genkeypair -v -keystore symphony-board-release.jks \
  -alias symphony-board -keyalg RSA -keysize 2048 -validity 10000
```

Switching from a debug-signed install to a release-signed one requires a
one-time uninstall.

## In-App Updates

The app [updates itself](../../docs/running.md#client-updates) from GitHub
Releases. `scripts/AppUpdate.kt` downloads and verifies the APK and
`scripts/AppUpdateTest.kt` covers its checks; `prepare-generated-android.mjs`
copies both into the generated project and adds the manifest entries. After
`pnpm android:build:apk`, run the tests from `src-tauri/gen/android`:

```sh
./gradlew :app:testUniversalReleaseUnitTest --tests '*.AppUpdateTest'
```

## CI: build + publish the APK on release

`.github/workflows/release-apk.yml` builds a **signed universal** release APK
and attaches it to the GitHub Release on `release: published` (or manually via
`workflow_dispatch`). It runs independently of `publish-image.yml`.

## Connecting to a Self-Hosted Server

Run the Docker Compose Postgres stack with loopback-only ports and expose only
the web port over Tailscale Serve:

```sh
docker compose --env-file .env -f docker/compose.pg.yaml up -d --build
tailscale serve --bg 18080
```

Enter the resulting tailnet URL in **Settings -> Connection & sync -> Server**
and verify from a tailnet device:

```sh
curl -fsS https://<host>.<tailnet>.ts.net/contract.json
curl -fsS https://<host>.<tailnet>.ts.net/api/stats
curl -fsS "https://<host>.<tailnet>.ts.net/api/range?from=2026-06-01&to=2026-06-07"
```

If Tailscale Serve is unavailable, set `SYMPHONY_PG_WEB_BIND` to the host's
Tailscale IP in `.env` (see [`.env.example`](../../.env.example)) and pass
`--env-file .env` to `docker compose`. Never bind to `0.0.0.0` or expose
Postgres.
