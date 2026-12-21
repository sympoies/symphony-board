// Acceptance for the least-privilege live receiver. Boots the real servers on
// 127.0.0.1:0 (modeled on app-server.test.ts) and drives signed webhook
// deliveries, the SSE stream, the snapshot, and healthz. Network-free (loopback
// inbound only). The receiver is split into two listeners that share one queue:
// a public webhook listener (POST /webhooks/*) and a tailnet-only
// read listener (/api/live*). Asserts: enqueue-before-202-ack, dedupe + no
// redelivery rebroadcast, multi-event ordinals, ping, signature rejection, SSE
// framing + ?since replay + the reset/gap sentinel, listener isolation, a
// malformed Host header, the 4xx error branches, the project allowlist, the body
// cap, and the hard isolation invariant (no canonical store / token / config).
import { test } from "node:test";
import { buildListeners } from "./helpers/live-receiver.ts";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { startWebhookWorker, resolveLiveConfig } from "../src/cli/live-receiver.ts";
import { DeliveryQueue } from "../src/live/queue.ts";
import { openLiveStore, type LiveStore } from "../src/live/store.ts";
import { githubRoute, GithubWebhookProvider, GITHUB_SOURCE_ID } from "../src/live/github.ts";
import {
  createLiveReader,
  type ProviderRoute,
} from "../src/live/receiver.ts";
import { headerValue, type WebhookProvider } from "../src/live/provider.ts";
import type { LiveEvent, LiveEventInput } from "../src/live/types.ts";
import type { VerifyResult } from "../src/live/verify.ts";

const SECRET = "shhh-secret";

function listen(server: Server): Promise<string> {
  return new Promise((res) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      res(`http://127.0.0.1:${addr.port}`);
    });
  });
}
function close(server: Server): Promise<void> {
  return new Promise((res) => server.close(() => res()));
}
async function until(
  predicate: () => boolean | Promise<boolean>,
  attempts = 200,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not met in time");
}

interface Built {
  queue: DeliveryQueue;
  store: LiveStore;
  webhookServer: Server;
  readServer: Server;
  broadcaster: { closeAll(): void; readonly size: number };
}
function build(
  opts: {
    dbPath?: string;
    allowlist?: string[];
    maxBodyBytes?: number;
    replayLimit?: number;
    snapshotMaxBytes?: number;
    replayMaxBytes?: number;
    routes?: ProviderRoute[];
    actorProfiles?: { observe(event: LiveEvent, onUpdate?: (event: LiveEvent) => void): void };
  } = {},
): Built {
  const store = openLiveStore(opts.dbPath ?? ":memory:");
  const { webhookServer, readServer, broadcaster, queue } = buildListeners({
    store,
    routes: opts.routes ?? [
      {
        pathSegment: "github",
        provider: new GithubWebhookProvider(),
        sourceId: GITHUB_SOURCE_ID,
        secrets: [SECRET],
      },
    ],
    projectAllowlist: opts.allowlist,
    maxBodyBytes: opts.maxBodyBytes,
    replayLimit: opts.replayLimit,
    snapshotMaxBytes: opts.snapshotMaxBytes,
    replayMaxBytes: opts.replayMaxBytes,
    actorProfiles: opts.actorProfiles,
  });
  return { store, webhookServer, readServer, broadcaster, queue };
}
async function start(b: Built): Promise<{ hook: string; read: string }> {
  return { hook: await listen(b.webhookServer), read: await listen(b.readServer) };
}
async function stop(b: Built): Promise<void> {
  await close(b.webhookServer);
  await close(b.readServer);
  b.store.close();
}

function issuesOpened(num: number): Record<string, unknown> {
  return {
    action: "opened",
    issue: {
      number: num,
      node_id: `I_${num}`,
      title: `issue ${num}`,
      html_url: `https://github.com/sympoies/symphony-board/issues/${num}`,
      body: "body text",
      updated_at: "2026-06-20T08:00:00Z",
    },
    repository: {
      full_name: "sympoies/symphony-board",
      html_url: "https://github.com/sympoies/symphony-board",
    },
    sender: { login: "reporter", html_url: "https://github.com/reporter" },
  };
}

async function postDelivery(
  base: string,
  o: {
    event: string;
    delivery: string;
    payload: unknown;
    secret?: string;
    signed?: boolean;
    omitDelivery?: boolean;
    rawBody?: string;
  },
): Promise<Response> {
  const raw = o.rawBody ?? JSON.stringify(o.payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": o.event,
    "x-github-hook-id": "hook-1",
  };
  if (!o.omitDelivery) headers["x-github-delivery"] = o.delivery;
  if (o.signed ?? true) {
    headers["x-hub-signature-256"] =
      "sha256=" + createHmac("sha256", o.secret ?? SECRET).update(raw).digest("hex");
  }
  return fetch(`${base}/webhooks/github`, { method: "POST", headers, body: raw });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getJson(base: string, path: string): Promise<any> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: (await res.json()) as unknown };
}

function openSse(base: string, path: string, frames: string[]) {
  const url = new URL(path, base);
  const req = httpRequest(
    {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: { Accept: "text/event-stream" },
    },
    (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf("\n\n")) !== -1) {
          frames.push(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      });
    },
  );
  req.end();
  return req;
}

