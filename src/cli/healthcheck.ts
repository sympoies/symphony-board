// Container healthcheck for the board daemon (see src/sync-heartbeat.ts):
// exits 0 for recent publication, provider progress or a live, unexpired pause.
// Reads the daemon's own CONTRACT_OUT and INTERVAL so it judges the same files
// and cadence the daemon uses.
import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { boardHealthy, contractMaxAgeMs, heartbeatPath } from "../sync-heartbeat.ts";

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

// The writer replaces the file atomically. Read the deadline and timestamp
// from the same inode, even when a tick races this probe.
function heartbeat(path: string) {
  try {
    const fd = openSync(path, "r");
    try {
      const heartbeatMtimeMs = fstatSync(fd).mtimeMs;
      const record = JSON.parse(readFileSync(fd, "utf8"));
      if (!("resume_at" in record)) return { heartbeatMtimeMs };
      const resumeAtMs = Date.parse(record.resume_at);
      if (Number.isFinite(resumeAtMs)) return { heartbeatMtimeMs, resumeAtMs };
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing or unreadable evidence cannot establish liveness.
  }
  return { heartbeatMtimeMs: null };
}

const contractOut = process.env.CONTRACT_OUT ?? "data/contract.json";
const intervalSeconds = Math.max(1, Number(process.env.INTERVAL ?? "120") || 120);
const healthy = boardHealthy({
  nowMs: Date.now(),
  contractMtimeMs: mtimeMs(contractOut),
  ...heartbeat(heartbeatPath(contractOut)),
  contractMaxAgeMs: contractMaxAgeMs(intervalSeconds),
});
process.exit(healthy ? 0 : 1);
