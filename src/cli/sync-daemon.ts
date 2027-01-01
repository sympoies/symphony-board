#!/usr/bin/env node
// Writer-owned control daemon for SYNC_MODE=loop. It owns three things the shell
// loop could not safely own together:
//
//   1. the background cadence — a full sweep on the first iteration (unless
//      SKIP_INITIAL_FULL applies) and every FULL_EVERY-th iteration, incremental
//      in between (a full+complete sweep is what tombstones disappeared
//      items/edges; see docs/DESIGN.md);
//   2. a single run lock, so a manual run and a scheduled run can never overlap
//      and the configured store never has two sync writers;
//   3. a small HTTP control surface for starting and observing manual sync runs.
//
// This is the SOLE writer by design. The read-only `api` sidecar never runs this
// daemon. The control surface always serves read-only status (and /healthz), but
// the mutating POST is gated behind SYNC_CONTROL_ENABLED and a same-origin custom
// header, so a blind cross-site POST cannot trigger a sync.
//
// Env: INTERVAL (seconds, default 120), FULL_EVERY (full sweep every Nth
// iteration, default 30; 1 = always full), SKIP_INITIAL_FULL (start with an
// incremental run when the store already holds a finished full sweep; default
// off), SYMPHONY_CONFIG (default config/sources.json), CONTRACT_OUT (default
// data/contract.json), SYNC_CONTROL_ENABLED (enable manual runs; default off),
// SYNC_CONTROL_PORT (default 8080), SYNC_CONTROL_HOST (default 0.0.0.0),
// CONFIG_CONTROL_ENABLED (enable config edits over HTTP; default off here —
// the Docker stack mounts config read-only and stays file-managed),
// LOG_CONTROL_ENABLED (serve this process's recent-log tail on GET /api/logs
// for the UI Diagnostics page; default off here, the compose stack opts in).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import type { AppConfig, SourceConfig, SyncSchedule } from "../config.ts";
import { configErrors, loadConfig, readSecretsOverlay, resolveSecretsPath, saveConfig, saveSecret, sourceEnabled, sourceTokenEnvNames } from "../config.ts";
import {
  runConfiguredSync,
  type SyncMode,
  type SyncRunOptions,
  type SyncProgressReporter,
  type SourceRunResult,
  type SyncRunResult,
  type SyncRunTotals,
} from "../sync-runner.ts";
import { pendingSweep, sweepSignature } from "../full-sweep.ts";
import { openConfiguredStore } from "../db/factory.ts";
import { log, recentLogs, latestLogSeq, LOG_BUFFER_CAPACITY } from "../log.ts";
import { probeTokenRateLimits, tokenRateLimitsConfigError } from "../server/token-rate-limits.ts";
import { validateProviderToken, type TokenValidationRequest, type TokenValidator } from "../server/token-validation.ts";
import { commitFilesConfigError, handleCommitFilesRequest } from "../server/commit-files.ts";
import { lastProviderResponseAt } from "../sources/http.ts";
import { heartbeatPath, startSyncHeartbeat } from "../sync-heartbeat.ts";

// The same-origin guard for every mutating control-plane endpoint (manual sync
// AND config writes). A custom request header cannot be set by a cross-site
// simple form POST and forces a CORS preflight we never answer, so requiring it
// blocks blind cross-site mutations without a shared secret.
export const SYNC_CONTROL_HEADER = "x-symphony-sync-control";
const MAX_BODY_BYTES = 16 * 1024;
// Config documents carry identities/exclude_actors lists and grow with the
// deployment; give PUT /api/config more headroom than a sync-run POST.
const MAX_CONFIG_BODY_BYTES = 256 * 1024;

export type SyncRequest = SyncRunOptions;

// The JSON status the UI consumes for a run. `status` is "running" until the run
// finishes, then the worst-of per-source outcome (ok | partial | error), or
// "skipped" when the run was refused the store's writer lease — another
// live writer (e.g. a host-side sync against the daemon's store) held it. While
// running, `sources` fills incrementally as each source finishes and
// `active_source_id` names the source currently being fetched (null between
// sources and on a finished run), so the UI can narrate per-source progress.
export interface RunStatus {
  run_id: string;
  trigger: "manual" | "scheduled";
  mode: SyncMode;
  dry_run: boolean;
  source_scope: string | null;
  status: "paused" | "running" | "ok" | "partial" | "error" | "skipped";
  started_at: string;
  finished_at: string | null;
  emitted: boolean;
  totals: SyncRunTotals | null;
  sources: SourceRunResult[];
  active_source_id: string | null;
  error: string | null;
}