function dataSeqs(frames: string[]): number[] {
  return liveDataFrames(frames).map((f) => {
    const line = f.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse((line ?? "data: {}").slice(6)).seq as number;
  });
}

function dataEvents(frames: string[]): LiveEvent[] {
  return liveDataFrames(frames).map((f) => {
    const line = f.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse((line ?? "data: {}").slice(6)) as LiveEvent;
  });
}

function liveDataFrames(frames: string[]): string[] {
  return frames.filter((f) => {
    if (!f.includes("data:")) return false;
    const eventName = f.split("\n").find((l) => l.startsWith("event: "))?.slice(7);
    return eventName === "live" || eventName === "live-update";
  });
}

// Raw GET so a custom (possibly malformed) Host header can be set, which fetch
// will not permit. Resolves the status code, or 0 on a connection error.
function rawGet(
  base: string,
  path: string,
  headers: Record<string, string>,
): Promise<number> {
  const url = new URL(base);
  return new Promise((resolveStatus) => {
    const req = httpRequest(
      { hostname: url.hostname, port: url.port, path, method: "GET", headers },
      (res) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      },
    );
    req.on("error", () => resolveStatus(0));
    req.end();
  });
}

test("slow ingestion does not delay the 202 response", async () => {
  const provider = new GithubWebhookProvider();
  const adapt = provider.toLiveEvents.bind(provider);
  provider.toLiveEvents = (payload, ctx) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    return adapt(payload, ctx);
  };
  const b = build({
    routes: [{ pathSegment: "github", provider, sourceId: GITHUB_SOURCE_ID, secrets: [SECRET] }],
  });
  const { hook } = await start(b);
  // Measure when Node hands the response to the socket. The loopback client
  // shares the server's thread and can itself be stalled by the slow adapter.
  let elapsed = Infinity;
  b.webhookServer.once("request", (_req, res) => {
    const start = performance.now();
    res.once("finish", () => { elapsed = performance.now() - start; });
  });
  try {
    const response = await postDelivery(hook, {
      event: "issues", delivery: "slow", payload: issuesOpened(1),
    });
    assert.equal(response.status, 202);
    assert.ok(elapsed < 250, "202 must finish before slow ingestion completes");
    await until(() => b.store.maxSeq() === 1);
    assert.equal(b.store.recent(1)[0]?.event_id, "slow");
  } finally {
    await stop(b);
  }
});

test("a locked event writer cannot delay another delivery", async (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "live-intake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = resolve(dir, "live.db");
  const store = openLiveStore(dbPath);
  const queue = new DeliveryQueue(dbPath);
  const { readServer, onIngress } = createLiveReader({
    store, queue,
    routes: [githubRoute([])],
  });
  await listen(readServer);
  const cfg = resolveLiveConfig({ LIVE_DB_PATH: dbPath, WEBHOOK_GITHUB_SECRET: SECRET });
  const worker = startWebhookWorker({ ...cfg, webhookPort: 0 }, onIngress);
  const [ready] = await once(worker, "message");
  const hook = `http://${cfg.host}:${ready.port}`;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let acknowledgedDuringWrite = false;
  const append = store.append.bind(store);
  store.append = (input, ordinal) => {
    if (input.event_id === "first") {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      Atomics.wait(gate, 0, 1, 1500);
      acknowledgedDuringWrite = Atomics.load(gate, 0) === 2;
    }
    return append(input, ordinal);
  };
  const client = new Worker(new URL("./fixtures/live-client.ts", import.meta.url), {
    workerData: { hook, secret: SECRET, gate },
  });
  try {
    const [reply] = await once(client, "message");
    assert.equal(reply.first, 202);
    assert.equal(reply.second, 202);
    assert.ok(reply.elapsed < 750, "second 202 must arrive during first ingestion");
    await until(() => store.maxSeq() === 2);
    assert.ok(acknowledgedDuringWrite);
    assert.deepEqual(store.since(0).map(e => e.event_id), ["first", "second"]);
  } finally {
    await client.terminate();
    worker.postMessage("close");
    await once(worker, "exit");
    await close(readServer);
    queue.close();
    store.close();
  }
});

test("slow failures cannot starve later queued work", async () => {
  const b = build();
  const attempts: string[] = [];
  const append = b.store.append.bind(b.store);
  b.store.append = (input, ordinal) => {
    attempts.push(input.event_id);
    if (input.event_id !== "healthy" && attempts.length <= 2) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
      throw new Error("slow failure");
    }
    return append(input, ordinal);
  };
  for (const deliveryId of ["a", "b", "healthy"]) {
    b.queue.enqueue("github", {
      sourceId: GITHUB_SOURCE_ID, deliveryId, receivedAt: new Date().toISOString(),
      eventHeader: "issues",
    }, issuesOpened(1));
  }
  await start(b);
  try {
    await until(() => attempts.length >= 3);
    assert.equal(attempts[2], "healthy", "process later rows before retrying failures");
    assert.equal(b.store.since(0)[0]?.event_id, "healthy");
  } finally {
    await stop(b);
  }
});

