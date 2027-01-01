// Shared source-by-source sync + contract publication. Each committed leg can
// publish independently of its siblings, except in an incremental loop
// iteration, which publishes once at the end (finalEmitOnly). Dry-runs never
// emit; an all-failed run does not refresh stale data. Current-run coverage
// accompanies every checkpoint so historical source health cannot masquerade as
// a completed all-source sync.

import type { SyncRunDTO } from "@symphony-board/contract";
import type { AppConfig, SourceConfig } from "./config.ts";
import { commitFilesPerSweep, projectPaths, sourceEnabled, sourceTokenEnvNames } from "./config.ts";
import { createAuthTokenResolver, type AuthTokenResolver } from "./auth.ts";
import { saveFinishedLeg, sourceLeg, startSweep, SweepInterrupted, syncProjects, yieldWriter, type SweepPolicy } from "./full-sweep.ts";
import type { AuthToken } from "./sources/http.ts";
import type { Store } from "./db/store.ts";
import { openConfiguredStore } from "./db/factory.ts";
import { buildSource as defaultBuildSource, type ProjectTokenMap } from "./sources/registry.ts";
import { syncSource, type SyncOptions } from "./sync-engine.ts";
import type { Source, SourceRunTelemetry } from "./sources/types.ts";
import { emitContractToFile } from "./contract/emit.ts";
import { log } from "./log.ts";

export type SyncMode = "incremental" | "full";

export interface SyncRunOptions {
  mode: SyncMode;
  dryRun: boolean;
  // Restrict the run to one configured source by its `source_id`; null = every
  // configured source. An out-of-scope source is excluded entirely (not reported
  // as skipped); only an in-scope source whose token env is unset is "skipped".
  sourceId: string | null;
  // Skip the intermediate emits and publish once, after the last leg. Every emit
  // rebuilds the whole contract, which costs more than an incremental leg's
  // early visibility is worth. Set by the loop's incremental iterations only.
  finalEmitOnly?: boolean;
  resumeId?: string;
}

export interface SourceRunResult {
  source_id: string;
  status: "ok" | "partial" | "error" | "skipped";
  items: number;
  edges: number;
  activities: number;
  graphql_requests?: number | null;
  graphql_cost?: number | null;
  graphql_cost_unknown?: number | null;
  soft_deleted: number;
  soft_deleted_edges: number;
  error: string | null;
}

export interface SyncRunTotals {
  items: number;
  edges: number;
  activities: number;
  soft_deleted: number;
  soft_deleted_edges: number;
}

export interface SyncRunResult {
  // "skipped": another live writer held the store's writer lease, so the
  // whole run was skipped before touching any source; benign, not a failure
  // (the loop daemon's next tick simply tries again).
  status: "ok" | "partial" | "error" | "skipped" | "paused";
  resumeAt?: string;
  sweepId?: string;
  sources: SourceRunResult[];
  totals: SyncRunTotals;
  emitted: boolean;
  error: string | null;
}

export interface PreparedSource {
  config: SourceConfig;
  source: Source;
  telemetry?: SourceRunTelemetry | null;
  projectTokens?: ProjectTokenMap;
}

// Mid-run progress for a live run status (the daemon's RunStatus): the
// per-source results so far (skipped + finished, in run order) and the source
// currently being fetched. Reported before each source starts and after it
// finishes; `sources` is a snapshot, safe to hold across later reports.
export interface SyncRunProgress {
  sources: SourceRunResult[];
  active_source_id: string | null;
  emitted?: boolean;
}

export type SyncProgressReporter = (progress: SyncRunProgress) => void;

// Worst-of reduction over the per-source statuses (a skipped source does not
// count as a failure): error > partial > ok.
function overallStatus(sources: SourceRunResult[]): "ok" | "partial" | "error" {
  if (sources.some((s) => s.status === "error")) return "error";
  if (sources.some((s) => s.status === "partial")) return "partial";
  return "ok";
}

function emptyTotals(): SyncRunTotals {
  return { items: 0, edges: 0, activities: 0, soft_deleted: 0, soft_deleted_edges: 0 };
}

