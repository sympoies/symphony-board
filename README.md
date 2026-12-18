# symphony-board

[![CI](https://github.com/sympoies/symphony-board/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sympoies/symphony-board/actions/workflows/ci.yml)
[![Coverage](https://raw.githubusercontent.com/sympoies/symphony-board/coverage-badge/badges/coverage.svg)](https://github.com/sympoies/symphony-board/actions/workflows/ci.yml)
[![Live demo](https://img.shields.io/badge/demo-live-82aaff)](https://sympoies.github.io/symphony-board/)

<a href="https://sympoies.github.io/symphony-board/demo/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/screenshots/activity-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="site/screenshots/activity-light.webp" />
    <img src="site/screenshots/activity-light.webp" alt="Symphony Board Activity with a cross-provider event feed, daily chart, and source and author rankings." width="1512" />
  </picture>
</a>

*The Activity view shows events and their source and author breakdowns. Screenshot data is fictional.*

Read-only cross-provider workflow board for GitHub and GitLab. `symphony-board`
syncs issues, pull/merge requests, reviews, commits, activity, and typed
relationships into a canonical store (SQLite by default, Postgres optional),
emits a versioned JSON contract (`4.11.0`), and serves a web UI over it.

The UI never writes back to providers. The consumer surface is the contract plus
UI, not the database schema.

- **Live demo:** <https://sympoies.github.io/symphony-board/> (frozen snapshot
  from public repositories in `site/demo-contract.json`)
- **Documentation index:** [docs/README.md](docs/README.md)
- **Runbook:** [docs/running.md](docs/running.md)
- **Architecture:** [docs/DESIGN.md](docs/DESIGN.md)
- **Contract:** [docs/CONTRACT.md](docs/CONTRACT.md)
- **Contributing:** [DEVELOPMENT.md](DEVELOPMENT.md)
- **Releasing:** [RELEASING.md](RELEASING.md)

## How It Works

```text
providers --fetch--> [1] raw store (opaque provider payloads)
                       |
                       | normalize (pure)
                       v
                     [2] canonical DB (SQLite or Postgres)
                       |
                       | buildContract (pure)
                       v
                     [3] versioned JSON contract -> UI / consumers
```

Because `normalize` and `buildContract` are pure and raw payloads are kept,
schema or contract changes can be replayed without re-fetching from providers.
`sync` runs full and incremental modes; only a full, complete sweep may
soft-delete unseen items or intra-source edges.

Key capabilities:

- **GitHub & GitLab sync:** issues, change requests, review threads, commits,
  comments, changed-file stats, and repository activity.
- **Relationship tracking:** `closes` edges carry a derived lifecycle
  (`declared`, `fulfilled`, `broken`); program trackers emit `parent` and
  `blocks` edges.
- **Web UI:** Activity and Commits pair feeds with detail panes and range summaries.
  Board highlights trackers, open work and follow-ups. Graph shows program
  dependencies. Metrics, Items and Reviews cover repository analytics, work
  items and review threads. Settings controls the optional Live webhook feed.
- **Deployment options:** Docker Compose (SQLite at `:8080`, Postgres at
  `:18080`), thin macOS and Android apps, and a standalone macOS app that
  bundles the backend.
- **Operational read API:** bounded graph neighborhoods, range queries, store
  stats, review-cleanup candidates, and actionable open-work queues (separate
  from the semver contract).

## Quick Start

Requires Node >= 24 (`fnm use`) and pnpm >= 11.

```sh
fnm use
pnpm install

cp config/sources.example.json config/sources.json
$EDITOR config/sources.json

export GITHUB_TOKEN="$(gh auth token)"
# export GITLAB_TOKEN="glpat_xxx"   # only if a GitLab source is configured

pnpm run init-db
node --disable-warning=ExperimentalWarning src/cli/sync.ts --dry-run
pnpm run sync
pnpm run emit --out data/contract.json
pnpm run validate --in data/contract.json

# Explore the UI against the tracked sample contract:
pnpm --filter @symphony-board/ui dev
```

Credentials are referenced by env-var name in config—never inline tokens or
private keys. Runtime output under `data/` is gitignored;
`packages/ui/public/contract.json` is a tracked sample for local UI development
only.

For Docker Compose, GitHub App auth pools, Live webhooks, and desktop/Android
setup, see [docs/running.md](docs/running.md).

## Workspace

| Path | Role |
| --- | --- |
| repo root | Backend CLI, sync engine, SQLite/Postgres drivers, sources, tests |
| [packages/contract](packages/contract) | Versioned contract JSON Schema and TypeScript DTOs |
| [packages/ui](packages/ui) | Vite + React web UI |
| [packages/desktop](packages/desktop) | Thin macOS Tauri shell |
| [packages/desktop-standalone](packages/desktop-standalone) | Self-contained macOS app (UI + bundled Node backend) |
| [packages/android](packages/android) | Thin Android Tauri shell |

The backend runs TypeScript directly under Node 24 type stripping with no build
step.

## Contract

Current emitted version: `4.11.0` (major v4). Producers validate strictly before
emitting; consumers branch on the major version and ignore unknown fields within
a major. See [docs/CONTRACT.md](docs/CONTRACT.md) for the schema, semantics, and
version history, and [packages/contract](packages/contract) for the DTO package.

## Development

```sh
pnpm run typecheck
pnpm test
pnpm run check:app-versions
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for layout, full validation gates (UI,
Postgres, coverage, desktop, Android), and common change paths.
