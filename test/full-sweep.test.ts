import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config.ts";
import { openConfiguredStore } from "../src/db/factory.ts";
import { item } from "./helpers/fake-source.ts";
import { runConfiguredSync } from "../src/sync-runner.ts";
import { resetAuthTokenSelectionStateForTests, type AuthToken } from "../src/sources/http.ts";
import { SyncController, runLoop } from "../src/cli/sync-daemon.ts";

const sourceId = "github:example.org";
const full = { mode: "full", dryRun: false, sourceId: null } as const;

test("full sweep leaves a reserve, commits other installations and resumes across incremental sync and restart", async t => {
  const start = Date.parse("2026-06-01T00:00:00Z");
  const reset = new Date(start + 3600_000).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const dir = mkdtempSync(join(tmpdir(), "sweep-"));
  t.after(() => {
    resetAuthTokenSelectionStateForTests();
    rmSync(dir, { recursive: true, force: true });
  });
  const cfg: AppConfig = {
    db_path: join(dir, "store.db"), github_full_sweep_reserve: 100,
    sources: [{ source_id: sourceId, host: "example.org", kind: "github", graphql_url: "https://example.org/graphql",
      token_env: "FIXTURE", projects: ["org/a", "org/equal", "org/wait", "org/b"], commit_files_per_sweep: 0 }],
  };
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(cfg));
  const reads: string[] = [];
  let incremental = false;
  const tokens = (path: string): AuthToken[] => [
    ...(path === "org/b" ? [{ env: "alias", value: "reserved", installationKey: "A", kind: "github_app" as const }] : []),
    { env: path, value: "fixture-" + path, kind: "github_app", installationKey: path === "org/b" ? "B" : "A",
      strategy: path === "org/equal" ? "failover" : "budget_aware" },
    { env: "PAT", value: "fallback", kind: "pat" },
  ];
  const deps = { authTokenResolver: {
    tokensForSource: async () => tokens("org/a"), resolveSourceTokens: async () => tokens("org/a"),
    tokensForProject: async (_: unknown, path: string) => tokens(path),
  } };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const token = new Headers(init.headers).get("authorization");
    assert.notEqual(token, "Bearer fallback");
    if (!incremental) assert.notEqual(token, "Bearer reserved", "mixed pools must skip a reserved alias");
    if (url.pathname !== "/graphql") {
      return Response.json(url.pathname.split("/").length === 4 ? { default_branch: "main" } : [],
        { headers: { "x-ratelimit-remaining": "5000", "x-ratelimit-reset": String(Date.parse(reset) / 1000) } });
    }
    const { query, variables: { name } } = JSON.parse(String(init.body));
    const issue = query.includes("issues(");
    if (issue) reads.push(name);
    const nodes = issue ? [{ id: name, number: 1, state: "OPEN", title: incremental ? "new" : name,
      createdAt: "2026-01-01T00:00:00Z", updatedAt: new Date().toISOString(), repository: { nameWithOwner: "org/" + name } }] : [];
    const conn = { nodes, pageInfo: { hasNextPage: false } };
    return Response.json({ data: { repository: { issues: conn, pullRequests: conn },
      rateLimit: { remaining: name === "equal" ? 99 : 100, resetAt: reset, cost: 1 } } });
  });
  const controller = new SyncController({ run: req => runConfiguredSync(cfg, req, null, deps) });
  await controller.runScheduled(true);
  assert.deepEqual(reads, ["a", "equal", "b"]);
  assert.equal(controller.current(), null);
  assert.equal(controller.lastRun(), null);
  const store = await openConfiguredStore(cfg);
  t.after(() => store.close());
  assert.ok(await store.acquireWriterLease());
  await store.releaseWriterLease();
  assert.equal(await store.getWatermark(sourceId), null);
  assert.equal(await store.hasFinishedFullRun(), false);
  assert.equal((await store.listLiveItems()).length, 3);
  const checkpoint = (await store.loadFullSweep())!;
  assert.doesNotMatch(checkpoint, /fixture-|fallback/);
  resetAuthTokenSelectionStateForTests();
  const again = await runConfiguredSync(cfg, full, null, deps);
  assert.equal(again.status, "paused");
  assert.equal(again.resumeAt, reset);
  assert.deepEqual(reads, ["a", "equal", "b"]);
  // Restart the scheduler with the opposite cadence decision at each tick.
  const tick = async (normallyFull: boolean) => {
    const stop = new AbortController();
    const restarted = new SyncController({ run: req => runConfiguredSync(cfg, req, null, deps) });
    await runLoop(restarted, { configPath: path, fullEvery: 5, intervalMs: 1000, signal: stop.signal,
      shouldRunFull: () => normallyFull, wait: async () => stop.abort() });
    return restarted.lastRun();
  };
  t.mock.timers.tick(60_000);
  reads.length = 0;
  incremental = true;
  const during = await tick(true);
  assert.equal(during?.mode, "incremental");
  assert.equal(during?.status, "ok");
  assert.deepEqual(reads, ["a", "equal", "wait", "b"]);
  const watermark = await store.getWatermark(sourceId);
  assert.equal(watermark, new Date().toISOString());
  incremental = false;
  reads.length = 0;
  resetAuthTokenSelectionStateForTests();
  t.mock.timers.tick(3540_000);
  const finished = await tick(false);
  assert.equal(finished?.mode, "full");
  assert.equal(finished?.status, "ok");
  assert.deepEqual(reads, ["wait"]);
  assert.equal(finished?.totals?.items, 4);
  const stale = await runConfiguredSync(cfg, { ...full, resumeId: JSON.parse(checkpoint).id }, null, deps);
  assert.equal(stale.status, "skipped");
  assert.deepEqual(reads, ["wait"]);
  assert.equal(await store.loadFullSweep(), null);
  assert.equal(await store.getWatermark(sourceId), watermark);
  assert.equal((await store.listLiveItems()).find(i => i.external_id === "a")?.title, "new");
  assert.equal((await store.overview(10)).sync_runs.filter(r => r.mode === "full").length, 1);
});