test("a failed durable enqueue never returns 202", async () => {
  const b = build();
  b.queue.enqueue = () => { throw new Error("queue unavailable"); };
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "issues", delivery: "unavailable", payload: issuesOpened(1),
    });
    assert.equal(res.status, 500);
    assert.equal(b.store.maxSeq(), 0);
  } finally {
    await stop(b);
  }
});

test("a valid signed delivery is stored once and a redelivery is a no-op", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    const r1 = await postDelivery(hook, {
      event: "issues",
      delivery: "d-1",
      payload: issuesOpened(1),
    });
    assert.equal(r1.status, 202);
    await until(() => b.store.maxSeq() === 1);
    const r2 = await postDelivery(hook, {
      event: "issues",
      delivery: "d-1",
      payload: issuesOpened(1),
    });
    assert.equal(r2.status, 202);
    await until(() => !b.queue.nextDelivery());
    assert.equal(b.store.recent(100).length, 1, "redelivery stored nothing");
  } finally {
    await stop(b);
  }
});

test("a failed push stays queued once across restart with no partial rows", async (t) => {
  const dir = mkdtempSync(resolve(tmpdir(), "live-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = resolve(dir, "live.db");
  const b = build({ dbPath });
  const { hook } = await start(b);
  const append = b.store.append.bind(b.store);
  let failed = false;
  b.store.append = (input, ordinal) => {
    if (ordinal === 1) {
      failed = true;
      throw new Error("interrupted push");
    }
    return append(input, ordinal);
  };
  const delivery = {
    event: "push", delivery: "pending",
    payload: { commits: [{ id: "first" }, { id: "second" }], token: "sensitive" },
  };
  try {
    assert.equal((await postDelivery(hook, delivery)).status, 202);
    await until(() => failed);
    assert.equal((await postDelivery(hook, delivery)).status, 202);
    // The first job can retain its ID even if a second copy was enqueued.
    const probe = new DatabaseSync(dbPath + ".queue.db", { readOnly: true });
    try {
      const pending = probe.prepare(
        "SELECT count(*) AS copies FROM live_delivery WHERE source_id = ? AND delivery_id = ?",
      ).get(GITHUB_SOURCE_ID, delivery.delivery);
      assert.equal(pending?.copies, 1, "redelivery must leave exactly one pending copy");
    } finally {
      probe.close();
    }
    const queued = b.queue.nextDelivery()!;
    assert.equal(queued.ctx.deliveryId, "pending");
    assert.equal(queued.id, 1, "redelivery did not replace the deferred job");
    assert.doesNotMatch(JSON.stringify(queued), /sensitive/);
    assert.equal(b.store.maxSeq(), 0);
    const later = await postDelivery(hook, {
      event: "issues", delivery: "later", payload: issuesOpened(1),
    });
    assert.equal(later.status, 202);
    await until(() => b.store.maxSeq() === 1);
    assert.equal(b.store.recent(1)[0]?.event_id, "later");
  } finally {
    await stop(b);
  }

  const resumed = build({ dbPath });
  await start(resumed);
  try {
    await until(() => !resumed.queue.nextDelivery(), 500);
    assert.deepEqual(resumed.store.since(1).map(e => e.target?.external_id), ["first", "second"]);
  } finally {
    await stop(resumed);
  }
});

test("actor profile observation runs after a successful append without blocking the ack", async () => {
  let resolveObserved!: (event: LiveEvent) => void;
  const observed = new Promise<LiveEvent>((resolve) => {
    resolveObserved = resolve;
  });
  const b = build({
    actorProfiles: {
      observe(event) {
        resolveObserved(event);
      },
    },
  });
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-profile",
      payload: issuesOpened(1),
    });
    assert.equal(res.status, 202);
    const seen = await observed;
    assert.equal(seen.actor?.login, "reporter");
    assert.equal(b.store.recent(100).length, 1);
  } finally {
    await stop(b);
  }
});

test("actor profile observer failures never reject a webhook delivery", async () => {
  const b = build({
    actorProfiles: {
      observe() {
        throw new Error("profile lookup failed");
      },
    },
  });
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-profile-fail",
      payload: issuesOpened(1),
    });
    assert.equal(res.status, 202);
    await until(() => b.store.maxSeq() === 1);
    assert.equal(b.store.recent(100).length, 1);
  } finally {
    await stop(b);
  }
});

test("actor profile observer updates are broadcast as same-seq replacements", async () => {
  const b = build({
    actorProfiles: {
      observe(event, onUpdate) {
        setTimeout(() => {
          onUpdate?.({
            ...event,
            actor: {
              ...(event.actor ?? {}),
              login: event.actor?.login ?? null,
              avatar_url: "https://avatars.githubusercontent.com/u/1?v=4",
              profile_url: "https://github.com/reporter",
            },
          });
        }, 0);
      },
    },
  });
  const { hook, read } = await start(b);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live", frames);
  try {
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-profile-update",
      payload: issuesOpened(1),
    });
    assert.equal(res.status, 202);
    await until(() => dataEvents(frames).length >= 2);
    const events = dataEvents(frames);
    const eventFrames = liveDataFrames(frames);
    assert.equal(events[1]?.seq, events[0]?.seq);
    assert.equal(events[0]?.actor?.avatar_url ?? null, null);
    assert.equal(events[1]?.actor?.avatar_url, "https://avatars.githubusercontent.com/u/1?v=4");
    assert.match(eventFrames[1] ?? "", /^event: live-update/m);
    assert.doesNotMatch(eventFrames[1] ?? "", /^id:/m);
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("an invalid signature is rejected and stores nothing", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-bad",
      payload: issuesOpened(1),
      secret: "wrong-secret",
    });
    assert.equal(res.status, 401);
    assert.equal(b.store.recent(100).length, 0);
    const missing = await postDelivery(hook, {
      event: "issues",
      delivery: "d-bad2",
      payload: issuesOpened(1),
      signed: false,
    });
    assert.equal(missing.status, 401);
    assert.equal(b.queue.nextDelivery(), undefined);
    assert.equal(b.store.recent(100).length, 0);
  } finally {
    await stop(b);
  }
});

