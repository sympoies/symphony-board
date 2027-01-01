// Board container health: the daemon is healthy while its last contract is
// recent, or while a long sweep keeps making provider progress (the sync
// heartbeat). A sweep that stops making progress turns unhealthy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, utimesSync, writeFileSync, statSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { boardHealthy, contractMaxAgeMs, heartbeatPath, startSyncHeartbeat } from "../src/sync-heartbeat.ts";
import { fetchWithTimeout, lastProviderResponseAt } from "../src/sources/http.ts";

const MIN = 60_000;
const NOW = Date.parse("2026-10-21T13:15:00.000Z");

test("a fresh contract is healthy whatever the heartbeat says", () => {
  assert.equal(boardHealthy({ nowMs: NOW, contractMtimeMs: NOW - 5 * MIN, heartbeatMtimeMs: null, contractMaxAgeMs: 30 * MIN }), true);
  assert.equal(boardHealthy({ nowMs: NOW, contractMtimeMs: NOW - 5 * MIN, heartbeatMtimeMs: NOW - 60 * MIN, contractMaxAgeMs: 30 * MIN }), true);
});

test("a stale contract is healthy while the sweep heartbeat is fresh", () => {
  assert.equal(boardHealthy({ nowMs: NOW, contractMtimeMs: NOW - 45 * MIN, heartbeatMtimeMs: NOW - 1 * MIN, contractMaxAgeMs: 30 * MIN }), true);
});

test("a stale contract with a stale heartbeat is unhealthy (a stalled sweep)", () => {
  assert.equal(boardHealthy({ nowMs: NOW, contractMtimeMs: NOW - 45 * MIN, heartbeatMtimeMs: NOW - 11 * MIN, contractMaxAgeMs: 30 * MIN }), false);
  assert.equal(boardHealthy({ nowMs: NOW, contractMtimeMs: NOW - 45 * MIN, heartbeatMtimeMs: null, contractMaxAgeMs: 30 * MIN }), false);
});

test("without any contract the heartbeat alone is not healthy", () => {
  // `web` waits for board health so it never serves before the first contract.
  assert.equal(boardHealthy({ nowMs: NOW, contractMtimeMs: null, heartbeatMtimeMs: NOW, contractMaxAgeMs: 30 * MIN }), false);
});

test("the contract bound is at least 30 minutes and twice the loop interval", () => {
  assert.equal(contractMaxAgeMs(120), 30 * MIN);
  assert.equal(contractMaxAgeMs(1800), 60 * MIN);
});

test("the heartbeat lives next to the contract", () => {
  assert.equal(heartbeatPath("data/contract.json"), join("data", "sync-progress.json"));
});

