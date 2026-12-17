# AI Progress Insights (Discussion Snapshot)

> **Dated snapshot (2026-06-14) — unscheduled idea.** Captured prior to contract
> v4 and the Live UI. For current product architecture, contract rules, and
> operational surfaces, see [DESIGN.md](../DESIGN.md),
> [CONTRACT.md](../CONTRACT.md), and
> [runtime-control-reference.md](../runtime-control-reference.md).

## Adopted Direction

- **Read/insight lens, never a writer.** AI features consume canonical data to
  produce summaries, signals, and answers. They never write issues, labels, or
  PR/MRs back to providers.
- **Two complementary modes:**
  - **Mode A (precomputed):** Emit-time digests, weekly synthesis, risk/stale
    signals, and suggested grouping baked into the contract so the read-only UI
    renders them like any other field.
  - **Mode B (interactive Q&A):** Natural-language questions answered with a
    live model call (e.g. "what's blocked this week?").
- **Cheap-tier models.** Summarization over structured records does not need
  frontier models. Candidates evaluated in this discussion were `gpt-5.4-mini`
  and `Claude Haiku 4.5` (not Opus / GPT-5 / Gemini-Pro class).
- **Data residency over cost.** With prompt caching and batching for Mode A,
  spend is minimal for a personal or small-team board. The primary decision
  driver is whether internal work items may be sent to a cloud LLM.

## Implementation Boundaries

- **Emit-time enrichment outside pure layers.** Model calls are network I/O and
  must never live in `normalize` or `buildContract`. Mode A belongs in an
  emit-time enrichment stage orchestrated by the writer daemon, adding optional
  fields to the contract as a minor version bump.
- **Diff-aware caching.** Re-summarize only items changed since the previous
  emitted snapshot (keyed on per-item `updated_at` / `last_seen_at` or a content
  hash). Never key on `contract_version`, which changes only on schema bumps and
  would leave summaries stale.
- **Explicit `/api/range` rule.** `GET /api/range` runs on demand in the
  read-only `api` sidecar outside the daemon emit. An eventual build must either
  omit Mode A fields on range responses (labeling them unavailable in the UI) or
  serve range-scoped cached results without the read-only sidecar calling a
  model. Never silently reuse full-board summaries for a narrow window.
- **Mode B control plane (default OFF everywhere).** Follow the writer-owned,
  capability-split control plane pattern (env flag + `X-Symphony-Sync-Control`
  header, served by `board` / `app-server`, never `api` / `web`). Unlike
  sync/config control, default the AI capability **OFF** on every deployment —
  standalone included — until a provider and data-residency policy are
  explicitly configured.
- **Secrets by env-var name.** Reference API keys by env-var name only; never
  inline, commit, or ship them in any client or Tauri bundle. All model calls
  execute server-side.
- **Prompt caching.** Treat the contract/board snapshot as a stable cached
  prefix for both modes.

## Risks and Guardrails

- **Data residency.** Cloud APIs send internal work items (including private or
  self-hosted GitLab data) off-host. Verify no-training and retention terms
  before shipping; a local model (e.g. Ollama on the writer host) is the
  fallback if policy forbids cloud egress.
- **Layer purity.** Keep model calls out of `normalize` and `buildContract` so
  offline replay against stored raw payloads stays intact.
- **Trust and labeling.** Clearly label AI-derived output and keep it
  dismissible/toggleable; never present it as provider truth.
- **Gate all model-spending routes.** Unlike sync/config control, gate **every**
  route that triggers a model call or returns AI output — including `GET`
  routes, which still spend credentials and egress board data. Only pure
  capability probes remain ungated.

## Open Decisions

Tracked outside this document until a build is scheduled: model-per-mode,
data-residency policy, Mode B's UI entry point, Mode A's surfacing (dedicated
page vs. lens toggle vs. both), and v1 insight scope.
