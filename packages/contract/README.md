# @symphony-board/contract

Layer 3 of `symphony-board`: the versioned JSON contract shared by the UI and external consumers without importing backend store or provider modules.

Current emitted version: `4.11.0`. The private `package.json` version is workspace metadata; runtime compatibility is governed by the envelope's `contract_version`.

## Contents & Exports

`package.json` exports `./types.ts` directly for `.` (`index.ts` is a thin type-only re-export of `./types.ts`) and `./contract.schema.json` for `./schema.json` and `./contract.schema.json`.

- `contract.schema.json`: normative JSON Schema (draft 2020-12).
- `types.ts`: TypeScript DTO mirror and closed vocabularies.
- `index.ts`: type-only re-export (`export type * from "./types.ts"`).

Exported closed vocabularies (in addition to `Ref`, the `<source_id>|<external_id>` alias):

- **Items & edges:** `ItemState`, `ReviewState`, `CiState`, `MergeState`, `EdgeLifecycle`
- **Aggregates & windows:** `AggregateScope`, `AggregateWindowKind`, `AggregateBasis`, `AggregateEdgeFilter`, `ItemWindowReason`
- **Repo metrics:** `RepoMetricWindowKind`, `RepoMetricBasis`, `RepoMetricBucket`

Item `kind`, edge `type`, source `kind`, activity `kind`/`action`, and count-map keys remain open strings.

## Importing

```ts
import type { ActivityDTO, ContractEnvelope, ItemDTO, EdgeDTO } from "@symphony-board/contract";
import schema from "@symphony-board/contract/schema.json" with { type: "json" };
```

Producer runtime constants (`CONTRACT_VERSION`, `GENERATOR`) live in `src/contract/version.ts`, not in this package.

## Runtime Boundary

The backend imports this package strictly with `import type`, which erases under Node 24 type stripping. The backend container runs without installing workspace packages or resolving this package as runtime code. Bundled consumers (such as `packages/ui`) resolve it normally at build time.

## Versioning

See [../../docs/CONTRACT.md](../../docs/CONTRACT.md) for the full schema specification, field semantics, compatibility rules, and full version history. Keep this README as a consumer entrypoint, not a duplicate changelog.

Major-version overview:

- **v1:** Full live `items[]` and `edges[]`, plus optional display colors (`repos[]`), `activities[]`, and `aggregates[]`.
- **v2:** Windowed `items[]` and `edges[]`; added `item_window`, `repo_stats[]`, `range_query`, `repo_metrics[]`, and canonical actor identity.
- **v3:** Removed `repo_metrics[].data_quality.truncated`; added `timezone`, `repo_url`, `profile_url`, `items[].review_threads`, and sub-day metric buckets.
- **v4 (current, `4.11.0`):** Windowed static `activities[]` to 30 days and dropped activity `id`/`summary`; added `activity_daily`, `review_threads[]`, `actor_directory`, `commit_file_stats`, `items[].body`/`comments`, program tracker pins, config-gated projection, `sync_run` checkpoints, and the optional `range_query.view` for Commits.

## Changing the Contract

Follow the checklist in [../../docs/CONTRACT.md#changing-the-contract](../../docs/CONTRACT.md#changing-the-contract). Update this README when `CONTRACT_VERSION` changes (checked by `test/contract-docs.test.ts`) or when the package exports or import boundary change.
