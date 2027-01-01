// One checkpoint for the store's logical full sweep. No provider payloads,
// cursors, credentials or error bodies belong in the checkpoint.
import { createHash, randomUUID } from "node:crypto";
import type { SourceConfig } from "./config.ts";
import type { Store } from "./db/store.ts";
import { deriveLifecycle } from "./model/edges.ts";
import type { EdgeType, ItemState } from "./model/types.ts";
import { reserveDeadline, type AuthToken } from "./sources/http.ts";
import { capWatermarkAtRunStart, enrichCommitFiles, finishSource, syncSource, type SyncOptions, type SyncReport } from "./sync-engine.ts";
import type { SourceRunTelemetry } from "./sources/types.ts";
import type { PreparedSource } from "./sync-runner.ts";

interface Leg {
  sourceId: string;
  done: string[];
  retries: { waits: number; waitedMs: number };
  telemetry?: SourceRunTelemetry;
  report: SyncReport | null;
  finished: boolean;
}

export interface SweepProgress {
  id: string;
  scope: string | null;
  signature: string;
  startedAt: string;
  resumeAt: string | null;
  deadlines: Record<string, number>;
  legs: Leg[];
}

export async function pendingSweep(store: Store): Promise<SweepProgress | null> {
  const raw = await store.loadFullSweep();
  return raw ? JSON.parse(raw) : null;
}

export interface SweepPolicy {
  reserve: number;
  configs: SourceConfig[];
  excluded: Set<string>;
  resumeAt?: string;
  expectedId?: string;
  betweenProjects?: () => Promise<void>;
}

export class SweepInterrupted extends Error {}

export function sweepSignature(reserve: number, configs: SourceConfig[]): string {
  return createHash("sha256").update(JSON.stringify([reserve, configs])).digest("hex");
}

export async function startSweep(store: Store, scope: string | null, policy: SweepPolicy, dryRun: boolean): Promise<SweepProgress> {
  const previous = dryRun ? null : await pendingSweep(store);
  // A scheduled resume can race a manual completion between the scheduler's
  // read and writer admission. A stale tick must not start a second sweep.
  if (policy.expectedId && policy.expectedId !== previous?.id) throw new SweepInterrupted();
  const signature = sweepSignature(policy.reserve, policy.configs);
  if (previous) {
    if (previous.scope !== scope || previous.signature !== signature) {
      throw Error("Full sweep scope or configuration changed. Resume with the original source selection and configuration.");
    }
    return previous;
  }
  return {
    id: randomUUID(), scope, signature, startedAt: new Date().toISOString(),
    resumeAt: null, deadlines: {}, legs: [],
  };
}

export function sourceLeg(sweep: SweepProgress, sourceId: string): Leg {
  const existing = sweep.legs.find(leg => leg.sourceId === sourceId);
  if (existing) return existing;
  const leg = { sourceId, done: [], retries: { waits: 0, waitedMs: 0 }, report: null, finished: false };
  sweep.legs.push(leg);
  return leg;
}

export async function saveFinishedLeg(tx: Store, sweep: SweepProgress, leg: Leg, report: SyncReport): Promise<void> {
  leg.finished = true;
  leg.report = { ...report, error: null };
  await tx.saveFullSweep(JSON.stringify(sweep));
}

// Freeze the eligible pool for the whole project, including retries and
// activity. A PAT alone cannot make a reserved App pool eligible.
function admission(tokens: AuthToken[], sweep: SweepProgress, policy: SweepPolicy): number | null {
  let earliest = Infinity;
  let available = false;
  for (const { installationKey: key } of tokens) {
    if (!key) continue;
    const until = reserveDeadline(key, policy.reserve) ?? sweep.deadlines[key] ?? 0;
    if (until > Date.now()) {
      policy.excluded.add(key);
      sweep.deadlines[key] = until;
      earliest = Math.min(earliest, until);
    } else {
      policy.excluded.delete(key);
      available = true;
      delete sweep.deadlines[key];
    }
  }
  return !available && Number.isFinite(earliest) ? earliest : null;
}

// A different process may have advanced or finished this sweep while the
// writer slot was free. Never overwrite its work with an old snapshot.
export async function yieldWriter(store: Store, sweep: SweepProgress, policy: SweepPolicy): Promise<void> {
  await store.releaseWriterLease();
  await policy.betweenProjects?.();
  if (!await store.acquireWriterLease() || await store.loadFullSweep() !== JSON.stringify(sweep)) {
    throw new SweepInterrupted();
  }
}

