# Documentation

Entrypoint for `symphony-board` documentation. Start with the root [README](../README.md) for the product overview and quick start.

## Core Guides

| Need | Document |
| --- | --- |
| Configure sources, run syncs, deploy Docker, or enable Live | [Running Symphony Board](running.md) |
| Inspect HTTP routes, control-plane flags, and sync cadence | [Runtime and control API reference](runtime-control-reference.md) |
| Understand architecture, identity, and writer boundaries | [Design](DESIGN.md) |
| Look up what each UI page (Live, Board, Graph, Activity, Items, Commits, Reviews, Metrics, Settings) shows and how it behaves | [UI pages reference](ui-pages-reference.md) |
| Read the emitted contract, version history and compatibility rules | [Contract](CONTRACT.md); field-level detail for [activities](contract-activities-reference.md) and [repo metrics](contract-repo-metrics-reference.md) |
| Set up a dev environment, run checks, or change a subsystem | [DEVELOPMENT.md](../DEVELOPMENT.md) |
| Cut releases and verify published artifacts | [RELEASING.md](../RELEASING.md) |
| Browse repository helper and CI scripts | [scripts/README.md](../scripts/README.md) |
| Look up agent-specific repository rules | [AGENTS.md](../AGENTS.md) |
| Search historical engineering notes | [Development log](devlog/README.md) |

## Package Guides

| Package | Document |
| --- | --- |
| `@symphony-board/contract` (JSON Schema & DTOs) | [packages/contract/README.md](../packages/contract/README.md) |
| `@symphony-board/ui` (Vite + React web UI) | [packages/ui/README.md](../packages/ui/README.md) |
| `@symphony-board/desktop` (thin macOS client) | [packages/desktop/README.md](../packages/desktop/README.md) |
| `@symphony-board/desktop-standalone` (self-contained macOS app) | [packages/desktop-standalone/README.md](../packages/desktop-standalone/README.md) |
| `@symphony-board/android` (thin Android client) | [packages/android/README.md](../packages/android/README.md) |

Unscheduled design notes live in [discussions/](discussions/).
