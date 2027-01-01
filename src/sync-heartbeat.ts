// A heartbeat records successful provider progress or a live scheduler waiting
// for a GitHub reset. A wait must never extend health past its own deadline.

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const HEARTBEAT_FILE = "sync-progress.json";
// A large project's page takes seconds and its whole fetch about half a
// minute, so ten minutes without a successful provider answer is a stall.
export const HEARTBEAT_MAX_AGE_MS = 10 * 60_000;
export const HEARTBEAT_TICK_MS = 60_000;
const CONTRACT_MIN_MAX_AGE_MS = 30 * 60_000;

export function heartbeatPath(contractOut: string): string {
  return join(dirname(contractOut), HEARTBEAT_FILE);
}

// Well inside one cadence for the default loop, and never shorter than two
// intervals for a slow one.
export function contractMaxAgeMs(intervalSeconds: number): number {
  return Math.max(CONTRACT_MIN_MAX_AGE_MS, 2 * intervalSeconds * 1000);
}

export function boardHealthy(input: {
  nowMs: number;
  contractMtimeMs: number | null;
  heartbeatMtimeMs: number | null;
  contractMaxAgeMs: number;
  resumeAtMs?: number;
}): boolean {
  // Without a contract there is nothing to serve yet: `web` waits on this.
  if (input.contractMtimeMs === null) return false;
  if (input.resumeAtMs !== undefined && input.nowMs >= input.resumeAtMs) {
    // The last heartbeat was a wait, not provider progress. Only a new
    // publication or a subsequent provider heartbeat can clear this stall.
    return input.contractMtimeMs >= input.resumeAtMs && input.nowMs - input.contractMtimeMs < input.contractMaxAgeMs;
  }
  if (input.nowMs - input.contractMtimeMs < input.contractMaxAgeMs) return true;
  return input.heartbeatMtimeMs !== null && input.nowMs - input.heartbeatMtimeMs < HEARTBEAT_MAX_AGE_MS;
}

// Refresh a wait on every live tick. Otherwise write only on a new successful
// provider response, never just because a wait ended.
export function startSyncHeartbeat(
  path: string,
  opts: { progressAt: () => number; tickMs?: number; onWrite?: () => void },
) {
  let written = 0;
  let resumeAt: string | null = null;
  const tick = () => {
    const at = opts.progressAt();
    const deadline = resumeAt ? Date.parse(resumeAt) : 0;
    const waiting = deadline > Date.now();
    // Responses received between the final waiting tick and reset still
    // belong to the pause. Do not replay them as progress after reset.
    if (!waiting && (at <= written || at < deadline)) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      const evidence = waiting ? { resume_at: resumeAt } : { last_provider_response_at: new Date(at).toISOString() };
      writeFileSync(tmp, `${JSON.stringify(evidence)}\n`);
      renameSync(tmp, path);
      written = at;
      opts.onWrite?.();
    } catch {
      // A failed write leaves the heartbeat stale; the healthcheck reports it.
    }
  };
  const timer = setInterval(tick, opts.tickMs ?? HEARTBEAT_TICK_MS);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
    setPause(until: string | null) {
      if (until === resumeAt) return;
      resumeAt = until;
      if (until) tick(); // Also cover short pauses and the first tick after restart.
    },
  };
}