test("a ping is acked 200 and stores nothing", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "ping",
      delivery: "d-ping",
      payload: { zen: "Keep it logically awesome." },
    });
    assert.equal(res.status, 200);
    assert.equal(b.store.recent(100).length, 0);
  } finally {
    await stop(b);
  }
});

test("a verified body that is not JSON is rejected 400 invalid_json", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-nojson",
      payload: null,
      rawBody: "this is not json{",
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error?: string }).error, "invalid_json");
    assert.equal(b.store.recent(100).length, 0);
  } finally {
    await stop(b);
  }
});

test("a verified non-ping delivery without a delivery id is rejected 400", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "unused",
      payload: issuesOpened(1),
      omitDelivery: true,
    });
    assert.equal(res.status, 400);
    assert.equal(
      ((await res.json()) as { error?: string }).error,
      "missing_delivery_id",
    );
    assert.equal(b.store.recent(100).length, 0);
  } finally {
    await stop(b);
  }
});

test("an unknown provider path segment is rejected 404", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    const res = await fetch(`${hook}/webhooks/gitlab`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as { error?: string }).error, "unknown_provider");
  } finally {
    await stop(b);
  }
});

test("the snapshot returns recent events newest-first plus max_seq", async () => {
  const b = build();
  const { hook, read } = await start(b);
  try {
    await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
    await postDelivery(hook, { event: "issues", delivery: "d-2", payload: issuesOpened(2) });
    await until(() => b.store.maxSeq() === 2);
    const { status, body } = await getJson(read, "/api/live-snapshot?limit=10");
    assert.equal(status, 200);
    const snap = body as { schema: string; events: { seq: number }[]; max_seq: number };
    assert.equal(snap.schema, "live-snapshot/1");
    assert.equal(snap.max_seq, 2);
    assert.deepEqual(snap.events.map((e) => e.seq), [2, 1]);
  } finally {
    await stop(b);
  }
});

test("the snapshot since cursor returns only newer recent events", async () => {
  const b = build();
  const { hook, read } = await start(b);
  try {
    await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
    await postDelivery(hook, { event: "issues", delivery: "d-2", payload: issuesOpened(2) });
    await postDelivery(hook, { event: "issues", delivery: "d-3", payload: issuesOpened(3) });

    await until(() => b.store.maxSeq() === 3);
    const newer = await getJson(read, "/api/live-snapshot?limit=10&since=1");
    assert.equal(newer.status, 200);
    assert.deepEqual(
      (newer.body as { events: { seq: number }[] }).events.map((e) => e.seq),
      [3, 2],
    );

    const caughtUp = await getJson(read, "/api/live-snapshot?limit=10&since=3");
    assert.equal(caughtUp.status, 200);
    assert.deepEqual(
      (caughtUp.body as { events: { seq: number }[] }).events.map((e) => e.seq),
      [],
    );

    const stale = await getJson(read, "/api/live-snapshot?limit=10&since=99");
    assert.equal(stale.status, 200);
    assert.deepEqual(
      (stale.body as { events: { seq: number }[] }).events.map((e) => e.seq),
      [3, 2, 1],
    );
  } finally {
    await stop(b);
  }
});

test("healthz returns 200 on both listeners", async () => {
  const b = build();
  const { hook, read } = await start(b);
  try {
    assert.equal((await fetch(`${read}/healthz`)).status, 200);
    assert.equal((await fetch(`${hook}/healthz`)).status, 200);
  } finally {
    await stop(b);
  }
});

test("the listeners are isolated: reads are 404 on the webhook port and vice versa", async () => {
  const b = build();
  const { hook, read } = await start(b);
  try {
    // The public webhook listener exposes no read routes.
    assert.equal((await fetch(`${hook}/api/live-snapshot`)).status, 404);
    assert.equal((await fetch(`${hook}/api/live`)).status, 404);
    // The read listener accepts no webhook POSTs.
    const wh = await fetch(`${read}/webhooks/github`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(wh.status, 404);
  } finally {
    await stop(b);
  }
});

test("a malformed Host header does not crash the receiver (#316 item 1)", async () => {
  const b = build();
  const { read } = await start(b);
  try {
    const status = await rawGet(read, "/healthz", { Host: "::::bad::::" });
    assert.equal(status, 200, "fixed parse base ignores a syntactically bad Host");
  } finally {
    await stop(b);
  }
});

test("an oversized body is rejected with 413 before verification", async () => {
  const b = build({ maxBodyBytes: 64 });
  const { hook } = await start(b);
  try {
    const big = { action: "opened", filler: "x".repeat(500) };
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-big",
      payload: big,
    });
    assert.equal(res.status, 413);
    assert.equal(b.store.recent(100).length, 0);
  } finally {
    await stop(b);
  }
});