// Core run over built sources and an open store. Emit after intermediate legs
// (unless finalEmitOnly) and once at the end (the last leg uses that final
// emit). A source failure does not block a sibling's committed data. Emit
// failures are retried at the next checkpoint; a failure at the final checkpoint
// fails the run.
export async function executeSyncRun(
  store: Store,
  prepared: PreparedSource[],
  skipped: string[],
  opts: SyncRunOptions,
  emit?: (coverage: SyncRunDTO) => Promise<void> | void,
  onProgress?: SyncProgressReporter,
  // Pre-resolved per-source error results (e.g. a source whose GitHub App token
  // mint hard-failed before any fetch). They count toward overallStatus, so a
  // hard auth failure stays visible even when a sibling publishes data.
  errored: SourceRunResult[] = [],
  policy?: SweepPolicy,
): Promise<SyncRunResult> {
  const full = opts.mode === "full";
  // The writer lease guards each project or an ordinary non-dry run: when another live writer
  // holds it, skip everything before touching any source — non-blocking, like a
  // scheduled tick skipping while a manual run is active. A dry-run
  // writes nothing and runs leaseless, so inspecting a live deployment whose
  // daemon is mid-run stays possible.
  if (!opts.dryRun && !(await store.acquireWriterLease())) {
    log.warn("another sync writer holds the lease; skipping this run");
    return { status: "skipped", sources: [], totals: emptyTotals(), emitted: false, error: null };
  }
  try {
    if (opts.resumeId && !policy) throw new SweepInterrupted();
    if (full && !opts.dryRun && !policy && await store.loadFullSweep()) {
      throw Error("Resume the pending full sweep with its original configuration first.");
    }
    const sweep = policy ? await startSweep(store, opts.sourceId, policy, opts.dryRun) : null;
    if (sweep) sweep.resumeAt = null;
    const results: SourceRunResult[] = [
      ...skipped.map((id) => ({
        source_id: id,
        status: "skipped" as const,
        items: 0,
        edges: 0,
        activities: 0,
        graphql_requests: null,
        graphql_cost: null,
        graphql_cost_unknown: null,
        soft_deleted: 0,
        soft_deleted_edges: 0,
        error: null,
      })),
      ...errored,
    ];

    let emitted = false;
    let emitError: string | null = null;
    let hasCommittedLeg = false;
    const publish = async (running: boolean): Promise<void> => {
      // Preserve the no-source/skipped-only final emit, but never refresh an
      // all-failed run's data as though it had successfully synced.
      if (!emit || opts.dryRun || (!hasCommittedLeg && (prepared.length > 0 || overallStatus(results) === "error"))) return;
      const completed = new Map(results.map((r) => [r.source_id, r.status]));
      const coverage: SyncRunDTO = {
        mode: opts.mode,
        source_scope: opts.sourceId,
        status: running ? "running" : overallStatus(results),
        sources: [
          ...results.map((r) => ({ source_id: r.source_id, status: r.status })),
          ...prepared.filter(({ config }) => !completed.has(config.source_id))
            .map(({ config }) => ({ source_id: config.source_id, status: "pending" as const })),
        ],
      };
      try {
        await emit(coverage);
        emitted = true;
        emitError = null;
      } catch (err) {
        emitError = `contract emit failed: ${(err as Error).message}`;
        log.error(emitError);
      }
    };

    for (const [index, entry] of prepared.entries()) {
      const { config, source, telemetry } = entry;
      if (sweep && policy && !opts.dryRun && index > 0) {
        // A deferred or failed leg may have no project commit to save its
        // deadlines and counters. Recheck this snapshot after yielding.
        await store.saveFullSweep(JSON.stringify(sweep));
        await yieldWriter(store, sweep, policy);
      }
      const leg = sweep && sourceLeg(sweep, config.source_id);
      const prev = full ? null : await store.getWatermark(config.source_id);
      // Announce the in-flight source before the (possibly slow) fetch so a tail of
      // the logs shows which source is currently syncing — the prior line, if it has
      // no matching result, is where a stall is happening.
      log.info(`[${config.source_id}] syncing…`);
      onProgress?.({ sources: [...results], active_source_id: config.source_id, emitted });
      const options: SyncOptions = {
        full,
        dryRun: opts.dryRun,
        graphqlRequestCount: () => telemetry?.graphqlRequests ?? null,
        graphqlCost: () => telemetry?.graphqlCost ?? null,
        graphqlCostUnknown: () => telemetry?.graphqlCostUnknown ?? null,
        commitFilesLimit: commitFilesPerSweep(config),
        onCommit: sweep && leg ? (tx, report) => saveFinishedLeg(tx, sweep, leg, report) : undefined,
      };
      const rep = leg?.finished ? leg.report
        : sweep && policy && leg && config.kind === "github"
          ? await syncProjects(store, entry, options, sweep, leg, policy)
          : await syncSource(store, source, prev, options);
      if (!rep) continue;
      log.info(
        `[${rep.sourceId}] status=${rep.status} items=${rep.itemsSeen} edges=${rep.edgesSeen} activities=${rep.activitiesSeen} ` +
          `graphqlReq=${rep.graphqlRequests ?? "-"} graphqlCost=${rep.graphqlCost ?? "-"} graphqlCostUnknown=${rep.graphqlCostUnknown ?? "-"} ` +
          `softDeleted=${rep.softDeleted}items/${rep.softDeletedEdges}edges${rep.error ? ` error=${rep.error}` : ""}`,
      );
      // The file pass is reported on its own line and only when it did
      // something: it never changes the sweep's status, so it should not read
      // as part of it.
      if (rep.commitFiles > 0 || rep.commitFilesError) {
        log.info(
          `[${rep.sourceId}] commit files: answered ${rep.commitFiles}${rep.commitFilesError ? `; stopped early: ${rep.commitFilesError}` : ""}`,
        );
      }
      results.push({
        source_id: rep.sourceId,
        status: rep.status,
        items: rep.itemsSeen,
        edges: rep.edgesSeen,
        activities: rep.activitiesSeen,
        graphql_requests: rep.graphqlRequests,
        graphql_cost: rep.graphqlCost,
        graphql_cost_unknown: rep.graphqlCostUnknown,
        soft_deleted: rep.softDeleted,
        soft_deleted_edges: rep.softDeletedEdges,
        error: rep.error,
      });
      if (rep.status !== "error" && (!policy?.resumeAt || leg?.finished || leg?.done.length)) hasCommittedLeg = true;
      if (!opts.finalEmitOnly && index < prepared.length - 1) await publish(true);
      onProgress?.({ sources: [...results], active_source_id: null, emitted });
    }

    const status = overallStatus(results);
    const totals = results.reduce<SyncRunTotals>((acc, r) => {
      acc.items += r.items;
      acc.edges += r.edges;
      acc.activities += r.activities;
      acc.soft_deleted += r.soft_deleted;
      acc.soft_deleted_edges += r.soft_deleted_edges;
      return acc;
    }, emptyTotals());

    if (sweep && policy?.resumeAt) {
      sweep.resumeAt = policy.resumeAt;
      if (!opts.dryRun) await store.saveFullSweep(JSON.stringify(sweep));
      if (!opts.finalEmitOnly && results.some(r => r.source_id === prepared.at(-1)?.config.source_id)) await publish(true);
      log.info(`Full sweep ${sweep.id} paused until ${sweep.resumeAt}`);
      const error = emitError ?? results.find(r => r.status === "error")?.error
        ?? results.find(r => r.status === "partial")?.error ?? null;
      return { status: "paused", sweepId: sweep.id, resumeAt: sweep.resumeAt, sources: results, totals, emitted, error };
    }
    if (sweep && !opts.dryRun) await store.saveFullSweep(null);
    await publish(false);
    const error = emitError ?? (status === "error" ? "one or more sources failed to sync" : null);
    return { status: emitError ? "error" : status, sources: results, totals, emitted, error };
  } catch (err) {
    if (!(err instanceof SweepInterrupted)) throw err;
    return { status: "skipped", sources: [], totals: emptyTotals(), emitted: false, error: null };
  } finally {
    if (!opts.dryRun) await store.releaseWriterLease();
  }
}