export type RunExecutor = (req: SyncRequest, onProgress: SyncProgressReporter, betweenProjects: () => Promise<void>) => Promise<SyncRunResult>;

export interface SyncControllerDeps {
  run: RunExecutor;
  onPause?: (until: string | null) => void;
  now?: () => string;
  makeRunId?: (seq: number, startedAt: string) => string;
}

export interface StartOutcome {
  accepted: boolean;
  // The newly-started run (accepted) or the already-active run (rejected).
  status: RunStatus;
  // Resolves when the started run finishes; an immediately-resolved promise when
  // the start was rejected because a run is already active.
  done: Promise<void>;
}

function defaultRunId(seq: number, startedAt: string): string {
  const stamp = startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${String(seq).padStart(4, "0")}`;
}

// Owns the single run slot and the last finished run. JS is single-threaded, so
// the check-and-claim in `start` cannot race: a manual and a scheduled caller can
// never both observe a free slot.
export class SyncController {
  private active: RunStatus | null = null;
  private yielding: RunStatus | null = null;
  private pause: { run_id: string; source_scope: string | null; status: "paused"; resume_at: string } | undefined;
  private last: RunStatus | null = null;
  private activeDone: Promise<void> = Promise.resolve();
  private seq = 0;
  private readonly run: RunExecutor;
  private readonly onPause?: SyncControllerDeps["onPause"];
  private readonly nowFn: () => string;
  private readonly makeRunId: (seq: number, startedAt: string) => string;

  constructor(deps: SyncControllerDeps) {
    this.run = deps.run;
    this.onPause = deps.onPause;
    this.nowFn = deps.now ?? (() => new Date().toISOString());
    this.makeRunId = deps.makeRunId ?? defaultRunId;
  }

  current(): RunStatus | null {
    return this.active;
  }

  lastRun(): RunStatus | null {
    return this.last;
  }

  pausedFull() {
    return this.pause && Date.parse(this.pause.resume_at) > Date.parse(this.nowFn()) ? this.pause : undefined;
  }

  restorePause(sweep: { id: string; scope: string | null; resumeAt: string | null } | null): void {
    this.onPause?.(sweep?.resumeAt ?? null);
    this.pause = sweep?.resumeAt ? {
      run_id: sweep.id, source_scope: sweep.scope, status: "paused", resume_at: sweep.resumeAt,
    } : undefined;
  }

  isRunning(): boolean {
    return this.active !== null;
  }

  start(req: SyncRequest, trigger: "manual" | "scheduled"): StartOutcome {
    const busy = this.active ?? (req.mode === "full" ? this.yielding : null);
    if (busy) {
      return { accepted: false, status: busy, done: Promise.resolve() };
    }
    const startedAt = this.nowFn();
    const status: RunStatus = {
      run_id: this.makeRunId(++this.seq, startedAt),
      trigger,
      mode: req.mode,
      dry_run: req.dryRun,
      source_scope: req.sourceId,
      status: "running",
      started_at: startedAt,
      finished_at: null,
      emitted: false,
      totals: null,
      sources: [],
      active_source_id: null,
      error: null,
    };
    this.active = status;
    this.activeDone = this.execute(status, req);
    return { accepted: true, status, done: this.activeDone };
  }

  private async execute(status: RunStatus, req: SyncRequest): Promise<void> {
    try {
      // Live per-source progress straight onto the active status. The guard
      // drops a stray report after the slot cleared, so a late callback can
      // never resurrect "running" details on a finished run.
      const result = await this.run(req, (p) => {
        if (this.active !== status) return;
        status.sources = p.sources;
        status.active_source_id = p.active_source_id;
        if (p.emitted !== undefined) status.emitted = p.emitted;
      }, async () => {
        // Give an incremental request a turn with neither slot nor lease held.
        this.yielding = status;
        this.active = null;
        await new Promise<void>(resolve => setImmediate(resolve));
        while (this.isRunning()) await this.activeDone;
        this.active = status;
        this.yielding = null;
      });
      if (req.mode === "full" && !req.dryRun) {
        if (result.status === "paused" && result.sweepId && result.resumeAt) {
          this.restorePause({ id: result.sweepId, scope: req.sourceId, resumeAt: result.resumeAt });
        } else if (result.status === "ok" || result.status === "partial") {
          this.restorePause(null);
        }
      }
      status.status = result.status;
      status.totals = result.totals;
      status.sources = result.sources;
      status.emitted = result.emitted;
      status.error = result.error;
    } catch (err) {
      status.status = "error";
      status.error = (err as Error).message;
    } finally {
      status.active_source_id = null;
      if (status.status !== "paused") {
        status.finished_at = this.nowFn();
        this.last = status;
      }
      this.active = null;
    }
  }

  // One scheduled tick. It never overlaps a manual run: if the slot is taken it
  // skips this tick (it does not queue) and the next interval tries again. An
  // incremental tick publishes once at the end; a full sweep keeps per-leg emits.
  async runScheduled(full: boolean, sourceId: string | null = null, resumeId?: string): Promise<"ran" | "skipped"> {
    const outcome = this.start({ mode: full ? "full" : "incremental", dryRun: false, sourceId, finalEmitOnly: !full, ...(resumeId ? { resumeId } : {}) }, "scheduled");
    if (!outcome.accepted) return "skipped";
    await outcome.done;
    return "ran";
  }
}

export interface SourceOption {
  source_id: string;
  display_name: string | null;
  kind: string;
  enabled: boolean;
}

export function sourceOptions(cfg: AppConfig): SourceOption[] {
  return cfg.sources.map((s: SourceConfig) => ({
    source_id: s.source_id,
    display_name: s.display_name ?? null,
    kind: s.kind,
    enabled: sourceEnabled(s),
  }));
}

// The writer-owned config control plane. `enabled` gates mutations (and config
// reads — a disabled deployment never serves its config document over HTTP);
// `path` is where GET reads and PUT atomically writes. The file may not exist
// yet: a missing config is "not configured", which is exactly the state the
// standalone first-run onboarding starts from. `secretsPath` is the KEY=VALUE
// credential file the write-only secrets surface edits; null when the deployment
// has no writable secrets file (credentials then come from the process env only).
export interface ConfigControl {
  enabled: boolean;
  path: string;
  secretsPath: string | null;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ControlContext {
  controlEnabled: boolean;
  configControl: ConfigControl;
  // Serve this process's in-memory recent-log tail on GET /api/logs. Read-only
  // and same-process by construction (the buffer lives in src/log.ts), so the
  // Docker stack must route the path to the writer daemon, not the api sidecar.
  logsEnabled: boolean;
  sources: SourceOption[];
  intervalSeconds: number;
  fullEvery: number;
  fullIntervalSeconds: number;
  validateSecret?: TokenValidator;
}

export type ParsedRequest = { ok: true; request: SyncRequest } | { ok: false; message: string };

// Validate a control POST body into a SyncRequest. An empty body is the default
// request (incremental, all sources, write). Unknown mode or an unknown source_id
// is a 400, not a silent default, so a typo never quietly runs the wrong sweep.
export function parseSyncRequest(raw: string, sources: SourceOption[]): ParsedRequest {
  let body: unknown = {};
  if (raw.trim().length > 0) {
    try {
      body = JSON.parse(raw);
    } catch {
      return { ok: false, message: "request body is not valid JSON" };
    }
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, message: "request body must be a JSON object" };
  }
  const b = body as Record<string, unknown>;

  let mode: SyncMode = "incremental";
  if (b.mode !== undefined) {
    if (b.mode !== "incremental" && b.mode !== "full") {
      return { ok: false, message: `mode must be "incremental" or "full"` };
    }
    mode = b.mode;
  }

  let dryRun = false;
  if (b.dry_run !== undefined) {
    if (typeof b.dry_run !== "boolean") return { ok: false, message: "dry_run must be a boolean" };
    dryRun = b.dry_run;
  }

  let sourceId: string | null = null;
  if (b.source_id !== undefined && b.source_id !== null) {
    if (typeof b.source_id !== "string") return { ok: false, message: "source_id must be a string or null" };
    if (!sources.some((s) => s.source_id === b.source_id)) {
      return { ok: false, message: `unknown source_id: ${b.source_id}` };
    }
    sourceId = b.source_id;
  }

  return { ok: true, request: { mode, dryRun, sourceId } };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body) + "\n");
}

function readBody(req: IncomingMessage, maxBytes: number = MAX_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (tooLarge) {
        // Keep draining (discarded) so the 413 reaches a live socket instead of
        // an ECONNRESET; a runaway stream still gets cut at 4x the limit.
        if (size > maxBytes * 4) req.destroy();
        return;
      }
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) reject(new Error("request body too large"));
      else resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

// Build the HTTP control server (not yet listening). Exported so tests can drive
// it on an ephemeral port with an injected controller.
export function createControlServer(controller: SyncController, ctx: ControlContext): Server {
  return createServer((req, res) => {
    void handleControlRequest(controller, ctx, req, res).catch((err: unknown) => {
      sendJson(res, 500, { error: "internal_error", message: (err as Error).message });
    });
  });
}

// One control-surface request. Exported so the standalone app server can mount
// these routes on its unified HTTP surface beside /contract.json and /api/range.
export async function handleControlRequest(
  controller: SyncController,
  ctx: ControlContext,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const method = req.method ?? "GET";
  const path = url.pathname;

  if (method === "GET" && path === "/healthz") {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === "GET" && path === "/api/sync-control") {
    sendJson(res, 200, {
      enabled: ctx.controlEnabled,
      sources: ctx.sources,
      current: controller.current(),
      last: controller.lastRun(),
      paused_full: controller.pausedFull(),
      interval_seconds: ctx.intervalSeconds,
      full_every: ctx.fullEvery,
      full_interval_seconds: ctx.fullIntervalSeconds,
    });
    return;
  }

  if (method === "GET" && path === "/api/sync-runs/current") {
    sendJson(res, 200, { current: controller.current() });
    return;
  }

  if (method === "GET" && path === "/api/sync-runs/last") {
    sendJson(res, 200, { last: controller.lastRun() });
    return;
  }

  // Recent-log tail for the UI Diagnostics page. GET doubles as the capability
  // probe (a disabled deployment answers { enabled: false } and leaks nothing).
  // "?after=<seq>" returns only entries newer than the caller's last-seen seq,
  // so the poll loop ships deltas instead of the whole buffer every tick.
  if (method === "GET" && path === "/api/logs") {
    if (!ctx.logsEnabled) {
      sendJson(res, 200, { enabled: false, entries: [], latest_seq: 0, capacity: 0 });
      return;
    }
    const afterRaw = Number(url.searchParams.get("after") ?? "0");
    const after = Number.isFinite(afterRaw) && afterRaw > 0 ? Math.trunc(afterRaw) : 0;
    sendJson(res, 200, { enabled: true, entries: recentLogs(after), latest_seq: latestLogSeq(), capacity: LOG_BUFFER_CAPACITY });
    return;
  }

  // On-demand GitHub GraphQL rate-limit probe for the Diagnostics "Rate limit"
  // tab. Fires one lightweight `{ rateLimit }` query per configured GitHub token
  // and reports each token's budget by env-var name (never the value). Like the
  // other operational surfaces it needs no auth; a deployment that does not serve
  // it (an older build, or the static read-only path) simply 404s and the UI
  // shows the tab as unavailable. Config is read fresh so a token edit applies
  // without a restart; a broken config reports the error instead of 500-ing.
  if (method === "GET" && path === "/api/token-rate-limits") {
    let cfg: AppConfig;
    try {
      cfg = loadConfig(ctx.configControl.path).cfg;
    } catch (err) {
      sendJson(res, 200, tokenRateLimitsConfigError((err as Error).message));
      return;
    }
    const result = await probeTokenRateLimits(cfg);
    sendJson(res, 200, result);
    return;
  }

  // On-demand per-file diffstat for the commit the viewer opened
  // (src/server/commit-files.ts). Provider-reaching like the rate-limit probe
  // above, so it belongs to the writer daemon rather than the read-only api
  // sidecar. It is a decoration: a deployment that does not serve it 404s and
  // the detail pane simply says the breakdown is unavailable. Config is read
  // fresh so a newly configured repo works without a restart.
  if (method === "GET" && path === "/api/commit-files") {
    let cfg: AppConfig;
    try {
      cfg = loadConfig(ctx.configControl.path).cfg;
    } catch (err) {
      sendJson(res, 200, commitFilesConfigError((err as Error).message));
      return;
    }
    await handleCommitFilesRequest(cfg, url, res);
    return;
  }

  // Config control plane. GET doubles as the UI capability probe: a disabled
  // deployment answers { enabled: false } with no config document, so the
  // Settings editor stays hidden and nothing about the deployment leaks.
  if (method === "GET" && path === "/api/config") {
    const cc = ctx.configControl;
    if (!cc.enabled) {
      sendJson(res, 200, { enabled: false, config: null, error: null });
      return;
    }
    try {
      const { cfg } = loadConfig(cc.path);
      sendJson(res, 200, { enabled: true, config: cfg, error: null });
    } catch (err) {
      // Missing or broken config: still advertise the capability so the UI can
      // offer creating one — the standalone first-run onboarding path.
      sendJson(res, 200, { enabled: true, config: null, error: (err as Error).message });
    }
    return;
  }

  if (method === "PUT" && path === "/api/config") {
    const cc = ctx.configControl;
    if (!cc.enabled) {
      sendJson(res, 403, { error: "control_disabled", message: "config control is not enabled on this deployment" });
      return;
    }
    if (!req.headers[SYNC_CONTROL_HEADER]) {
      sendJson(res, 403, { error: "forbidden", message: `missing ${SYNC_CONTROL_HEADER} header` });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req, MAX_CONFIG_BODY_BYTES);
    } catch (err) {
      sendJson(res, 413, { error: "payload_too_large", message: (err as Error).message });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "request body is not valid JSON" });
      return;
    }
    // Server-side validation is authoritative; every problem comes back in one
    // round trip. An invalid document never reaches disk.
    const errors = configErrors(parsed, "config");
    if (errors.length > 0) {
      sendJson(res, 400, { error: "invalid_config", errors });
      return;
    }
    saveConfig(parsed as AppConfig, cc.path);
    sendJson(res, 200, { ok: true, config: parsed });
    return;
  }

  // Write-only secrets surface. GET reports which env-var names resolve to a
  // credential value — booleans only, a value never crosses this surface in either
  // direction beyond the user's own PUT.
  if (method === "GET" && path === "/api/secrets") {
    const cc = ctx.configControl;
    if (!cc.enabled) {
      sendJson(res, 200, { enabled: false, writable: false, secrets: {} });
      return;
    }
    const secrets: Record<string, boolean> = {};
    try {
      const { cfg } = loadConfig(cc.path);
      for (const s of cfg.sources) {
        for (const envName of sourceTokenEnvNames(s)) secrets[envName] = false;
      }
    } catch {
      // no config yet: report only the names present in the secrets file
    }
    for (const [name, value] of readSecretsOverlay(cc.secretsPath)) {
      if (value.length > 0) secrets[name] = true;
    }
    for (const name of Object.keys(secrets)) {
      if (!secrets[name] && (process.env[name] ?? "").trim().length > 0) secrets[name] = true;
    }
    sendJson(res, 200, { enabled: true, writable: cc.secretsPath !== null, secrets });
    return;
  }

  if (method === "PUT" && path === "/api/secrets") {
    const cc = ctx.configControl;
    if (!cc.enabled) {
      sendJson(res, 403, { error: "control_disabled", message: "config control is not enabled on this deployment" });
      return;
    }
    if (!req.headers[SYNC_CONTROL_HEADER]) {
      sendJson(res, 403, { error: "forbidden", message: `missing ${SYNC_CONTROL_HEADER} header` });
      return;
    }
    if (!cc.secretsPath) {
      sendJson(res, 403, { error: "secrets_unavailable", message: "no writable secrets file on this deployment (set SYMPHONY_SECRETS_FILE)" });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendJson(res, 413, { error: "payload_too_large", message: (err as Error).message });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "request body is not valid JSON" });
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJson(res, 400, { error: "bad_request", message: "request body must be a JSON object" });
      return;
    }
    const { env, value } = body as Record<string, unknown>;
    if (typeof env !== "string" || !ENV_NAME.test(env)) {
      sendJson(res, 400, { error: "bad_request", message: "env must be a valid env-var name" });
      return;
    }
    if (value !== null && (typeof value !== "string" || value.trim().length === 0)) {
      sendJson(res, 400, { error: "bad_request", message: "value must be a non-empty string, or null to remove the entry" });
      return;
    }
    saveSecret(cc.secretsPath, env, value === null ? null : (value as string).trim());
    sendJson(res, 200, { ok: true, env, set: value !== null });
    return;
  }

  if (method === "POST" && path === "/api/secrets/validate") {
    const cc = ctx.configControl;
    if (!cc.enabled) {
      sendJson(res, 403, { error: "control_disabled", message: "config control is not enabled on this deployment" });
      return;
    }
    if (!req.headers[SYNC_CONTROL_HEADER]) {
      sendJson(res, 403, { error: "forbidden", message: `missing ${SYNC_CONTROL_HEADER} header` });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendJson(res, 413, { error: "payload_too_large", message: (err as Error).message });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: "bad_request", message: "request body is not valid JSON" });
      return;
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      sendJson(res, 400, { error: "bad_request", message: "request body must be a JSON object" });
      return;
    }
    const { source_id: sourceId, env, value } = body as Record<string, unknown>;
    if (typeof sourceId !== "string" || sourceId.trim().length === 0) {
      sendJson(res, 400, { error: "bad_request", message: "source_id must be a non-empty string" });
      return;
    }
    if (typeof env !== "string" || !ENV_NAME.test(env)) {
      sendJson(res, 400, { error: "bad_request", message: "env must be a valid env-var name" });
      return;
    }
    if (typeof value !== "string" || value.trim().length === 0) {
      sendJson(res, 400, { error: "bad_request", message: "value must be a non-empty string" });
      return;
    }
    let cfg: AppConfig;
    try {
      cfg = loadConfig(cc.path).cfg;
    } catch (err) {
      sendJson(res, 400, { error: "config_error", message: (err as Error).message });
      return;
    }
    const validator = ctx.validateSecret ?? validateProviderToken;
    const result = await validator(cfg, { source_id: sourceId.trim(), env: env.trim(), value: value.trim() } satisfies TokenValidationRequest);
    sendJson(res, result.ok ? 200 : result.error === "bad_request" ? 400 : 422, result);
    return;
  }

  if (path === "/api/sync-runs" && method === "POST") {
    if (!ctx.controlEnabled) {
      sendJson(res, 403, { error: "control_disabled", message: "manual sync control is not enabled on this deployment" });
      return;
    }
    if (!req.headers[SYNC_CONTROL_HEADER]) {
      sendJson(res, 403, { error: "forbidden", message: `missing ${SYNC_CONTROL_HEADER} header` });
      return;
    }
    let raw: string;
    try {
      raw = await readBody(req);
    } catch (err) {
      sendJson(res, 413, { error: "payload_too_large", message: (err as Error).message });
      return;
    }
    const parsed = parseSyncRequest(raw, ctx.sources);
    if (!parsed.ok) {
      sendJson(res, 400, { error: "bad_request", message: parsed.message });
      return;
    }
    const outcome = controller.start(parsed.request, "manual");
    if (!outcome.accepted) {
      // Re-entrancy: a run is already active. Return its status so the UI can
      // adopt and poll it instead of starting a second writer.
      sendJson(res, 409, { error: "run_active", current: outcome.status });
      return;
    }
    sendJson(res, 202, { current: outcome.status });
    return;
  }

  sendJson(res, 404, { error: "not_found" });
}

// Abortable sleep so the loop can stop promptly on SIGTERM/SIGINT.
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface LoopOptions {
  configPath?: string | null;
  intervalMs: number;
  fullEvery: number;
  signal: AbortSignal;
  nowMs?: () => number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  schedule?: () => Pick<SyncSchedule, "intervalSeconds" | "fullEvery" | "fullIntervalSeconds">;
  shouldRunFull?: (
    iteration: number,
    schedule: Pick<SyncSchedule, "intervalSeconds" | "fullEvery" | "fullIntervalSeconds">,
  ) => boolean | Promise<boolean>;
}

// Wait only for the remainder of the current fixed-rate interval. A run that
// crosses one or more deadlines skips those missed ticks and resumes at the
// next boundary instead of overlapping or immediately queueing catch-up work.
export function cadenceDelayMs(intervalMs: number, elapsedMs: number): number {
  const interval = Math.max(1, Math.trunc(intervalMs));
  const elapsed = Math.max(0, elapsedMs);
  if (elapsed < interval) return interval - elapsed;
  const remainder = elapsed % interval;
  return remainder === 0 ? 0 : interval - remainder;
}

// The SKIP_INITIAL_FULL cadence: iteration 0 is full only when the store holds
// no finished full sweep; later iterations keep the FULL_EVERY rule. The store
// is opened as the writer, like the run that follows: a read-only open rejects a
// store that still needs a migration and misses rows left in the SQLite WAL by a
// crash, so an upgrade or crash restart would start the sweep this setting avoids.
export async function shouldRunFullAfterStart(
  configPath: string | null,
  iteration: number,
  schedule: Pick<SyncSchedule, "fullEvery">,
): Promise<boolean> {
  if (iteration > 0) return iteration % Math.max(1, Math.trunc(schedule.fullEvery)) === 0;
  try {
    const store = await openConfiguredStore(loadConfig(configPath).cfg);
    try {
      return !(await store.hasFinishedFullRun());
    } finally {
      await store.close();
    }
  } catch (err) {
    log.warn(`[loop] cannot read the sync history: ${(err as Error).message}; starting with a full sweep`);
    return true;
  }
}

// Both schedulers consult the same durable progress before applying their
// different startup and cadence rules. A manual scoped sweep keeps its scope.
async function scheduledSweep(configPath: string | null) {
  const { cfg } = loadConfig(configPath);
  if (!cfg.github_full_sweep_reserve) return null;
  const store = await openConfiguredStore(cfg);
  try {
    const pending = await pendingSweep(store);
    if (!pending) return null;
    const sources = cfg.sources.filter(sc => !pending.scope || pending.scope === sc.source_id);
    const compatible = pending.signature === sweepSignature(cfg.github_full_sweep_reserve, sources);
    if (!compatible) log.warn("[loop] pending full sweep configuration changed, continuing incremental syncs");
    const due = compatible && (!pending.resumeAt || Date.parse(pending.resumeAt) <= Date.now());
    return { id: pending.id, scope: pending.scope, due, resumeAt: compatible ? pending.resumeAt : null };
  } finally {
    await store.close();
  }
}

// The background cadence. Without `shouldRunFull`, iteration 0 (and every
// FULL_EVERY-th) is a full sweep, the rest incremental. Starts follow fixed
// interval boundaries measured from the prior iteration's start; work duration
// does not get added to the interval. A manual run in progress makes a scheduled
// tick skip rather than wait.
export async function runLoop(controller: SyncController, opts: LoopOptions): Promise<void> {
  let scheduleKey = "";
  let i = 0;
  const nowMs = opts.nowMs ?? (() => performance.now());
  const wait = opts.wait ?? sleep;
  while (!opts.signal.aborted) {
    const schedule = opts.schedule?.() ?? {
      intervalSeconds: Math.max(1, Math.round(opts.intervalMs / 1000)),
      fullEvery: opts.fullEvery,
      fullIntervalSeconds: Math.max(1, Math.round(opts.intervalMs / 1000)) * opts.fullEvery,
    };
    const intervalMs = Math.max(1000, Math.trunc(schedule.intervalSeconds) * 1000);
    const fullEvery = Math.max(1, Math.trunc(schedule.fullEvery));
    const nextScheduleKey = `${Math.round(intervalMs / 1000)}:${fullEvery}`;
    if (nextScheduleKey !== scheduleKey) {
      log.info(`[loop] sync + emit every ${Math.round(intervalMs / 1000)}s (full sweep every ${fullEvery} iterations)`);
      scheduleKey = nextScheduleKey;
    }
    const iterationStartedAtMs = nowMs();
    try {
      const pending = opts.configPath !== undefined ? await scheduledSweep(opts.configPath) : null;
      if (opts.configPath !== undefined) controller.restorePause(pending);
      const full = pending ? pending.due
        : opts.shouldRunFull ? await opts.shouldRunFull(i, schedule) : i % fullEvery === 0;
      log.info(`[loop] iteration ${i} (${full ? "full" : "incremental"})`);
      const outcome = await controller.runScheduled(full, full ? pending?.scope : null, full ? pending?.id : undefined);
      if (outcome === "skipped") log.info(`[loop] iteration ${i} skipped: a manual run is active`);
    } catch (err) {
      log.error(`[loop] iteration ${i} error: ${(err as Error).message}; continuing`);
    }
    i++;
    await wait(cadenceDelayMs(intervalMs, nowMs() - iterationStartedAtMs), opts.signal);
  }
}

function envFlag(name: string): boolean {
  const v = (process.env[name] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function main(): void {
  const { cfg, path: configPath } = loadConfig(process.env.SYMPHONY_CONFIG ?? null);
  const out = process.env.CONTRACT_OUT ?? "data/contract.json";
  const intervalSeconds = Math.max(1, Number(process.env.INTERVAL ?? "120") || 120);
  const fullEvery = Math.max(1, Number(process.env.FULL_EVERY ?? "30") || 30);
  const controlEnabled = envFlag("SYNC_CONTROL_ENABLED");
  const controlPort = Number(process.env.SYNC_CONTROL_PORT ?? "8080") || 8080;
  const controlHost = process.env.SYNC_CONTROL_HOST ?? "0.0.0.0";

  const heartbeat = startSyncHeartbeat(heartbeatPath(out), { progressAt: lastProviderResponseAt });
  const controller = new SyncController({
    onPause: heartbeat.setPause,
    // Fresh config per run (matching app-server), so an edit to the mounted
    // config file — by hand or through the control plane — applies on the next
    // run without a restart. The active run keeps the config it started with.
    run: (req, onProgress, betweenProjects) => {
      const { cfg: fresh } = loadConfig(process.env.SYMPHONY_CONFIG ?? null);
      return runConfiguredSync(fresh, req, out, { onProgress, betweenProjects });
    },
  });
  const ctx: ControlContext = {
    controlEnabled,
    configControl: { enabled: envFlag("CONFIG_CONTROL_ENABLED"), path: configPath, secretsPath: resolveSecretsPath() },
    logsEnabled: envFlag("LOG_CONTROL_ENABLED"),
    sources: sourceOptions(cfg),
    intervalSeconds,
    fullEvery,
    fullIntervalSeconds: intervalSeconds * fullEvery,
  };

  const server = createControlServer(controller, ctx);
  server.listen(controlPort, controlHost, () => {
    log.info(
      `[loop] control surface on ${controlHost}:${controlPort} (manual sync ${controlEnabled ? "ENABLED" : "disabled"}), config ${configPath} -> ${out}`,
    );
  });

  const aborter = new AbortController();
  const shutdown = (sig: string) => {
    log.info(`[loop] ${sig} received; shutting down`);
    aborter.abort();
    server.close();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  void runLoop(controller, {
    configPath,
    intervalMs: intervalSeconds * 1000,
    fullEvery,
    signal: aborter.signal,
    shouldRunFull: envFlag("SKIP_INITIAL_FULL")
      ? (iteration, schedule) => shouldRunFullAfterStart(process.env.SYMPHONY_CONFIG ?? null, iteration, schedule)
      : undefined,
  }).then(() => {
    heartbeat.stop();
    server.close();
    process.exit(0);
  });
}

// Only run the daemon when invoked directly (node src/cli/sync-daemon.ts), so
// tests can import SyncController / createControlServer without side effects.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