test("restart after a project commit keeps its data, refuses changed routing and defers edge cleanup", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sweep-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg: AppConfig = { db_path: join(dir, "store.db"), github_full_sweep_reserve: 50,
    sources: [{ source_id: sourceId, kind: "github", host: "example.org", graphql_url: "https://example.org/graphql",
      token_env: "FIXTURE", projects: ["org/one", "org/two"] }] };
  const store = await openConfiguredStore(cfg);
  t.after(() => store.close());
  await store.ensureSource({ sourceId, kind: "github", host: "example.org", displayName: null }, "2025-01-01T00:00:00Z");
  const edge = { type: "blocks", from: { sourceId, externalId: "x" }, to: { sourceId, externalId: "y" },
    fromState: null, toState: null, lifecycle: null, discoveredFrom: "neither" } as const;
  await store.upsertEdge(edge, "2025-01-01T00:00:00Z");
  const reads: string[] = [];
  const pool = async () => [{ env: "FIXTURE", value: "fixture" }];
  const deps = { authTokenResolver: { tokensForSource: pool, tokensForProject: pool, resolveSourceTokens: pool } };
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    if (new URL(input).pathname !== "/graphql") return Response.json(new URL(input).pathname.split("/").length === 4 ? { default_branch: "main" } : []);
    const { query, variables: { name } } = JSON.parse(String(init.body));
    if (query.includes("issues(")) reads.push(name);
    const conn = { nodes: [], pageInfo: { hasNextPage: false } };
    return Response.json({ data: { repository: { issues: conn, pullRequests: conn } } });
  });
  await assert.rejects(runConfiguredSync(cfg, full, null, { ...deps, betweenProjects: async () => {
    assert.ok(await store.acquireWriterLease());
    await store.releaseWriterLease();
    throw Error("power loss");
  } }), /power loss/);
  assert.deepEqual(reads, ["one"]);
  assert.equal((await store.listLiveEdges()).length, 1);
  assert.equal((await store.overview(10)).sync_runs.length, 0);
  const changed = { ...cfg, sources: [{ ...cfg.sources[0]!, projects: ["org/two"] }] };
  await assert.rejects(runConfiguredSync(changed, full, null, deps), /configuration changed/);
  assert.equal((await runConfiguredSync(cfg, full, null, deps)).status, "ok");
  assert.deepEqual(reads, ["one", "two"]);
  assert.equal((await store.listLiveEdges()).length, 0);
});

test("a failed activity read and a missing credential cannot commit project data or remove unseen items", async t => {
  const dir = mkdtempSync(join(tmpdir(), "sweep-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg: AppConfig = { db_path: join(dir, "store.db"), github_full_sweep_reserve: 100,
    sources: [{ source_id: sourceId, kind: "github", host: "example.org", graphql_url: "https://example.org/graphql",
      token_env: "FIXTURE", projects: ["org/failed", "org/missing"] }] };
  const store = await openConfiguredStore(cfg);
  t.after(() => store.close());
  const old = "2025-01-01T00:00:00Z";
  await store.ensureSource({ sourceId, kind: "github", host: "example.org", displayName: null }, old);
  for (const projectPath of ["org/failed", "org/missing"]) {
    await store.upsertItem(item(projectPath, { sourceId, projectPath }), "github/1", old);
  }
  const pool = async () => [{ env: "FIXTURE", value: "fixture" }];
  const authTokenResolver = { tokensForSource: pool, resolveSourceTokens: pool,
    tokensForProject: async (_: unknown, path: string) => path === "org/failed" ? pool() : [] };
  const reads: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    if (new URL(input).pathname !== "/graphql") return Response.json({}, { status: 403 });
    const { variables: { name } } = JSON.parse(String(init.body));
    reads.push(name);
    const conn = { nodes: [], pageInfo: { hasNextPage: false } };
    return Response.json({ data: { repository: { issues: conn, pullRequests: conn } } });
  });
  const result = await runConfiguredSync(cfg, full, null, { authTokenResolver });
  assert.deepEqual(reads, ["failed", "failed"]);
  assert.equal(result.status, "error");
  assert.match(result.sources[0]!.error!, /missing token/);
  assert.equal((await store.listLiveItems()).length, 2);
  assert.equal(await store.getWatermark(sourceId), null);
  assert.equal(await store.loadFullSweep(), null);
});