function accumulated(prior: SyncReport | null, next: SyncReport): SyncReport {
  if (!prior) return next;
  return {
    ...next,
    itemsSeen: prior.itemsSeen + next.itemsSeen,
    edgesSeen: prior.edgesSeen + next.edgesSeen,
    activitiesSeen: prior.activitiesSeen + next.activitiesSeen,
    softDeleted: prior.softDeleted + next.softDeleted,
    watermark: prior.watermark && (!next.watermark || prior.watermark > next.watermark) ? prior.watermark : next.watermark,
  };
}

// Refine only edges whose other endpoint was observed in another transaction.
// 'neither' adds no reporter to the provenance already merged by the store.
async function finishEdges(tx: Store, sourceId: string, start: string, now: string): Promise<number> {
  const removed = await tx.softDeleteUnseenEdges(sourceId, start, now);
  for (const row of await tx.sweepEdgeChanges(sourceId, start)) {
    const type = row.type as EdgeType;
    const fromState = row.from_state as ItemState | null;
    const toState = row.to_state as ItemState | null;
    await tx.upsertEdge({
      type, fromState, toState, discoveredFrom: "neither", lifecycle: deriveLifecycle(type, fromState, toState),
      from: { sourceId, externalId: row.from_external_id }, to: { sourceId, externalId: row.to_external_id },
    }, now, start);
  }
  return removed;
}

export async function syncProjects(
  store: Store, prepared: PreparedSource, opts: SyncOptions, sweep: SweepProgress, leg: Leg, policy: SweepPolicy,
): Promise<SyncReport | null> {
  const { source, projectTokens, telemetry } = prepared;
  if (!projectTokens) throw Error("Missing project routing");
  // Failed attempts spend points too, even before the first project commits.
  // Persist only the counters, independently of the committed project totals.
  if (telemetry) {
    Object.assign(telemetry, leg.telemetry);
    leg.telemetry = telemetry;
  }
  // A completed project's pool can expire while suspended. Its issues
  // remain valid targets for trackers read with another project's client.
  const trackerProjects = new Set([...projectTokens.keys()].map(path => path.toLowerCase()));
  let failure: SyncReport | null = null;
  let deferred = false;
  for (const [path, tokens] of projectTokens) {
    if (leg.done.includes(path)) continue;
    const until = admission(tokens, sweep, policy);
    if (until !== null) {
      deferred = true;
      if (!policy.resumeAt || until < Date.parse(policy.resumeAt)) policy.resumeAt = new Date(until).toISOString();
      continue;
    }
    const report = await syncSource(store, source, null, {
      ...opts,
      project: { path, trackerProjects, retries: leg.retries, sweepStart: sweep.startedAt },
      onCommit: async (tx, part) => {
        // Persist any new deadline before another process can take the lease.
        admission(tokens, sweep, policy);
        leg.report = accumulated(leg.report, part);
        leg.done.push(path);
        await tx.saveFullSweep(JSON.stringify(sweep));
      },
    });
    if (report.status !== "ok") {
      if (!failure || report.status === "error") failure = report;
      continue;
    }
    if (opts.dryRun) leg.report = accumulated(leg.report, report);
    else if (leg.done.length < projectTokens.size) await yieldWriter(store, sweep, policy);
  }
  if (deferred && !failure) return null;
  const totals = leg.report ?? failure;
  if (!totals) throw Error("No configured GitHub projects");
  const report = { ...totals };
  if (failure) {
    report.status = failure.status;
    report.error = failure.error;
    report.watermark = null;
    report.graphqlRequests = telemetry?.graphqlRequests ?? null;
    report.graphqlCost = telemetry?.graphqlCost ?? null;
    report.graphqlCostUnknown = telemetry?.graphqlCostUnknown ?? null;
  }
  if (deferred || opts.dryRun) return report;
  const now = new Date().toISOString();
  await store.transaction(async tx => {
    await tx.ensureSource(source.descriptor, now);
    if (!failure) {
      report.watermark = capWatermarkAtRunStart(report.watermark, sweep.startedAt);
      report.softDeletedEdges = await finishEdges(tx, leg.sourceId, sweep.startedAt, now);
    }
    await finishSource(tx, report, true, sweep.startedAt, now);
    if (!failure) await saveFinishedLeg(tx, sweep, leg, report);
  });
  if (!failure) {
    // File reads use REST, but still start new work for a project. Leave
    // reserved candidates queued for the next pass.
    const files = await enrichCommitFiles(store, source, opts, now,
      path => admission(projectTokens.get(path) ?? [], sweep, policy) === null);
    report.commitFiles = files.written;
    report.commitFilesError = files.error;
  }
  return report;
}