test("SSE streams a broadcast after connect and frames are exactly id:-tagged", async () => {
  const b = build();
  const { hook, read } = await start(b);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live", frames);
  try {
    await until(() => frames.some((f) => f.includes("retry")));
    const res = await postDelivery(hook, {
      event: "issues",
      delivery: "d-1",
      payload: issuesOpened(1),
    });
    assert.equal(res.status, 202);
    await until(() => frames.some((f) => f.includes("data:")));
    const dataFrame = frames.find((f) => f.includes("data:")) ?? "";
    // Tight match: `includes("id: 1")` would also accept `id: 10`.
    assert.match(dataFrame, /(^|\n)id: 1\n/, "frame carries the exact id: <seq>");
    assert.ok(dataFrame.includes("event: live"));
    assert.deepEqual(dataSeqs(frames), [1]);
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("a redelivery is not rebroadcast to live SSE subscribers", async () => {
  const b = build();
  const { hook, read } = await start(b);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live", frames);
  try {
    await until(() => frames.some((f) => f.includes("retry")));
    await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
    await until(() => dataSeqs(frames).length === 1);
    // Same delivery id again: appends nothing new, so nothing is rebroadcast.
    await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(dataSeqs(frames), [1], "redelivery produced no new frame");
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("a multi-event delivery appends each event with its own ordinal and seq", async () => {
  // A provider that yields two events for one delivery exercises the ordinal
  // path (GitHub adapts 1:1; GitLab push fan-out is the real multi-event case).
  const provider: WebhookProvider = {
    id: "github",
    eventHeaderName: "x-test-event",
    hookIdHeaderName: null,
    verify(): VerifyResult {
      return { ok: true };
    },
    deliveryId(headers: IncomingHttpHeaders): string | null {
      return headerValue(headers, "x-test-delivery");
    },
    isControlEvent(): boolean {
      return false;
    },
    projectPath: () => null,
    toLiveEvents(): LiveEventInput[] {
      const mk = (n: number): LiveEventInput => ({
        event_id: "multi-1",
        source_id: GITHUB_SOURCE_ID,
        provider: "github",
        received_at: "2026-06-20T00:00:00Z",
        event_type: "push",
        category: "push",
        title: `commit ${n}`,
        delivery: {
          delivery_id: "multi-1",
          event_header: "push",
          signature_status: "verified",
        },
      });
      return [mk(1), mk(2)];
    },
  };
  const b = build({
    routes: [
      { pathSegment: "test", provider, sourceId: GITHUB_SOURCE_ID, secrets: [] },
    ],
  });
  const { hook } = await start(b);
  try {
    const res = await fetch(`${hook}/webhooks/test`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-delivery": "multi-1" },
      body: "{}",
    });
    assert.equal(res.status, 202);
    await until(() => b.store.maxSeq() === 2);
    const rows = b.store.recent(100);
    assert.equal(rows.length, 2, "both ordinals stored");
    assert.deepEqual(
      rows.map((r) => r.seq).sort((a, c) => a - c),
      [1, 2],
    );
    // A redelivery of the same multi-event delivery is fully deduped.
    await fetch(`${hook}/webhooks/test`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-delivery": "multi-1" },
      body: "{}",
    });
    await until(() => !b.queue.nextDelivery());
    assert.equal(b.store.recent(100).length, 2, "redelivery added nothing");
  } finally {
    await stop(b);
  }
});

test("SSE ?since replays only events after the cursor", async () => {
  const b = build();
  const { hook, read } = await start(b);
  await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
  await postDelivery(hook, { event: "issues", delivery: "d-2", payload: issuesOpened(2) });
  await until(() => b.store.maxSeq() === 2);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live?since=1", frames);
  try {
    await until(() => frames.some((f) => f.includes("data:")));
    assert.deepEqual(dataSeqs(frames), [2]);
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("SSE emits a reset sentinel when the cursor is ahead of the store", async () => {
  const b = build();
  const { hook, read } = await start(b);
  await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
  await until(() => b.store.maxSeq() === 1);
  const frames: string[] = [];
  // Cursor 99 is far ahead of max_seq 1 (restart / heavy prune below cursor).
  const sse = openSse(read, "/api/live?since=99", frames);
  try {
    await until(() => frames.some((f) => f.includes("event: reset")));
    const reset = frames.find((f) => f.includes("event: reset")) ?? "";
    assert.match(reset, /(^|\n)id: 1\n/, "reset carries the current head as the SSE id");
    const data = JSON.parse(
      (reset.split("\n").find((l) => l.startsWith("data: ")) ?? "data: {}").slice(6),
    );
    assert.equal(data.reason, "stale_cursor");
    assert.equal(data.max_seq, 1);
    assert.deepEqual(dataSeqs(frames), [], "no stale replay alongside a reset");
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("SSE emits a gap reset when the backlog exceeds the replay limit", async () => {
  const b = build({ replayLimit: 2 });
  const { hook, read } = await start(b);
  for (let i = 1; i <= 5; i++) {
    await postDelivery(hook, { event: "issues", delivery: `d-${i}`, payload: issuesOpened(i) });
  }
  await until(() => b.store.maxSeq() === 5);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live?since=0", frames);
  try {
    await until(() => frames.some((f) => f.includes("event: reset")));
    const reset = frames.find((f) => f.includes("event: reset")) ?? "";
    assert.match(reset, /(^|\n)id: 5\n/, "reset carries the current head as the SSE id");
    const data = JSON.parse(
      (reset.split("\n").find((l) => l.startsWith("data: ")) ?? "data: {}").slice(6),
    );
    assert.equal(data.reason, "gap");
    assert.equal(data.max_seq, 5);
    assert.deepEqual(dataSeqs(frames), [], "gap signalled instead of a partial replay");
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("SSE emits a gap reset when the cursor predates the retained floor", async () => {
  const b = build({ replayLimit: 10 });
  const { hook, read } = await start(b);
  for (let i = 1; i <= 8; i++) {
    await postDelivery(hook, { event: "issues", delivery: `d-${i}`, payload: issuesOpened(i) });
  }
  await until(() => b.store.maxSeq() === 8);
  // Keep seq 5..8. A client resuming from seq 2 is below the retained floor:
  // replaying 5..8 would silently skip 3..4, so the receiver must reset.
  b.store.prune(3650, 4, new Date("2026-06-21T00:00:00Z"));
  const frames: string[] = [];
  const sse = openSse(read, "/api/live?since=2", frames);
  try {
    await until(() => frames.some((f) => f.includes("event: reset")));
    const reset = frames.find((f) => f.includes("event: reset")) ?? "";
    assert.match(reset, /(^|\n)id: 8\n/, "reset carries the current head as the SSE id");
    const data = JSON.parse(
      (reset.split("\n").find((l) => l.startsWith("data: ")) ?? "data: {}").slice(6),
    );
    assert.equal(data.reason, "gap");
    assert.equal(data.max_seq, 8);
    assert.deepEqual(dataSeqs(frames), [], "no non-contiguous replay alongside a reset");
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("the project allowlist drops out-of-scope org repos", async () => {
  const b = build({ allowlist: ["sympoies/symphony-board"] });
  const { hook } = await start(b);
  try {
    const otherRepo = issuesOpened(9);
    (otherRepo.repository as Record<string, unknown>).full_name = "sympoies/unrelated";
    const dropped = await postDelivery(hook, {
      event: "issues",
      delivery: "d-other",
      payload: otherRepo,
    });
    assert.equal(dropped.status, 204);
    assert.equal(b.queue.nextDelivery(), undefined);
    assert.equal(b.store.recent(100).length, 0, "out-of-scope repo not stored");
    const kept = await postDelivery(hook, {
      event: "issues",
      delivery: "d-mine",
      payload: issuesOpened(1),
    });
    assert.equal(kept.status, 202);
    await until(() => b.store.maxSeq() === 1);
    assert.equal(b.store.recent(100).length, 1);
  } finally {
    await stop(b);
  }
});

test("the webhook secret never lands in a stored event", async () => {
  const b = build();
  const { hook } = await start(b);
  try {
    await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
    await until(() => b.store.maxSeq() === 1);
    const dump = JSON.stringify(b.store.recent(100));
    assert.equal(dump.includes(SECRET), false);
  } finally {
    await stop(b);
  }
});

test("the webhook listener bounds ingress; the read listener disables the request timeout for SSE", () => {
  const b = build();
  try {
    // Public webhook ingress is bounded (flood control); long-lived SSE reads are
    // not cut by a per-request timeout.
    assert.equal(b.webhookServer.requestTimeout, 30_000);
    assert.equal(b.webhookServer.headersTimeout, 15_000);
    assert.equal(b.webhookServer.maxConnections, 256);
    assert.equal(
      b.readServer.requestTimeout,
      0,
      "an SSE stream must not be killed by a request timeout",
    );
  } finally {
    b.queue.close();
    b.store.close();
  }
});

test("a new delivery is broadcast from memory identical to its stored row, hook_id threaded", async () => {
  const b = build();
  const { hook, read } = await start(b);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live", frames);
  try {
    await until(() => frames.some((f) => f.includes("retry")));
    await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
    await until(() => dataSeqs(frames).length === 1);
    const frame = frames.find((f) => f.includes("event: live")) ?? "";
    const line = frame.split("\n").find((l) => l.startsWith("data: ")) ?? "data: {}";
    const broadcast = JSON.parse(line.slice(6));
    const stored = b.store.recent(1)[0];
    assert.ok(stored);
    // Broadcast-from-memory parity: the SSE frame is the exact stored row (would
    // break if the receiver reverted to a divergent re-query), and the hook id
    // header is threaded into the persisted delivery.
    assert.deepEqual(broadcast, stored);
    assert.equal(broadcast.delivery.hook_id, "hook-1");
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("live events keep streaming on the same connection after a reset sentinel", async () => {
  const b = build();
  const { hook, read } = await start(b);
  await postDelivery(hook, { event: "issues", delivery: "d-1", payload: issuesOpened(1) });
  await until(() => b.store.maxSeq() === 1);
  const frames: string[] = [];
  // A stale cursor triggers a reset; the server then keeps streaming on the same
  // connection from its head.
  const sse = openSse(read, "/api/live?since=99", frames);
  try {
    await until(() => frames.some((f) => f.includes("event: reset")));
    await postDelivery(hook, { event: "issues", delivery: "d-2", payload: issuesOpened(2) });
    await until(() => dataSeqs(frames).includes(2));
    assert.ok(
      dataSeqs(frames).includes(2),
      "an event appended after the reset is delivered on the same connection",
    );
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("a backlog exactly at the replay limit replays in full without a reset", async () => {
  const b = build({ replayLimit: 3 });
  const { hook, read } = await start(b);
  for (let i = 1; i <= 3; i++) {
    await postDelivery(hook, { event: "issues", delivery: `d-${i}`, payload: issuesOpened(i) });
  }
  await until(() => b.store.maxSeq() === 3);
  const frames: string[] = [];
  const sse = openSse(read, "/api/live?since=0", frames); // 3 backlog rows == replayLimit
  try {
    await until(() => dataSeqs(frames).length === 3);
    assert.deepEqual(dataSeqs(frames), [1, 2, 3], "exactly-at-limit backlog replays in full");
    assert.ok(
      !frames.some((f) => f.includes("event: reset")),
      "no gap reset at the boundary",
    );
  } finally {
    sse.destroy();
    await stop(b);
  }
});

test("the receiver imports no canonical store, token, or config", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const files = [
    "src/live/receiver.ts",
    "src/live/webhook-worker.ts",
    "src/live/queue.ts",
    "src/live/broadcaster.ts",
    "src/cli/live-receiver.ts",
  ];
  for (const f of files) {
    const src = readFileSync(resolve(root, f), "utf8");
    assert.ok(!/from\s+["'][^"']*db\/store/.test(src), `${f} imports the canonical store`);
    assert.ok(
      !/from\s+["'][^"']*db\/(sqlite|postgres|factory)/.test(src),
      `${f} imports a canonical driver`,
    );
    assert.ok(
      !/openConfiguredStore/.test(src),
      `${f} opens the canonical store`,
    );
    assert.ok(
      !/acquireWriterLease|releaseWriterLease/.test(src),
      `${f} touches the canonical writer lease`,
    );
    assert.ok(!/_TOKEN/.test(src), `${f} references a provider token`);
    assert.ok(!/loadConfig|sources\.json/.test(src), `${f} loads provider config`);
  }
});

// Append `n` rows whose raw payload is ~`rawBytes` bytes each (row i has seq i),
// straight into the store: the memory-bound reads (#851) are about row weight.
function seedHeavyRows(store: LiveStore, n: number, rawBytes: number): void {
  for (let i = 1; i <= n; i++) {
    store.append({
      event_id: `heavy-${i}`,
      source_id: GITHUB_SOURCE_ID,
      provider: "github",
      received_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      event_type: "issues",
      action: "opened",
      category: "issue",
      title: `heavy ${i}`,
      delivery: { delivery_id: `heavy-${i}`, event_header: "issues", signature_status: "verified" },
      raw: { pad: "x".repeat(rawBytes) },
    });
  }
}

interface SnapshotBody {
  events: { seq: number }[];
  max_seq: number;
  truncated?: boolean;
  next_before?: number | null;
}

test("a byte-capped snapshot says it is truncated and pages older rows via next_before (#851)", async () => {
  const b = build({ snapshotMaxBytes: 25_000 });
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 5, 10_000);
    const first = (await getJson(read, "/api/live-snapshot?limit=10")).body as SnapshotBody;
    assert.deepEqual(first.events.map((e) => e.seq), [5, 4], "newest rows within the byte budget");
    assert.equal(first.truncated, true);
    assert.equal(first.next_before, 4, "continue strictly older than the oldest returned row");
    assert.equal(first.max_seq, 5);

    const second = (await getJson(read, "/api/live-snapshot?limit=10&before=4")).body as SnapshotBody;
    assert.deepEqual(second.events.map((e) => e.seq), [3, 2]);
    assert.equal(second.truncated, true);
    assert.equal(second.next_before, 2);

    const last = (await getJson(read, "/api/live-snapshot?limit=10&before=2")).body as SnapshotBody;
    assert.deepEqual(last.events.map((e) => e.seq), [1]);
    assert.equal(last.truncated, false);
    assert.equal(last.next_before, null);
  } finally {
    await stop(b);
  }
});

test("a byte-capped since delta stays newest-first and signals truncation so a stale cursor cannot loop silently", async () => {
  const b = build({ snapshotMaxBytes: 25_000 });
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 6, 10_000);
    const delta = (await getJson(read, "/api/live-snapshot?limit=10&since=1")).body as SnapshotBody;
    assert.deepEqual(delta.events.map((e) => e.seq), [6, 5]);
    assert.equal(delta.truncated, true);
    assert.equal(delta.next_before, 5);

    const older = (await getJson(read, "/api/live-snapshot?limit=10&since=1&before=5")).body as SnapshotBody;
    assert.deepEqual(older.events.map((e) => e.seq), [4, 3]);
    assert.equal(older.truncated, true);
    assert.equal(older.next_before, 3);

    const tail = (await getJson(read, "/api/live-snapshot?limit=10&since=1&before=3")).body as SnapshotBody;
    assert.deepEqual(tail.events.map((e) => e.seq), [2], "stops at the since cursor");
    assert.equal(tail.truncated, false);
  } finally {
    await stop(b);
  }
});

test("a snapshot always returns at least one row even when it alone exceeds the byte budget", async () => {
  const b = build({ snapshotMaxBytes: 1_000 });
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 3, 10_000);
    const snap = (await getJson(read, "/api/live-snapshot?limit=10")).body as SnapshotBody;
    assert.deepEqual(snap.events.map((e) => e.seq), [3], "progress is guaranteed");
    assert.equal(snap.truncated, true);
    assert.equal(snap.next_before, 3);
  } finally {
    await stop(b);
  }
});

test("a snapshot cut by the row limit is also reported truncated; a complete one is not", async () => {
  const b = build();
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 3, 10);
    const cut = (await getJson(read, "/api/live-snapshot?limit=2")).body as SnapshotBody;
    assert.deepEqual(cut.events.map((e) => e.seq), [3, 2]);
    assert.equal(cut.truncated, true);
    assert.equal(cut.next_before, 2);
    const all = (await getJson(read, "/api/live-snapshot?limit=3")).body as SnapshotBody;
    assert.equal(all.events.length, 3);
    assert.equal(all.truncated, false);
    assert.equal(all.next_before, null);
  } finally {
    await stop(b);
  }
});

test("live-status reads only the newest received_at, never a full row with its raw payload (#851)", async () => {
  const b = build();
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 2, 10);
    b.store.recent = () => {
      throw new Error("live-status must not load full rows");
    };
    const { status, body } = await getJson(read, "/api/live-status");
    assert.equal(status, 200);
    assert.equal(
      (body as { latest_event_received_at: string | null }).latest_event_received_at,
      "2026-01-01T00:00:02.000Z",
    );
  } finally {
    await stop(b);
  }
});

test("SSE replay larger than the byte budget sends a prefix and closes so the client resumes by Last-Event-ID (#851)", async () => {
  const b = build({ replayMaxBytes: 25_000 });
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 5, 10_000);
    const seen: number[] = [];
    let cursor = 0;
    // Each byte-cut replay ends the response (text() resolves) with a bounded
    // in-order prefix, not a gap reset; the client resumes from the last id.
    for (let round = 0; round < 2; round++) {
      // Reconnect the way EventSource does: the ORIGINAL stale ?since URL plus the
      // Last-Event-ID header, which must win over the query cursor.
      const res = await fetch(`${read}/api/live?since=0`, {
        headers: cursor > 0 ? { "last-event-id": String(cursor) } : {},
        signal: AbortSignal.timeout(3000),
      });
      const frames = (await res.text()).split("\n\n").filter(Boolean);
      assert.ok(!frames.some((f) => f.includes("event: reset")), "a byte-cut replay is not a gap reset");
      const seqs = dataSeqs(frames);
      assert.equal(seqs.length, 2, "prefix bounded by the byte budget");
      seen.push(...seqs);
      cursor = seqs[seqs.length - 1]!;
    }
    // The remaining backlog fits the budget, so it replays in full and the
    // stream stays open for live events.
    const frames: string[] = [];
    const sse = openSse(read, `/api/live?since=${cursor}`, frames);
    try {
      await until(() => dataSeqs(frames).length === 1);
      seen.push(...dataSeqs(frames));
    } finally {
      sse.destroy();
    }
    assert.deepEqual(seen, [1, 2, 3, 4, 5], "lossless, in order, across reconnects");
  } finally {
    await stop(b);
  }
});

test("a response error during a byte-cut SSE replay is logged and evicted, not unhandled (#851)", async () => {
  const b = build({ replayMaxBytes: 25_000 });
  const { read } = await start(b);
  try {
    seedHeavyRows(b.store, 5, 10_000);
    let listeners = -1;
    let escaped: unknown = null;
    // The same asynchronous response 'error' a reset socket raises after the
    // handler returned (ERR_STREAM_WRITE_AFTER_END / ECONNRESET). Without a
    // registered listener node throws it as an uncaught exception.
    b.readServer.prependListener("request", (req, res) => {
      if (!(req.url ?? "").startsWith("/api/live?")) return;
      setImmediate(() => {
        listeners = res.listenerCount("error");
        try {
          res.emit("error", new Error("socket reset"));
        } catch (err) {
          escaped = err;
        }
      });
    });
    const res = await fetch(`${read}/api/live?since=0`, { signal: AbortSignal.timeout(3000) });
    const frames = (await res.text()).split("\n\n").filter(Boolean);
    assert.equal(dataSeqs(frames).length, 2, "the byte-cut prefix was still sent");
    await until(() => listeners !== -1);
    assert.equal(escaped, null, "response error did not escape as unhandled");
    assert.ok(listeners >= 1, "response error listener stays registered");
    assert.equal(b.broadcaster.size, 0, "transient subscriber is removed");
  } finally {
    await stop(b);
  }
});