export interface RunConfiguredSyncDeps {
  // Store opener taking the whole config: the default (src/db/factory.ts)
  // selects the driver from it (db_url_env -> Postgres, else SQLite db_path).
  openStore?: (cfg: AppConfig) => Promise<Store>;
  buildSource?: typeof defaultBuildSource;
  authTokenResolver?: AuthTokenResolver;
  now?: () => string;
  // Mid-run progress hook for a live run status; see SyncRunProgress.
  onProgress?: SyncProgressReporter;
  betweenProjects?: () => Promise<void>;
}

// CLI/daemon entry: resolve tokens, build the configured sources, open the
// store, run the engine, and (when `out` is a path) emit the contract there. A
// source whose token env is unset is skipped with a warning, exactly like the
// standalone sync CLI did. When `out` is null the run is sync-only (no emit),
// preserving the `pnpm run sync` contract.
export async function runConfiguredSync(
  cfg: AppConfig,
  opts: SyncRunOptions,
  out: string | null,
  deps: RunConfiguredSyncDeps = {},
): Promise<SyncRunResult> {
  const openStore = deps.openStore ?? openConfiguredStore;
  const buildSource = deps.buildSource ?? defaultBuildSource;
  const authTokenResolver = deps.authTokenResolver ?? createAuthTokenResolver();
  const now = deps.now ?? (() => new Date().toISOString());

  const configs = cfg.sources.filter(sc => !opts.sourceId || sc.source_id === opts.sourceId);
  const policy: SweepPolicy | undefined = opts.mode === "full" && cfg.github_full_sweep_reserve &&
    configs.some(sc => sc.kind === "github" && sourceEnabled(sc))
    ? { reserve: cfg.github_full_sweep_reserve, configs, excluded: new Set(), expectedId: opts.resumeId, betweenProjects: deps.betweenProjects }
    : undefined;
  const forRun = (pool: AuthToken[]) =>
    policy ? pool.map(token => ({ ...token, excludedInstallations: policy.excluded })) : pool;
  const prepared: PreparedSource[] = [];
  const skipped: string[] = [];
  const errored: SourceRunResult[] = [];
  for (const sc of configs) {
    if (!sourceEnabled(sc)) {
      log.warn(`skip ${sc.source_id}: disabled in config`);
      skipped.push(sc.source_id);
      continue;
    }
    const tokens = forRun(await authTokenResolver.tokensForSource(sc));
    const projectTokens = sc.kind === "github"
      ? new Map(await Promise.all(projectPaths(sc).map(async (projectPath) => [projectPath, forRun(await authTokenResolver.tokensForProject(sc, projectPath))] as const)))
      : new Map<string, typeof tokens>();
    const mintFailure = authTokenResolver.hardMintFailure?.(sc) ?? null;
    // A resumable sweep checks each unfinished route separately. An empty
    // project pool stays empty, so it cannot fall back to the source token
    // or veto a sibling whose credentials are still usable.
    const projectSweep = policy && sc.kind === "github";
    if (mintFailure && projectSweep) {
      log.warn(`[${sc.source_id}] GitHub App token mint failed: ${mintFailure}`);
    } else if (mintFailure) {
      const error = `GitHub App token mint failed with no usable fallback token: ${mintFailure}`;
      log.error(`error ${sc.source_id}: ${error}`);
      errored.push({
        source_id: sc.source_id,
        status: "error",
        items: 0,
        edges: 0,
        activities: 0,
        graphql_requests: null,
        graphql_cost: null,
        graphql_cost_unknown: null,
        soft_deleted: 0,
        soft_deleted_edges: 0,
        error,
      });
      continue;
    }
    const hasAnyTokens = tokens.length > 0 || (sc.kind === "github" && [...projectTokens.values()].some((projectTokenSet) => projectTokenSet.length > 0));
    if (!hasAnyTokens && !projectSweep) {
      const envNames = sourceTokenEnvNames(sc).join(", ");
      log.warn(`skip ${sc.source_id}: none of token envs [${envNames}] are set`);
      skipped.push(sc.source_id);
      continue;
    }
    const telemetry: SourceRunTelemetry = {
      graphqlRequests: 0,
      graphqlCost: sc.kind === "github" ? 0 : null,
      graphqlCostUnknown: sc.kind === "github" ? 0 : null,
    };
    prepared.push({ config: sc, source: buildSource(sc, tokens, projectTokens, telemetry), telemetry, projectTokens });
  }

  const store = await openStore(cfg);
  try {
    const emit = out
      ? async (coverage: SyncRunDTO) => {
          const counts = await emitContractToFile(store, cfg, out, now(), true, { syncRun: coverage });
          log.info(
            `emit wrote ${counts.items}/${counts.totalItems} items / ${counts.edges} edges / ${counts.activities} activities -> ${out}`,
          );
        }
      : undefined;
    return await executeSyncRun(store, prepared, skipped, opts, emit, deps.onProgress, errored, policy);
  } finally {
    await store.close();
  }
}