test("the heartbeat is rewritten only when provider progress advanced", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-heartbeat-"));
  const path = join(dir, "sync-progress.json");
  let progressAt = 0;
  const writes: number[] = [];
  const heartbeat = startSyncHeartbeat(path, {
    progressAt: () => progressAt,
    tickMs: 5,
    onWrite: () => writes.push(progressAt),
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(existsSync(path), false, "no provider progress yet: no heartbeat");
    progressAt = Date.now();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(existsSync(path), true);
    assert.deepEqual(writes, [progressAt], "one write per advance, not per tick");
  } finally {
    heartbeat.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function respondOnce(status: number): Promise<void> {
  const server = createServer((_req, res) => {
    res.statusCode = status;
    res.end(String(status));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const res = await fetchWithTimeout(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {}, 5_000);
    await res.text();
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test("only a successful provider response counts as progress", async () => {
  const before = Date.now();
  await respondOnce(200);
  const progressed = lastProviderResponseAt();
  assert.ok(progressed >= before);
  // A run whose every request fails (a rejected token, a gateway outage) is
  // not progressing: it must not keep the heartbeat, and so the board, fresh.
  await new Promise((r) => setTimeout(r, 5));
  await respondOnce(401);
  await respondOnce(502);
  assert.equal(lastProviderResponseAt(), progressed);
});

function runHealthcheck(env: Record<string, string>): Promise<number> {
  const script = fileURLToPath(new URL("../src/cli/healthcheck.ts", import.meta.url));
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", script],
      { env: { ...process.env, ...env } },
      (err) => resolve(err ? (typeof err.code === "number" ? err.code : 1) : 0),
    );
  });
}

test("the container healthcheck command applies the same decision to the files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-health-"));
  const contract = join(dir, "contract.json");
  const heartbeat = join(dir, "sync-progress.json");
  const ago = (m: number) => new Date(Date.now() - m * MIN);
  const env = { CONTRACT_OUT: contract, INTERVAL: "120" };
  try {
    assert.equal(await runHealthcheck(env), 1, "no contract yet");
    writeFileSync(contract, "{}");
    assert.equal(await runHealthcheck(env), 0, "fresh contract");
    utimesSync(contract, ago(45), ago(45));
    assert.equal(await runHealthcheck(env), 1, "stale contract, no heartbeat");
    assert.equal(await runHealthcheck({ ...env, INTERVAL: "1800" }), 0, "a slow loop widens the bound to 2 x INTERVAL");
    assert.equal(await runHealthcheck({ ...env, INTERVAL: "not-a-number" }), 1, "an invalid INTERVAL falls back to the default bound");
    writeFileSync(heartbeat, "{}");
    assert.equal(await runHealthcheck(env), 0, "stale contract, fresh heartbeat");
    utimesSync(heartbeat, ago(11), ago(11));
    assert.ok(statSync(heartbeat).mtimeMs < Date.now() - 10 * MIN);
    assert.equal(await runHealthcheck(env), 1, "stale contract, stale heartbeat");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only live pause evidence before reset can stand in for progress", () => {
  const pause = { nowMs: NOW, contractMtimeMs: NOW - 45 * MIN, contractMaxAgeMs: 30 * MIN,
    heartbeatMtimeMs: NOW - MIN, resumeAtMs: NOW + MIN };
  assert.equal(boardHealthy(pause), true);
  assert.equal(boardHealthy({ ...pause, contractMtimeMs: null }), false);
  assert.equal(boardHealthy({ ...pause, heartbeatMtimeMs: NOW - 11 * MIN }), false);
  assert.equal(boardHealthy({ ...pause, nowMs: pause.resumeAtMs }), false);
  assert.equal(boardHealthy({ ...pause, nowMs: NOW + 2 * MIN, contractMtimeMs: NOW }), false);
  assert.equal(boardHealthy({ ...pause, nowMs: NOW + 2 * MIN, contractMtimeMs: NOW + 2 * MIN }), true);
});

test("the health command follows live waiting, expiration and the first post-reset response", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sb-wait-"));
  const contract = join(dir, "contract.json");
  const path = heartbeatPath(contract);
  const env = { CONTRACT_OUT: contract, INTERVAL: "120" };
  const old = new Date(Date.now() - 45 * MIN);
  const reset = Date.now() + MIN;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: reset - MIN });
  let progress = 0;
  const heartbeat = startSyncHeartbeat(path, { progressAt: () => progress, tickMs: MIN / 2 });
  t.after(() => {
    heartbeat.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  heartbeat.setPause(new Date(reset).toISOString());
  assert.equal(await runHealthcheck(env), 1, "no contract");
  writeFileSync(contract, "{}");
  utimesSync(contract, old, old);
  assert.equal(await runHealthcheck(env), 0, "waiting after restart without provider responses");
  utimesSync(path, old, old);
  assert.equal(await runHealthcheck(env), 1, "dead daemon");
  t.mock.timers.tick(MIN / 2);
  assert.equal(await runHealthcheck(env), 0, "live timer refreshes the wait");
  progress = reset - 1;
  const before = statSync(path).ino;
  t.mock.timers.tick(MIN / 2);
  assert.equal(statSync(path).ino, before, "pre-reset progress cannot renew the wait");
  // The child uses the real wall clock.
  writeFileSync(path, JSON.stringify({ resume_at: old.toISOString() }));
  utimesSync(contract, new Date(old.getTime() - MIN), new Date(old.getTime() - MIN));
  assert.equal(await runHealthcheck(env), 1, "expired deadline despite recent file write");
  progress = reset + 1;
  t.mock.timers.tick(MIN / 2);
  assert.equal(await runHealthcheck(env), 0, "provider progress resumed");
});
