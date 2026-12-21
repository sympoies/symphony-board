// The Live service runs public intake independently of ingestion and reads:
// no canonical store handle, no provider token, no config mount. Webhook intake
// verifies over the raw bytes and queues a scrubbed delivery before 202. The
// consumer resumes pending work on startup and broadcasts only new rows.
//
// Defense-in-depth (#313): the receiver is served on TWO listeners that share
// a durable queue but expose disjoint routes:
//   - webhookServer: POST /webhooks/<provider> (+ /healthz). The ONLY public
//     surface — deployment-owned public ingress targets this listener's loopback
//     port directly, so even exposing the whole listener port cannot reach the
//     event stream, and no path rewrite is needed.
//   - readServer: GET /api/live (SSE) + /api/live-snapshot + /api/live-status
//     (+ /healthz). The private reads, proxied by the web sidecar over the
//     compose network.
// Neither listener serves the other's routes (a webhook POST to readServer or an
// /api/live GET to webhookServer is a 404), so the public/tailnet split is
// enforced in-app, not only by out-of-repo ingress config.
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { log } from "../log.ts";
import { sendJsonMaybeGzip } from "../server/http.ts";
import type { DeliveryQueue } from "./queue.ts";
import type { LiveStore } from "./store.ts";
import type { LiveEvent } from "./types.ts";
import type { ActorProfileObserver } from "./actor-profiles.ts";
import { headerValue, type AdaptCtx, type WebhookProvider } from "./provider.ts";
import {
  BodyTimeoutError,
  BodyTooLargeError,
  DEFAULT_MAX_BODY_BYTES,
  readBodyBytes,
} from "./http-body.ts";
import { Broadcaster, DEFAULT_MAX_CONNECTIONS } from "./broadcaster.ts";
import { WebhookStats, WEBHOOK_STATS_WINDOW_SECONDS } from "./webhook-stats.ts";

export interface ProviderRoute {
  // Path segment under /webhooks (e.g. "github" -> POST /webhooks/github).
  pathSegment: string;
  provider: WebhookProvider;
  // Canonical source vocabulary, e.g. "github:github.com".
  sourceId: string;
  // Accepted secrets (current + previous) for rotation. Empty => reject all.
  secrets: readonly string[];
}

interface RouteOptions {
  queue: DeliveryQueue;
  routes: ProviderRoute[];
  // Optional owner/repo allowlist. Empty/absent => accept all (an org webhook
  // fans in every repo; an allowlist drops out-of-scope ones before persist).
  projectAllowlist?: readonly string[];
  headersTimeoutMs?: number;
}

export interface WebhookOptions extends RouteOptions {
  maxBodyBytes?: number;
  // Idle read timeout for the request body (ms); defaults to readBodyBytes'.
  bodyTimeoutMs?: number;
  // Public webhook listener abuse controls. An unauthenticated POST flood on the
  // public ingress must not be able to hold sockets open or exhaust the process.
  webhookRequestTimeoutMs?: number;
  maxWebhookConnections?: number;
}

export interface ReaderOptions extends RouteOptions {
  store: LiveStore;
  // SSE connection cap (enforced via broadcaster.hasCapacity -> 503).
  maxConnections?: number;
  snapshotLimit?: number;
  maxSnapshotLimit?: number;
  // SSE resume replay bound; beyond it a `reset` re-snapshot is signalled.
  replayLimit?: number;
  // Byte budgets for the memory-bound reads (#851). A snapshot page and an SSE
  // replay each stop at the row limit OR this many bytes of stored row data
  // (always at least one row), because rows carry raw provider payloads.
  snapshotMaxBytes?: number;
  replayMaxBytes?: number;
  actorProfiles?: ActorProfileObserver;
  // Clock for /api/live-status (ms since epoch); tests inject a fixed clock.
  now?: () => number;
}

export type IngressNotice =
  | { type: "queued" }
  | { type: "response"; status: number; providerDelivery: boolean };

const DEFAULT_SNAPSHOT_LIMIT = 200;
const DEFAULT_MAX_SNAPSHOT_LIMIT = 1000;
// SSE resume replay bound. Beyond this many backlog rows we re-snapshot via a
// `reset` sentinel instead of a partial replay that would drop the gap's middle.
const REPLAY_LIMIT = 1000;
// A snapshot page is built, serialized and gzipped in memory (several copies of
// the row bytes), so it is capped well below the 256 MiB container budget.
const DEFAULT_SNAPSHOT_MAX_BYTES = 8 * 1024 * 1024;
// An SSE replay is written synchronously into the subscriber's socket buffer,
// which the broadcaster evicts past MAX_SUBSCRIBER_BUFFER_BYTES (4 MiB); keep a
// replay prefix comfortably inside it (frames are re-serialized JSON).
const DEFAULT_REPLAY_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_WEBHOOK_CONNECTIONS = 256;
// Path parsing never needs the client-supplied Host header; a fixed base means a
// syntactically invalid `Host:` can never throw out of the request listener and
// take the (public) receiver down. Only pathname/searchParams are read.
const LOCAL_BASE = "http://localhost";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body) + "\n");
}

export function createWebhookServer(
  opts: WebhookOptions,
  notify: (notice: IngressNotice) => void,
): Server {
  const routes = new Map(opts.routes.map((r) => [r.pathSegment, r]));
  const allowlist = new Set((opts.projectAllowlist ?? []).filter(Boolean));
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  async function handleWebhook(
    req: IncomingMessage,
    res: ServerResponse,
    route: ProviderRoute,
  ): Promise<void> {
    let rawBody: Buffer;
    try {
      rawBody = await readBodyBytes(req, maxBodyBytes, opts.bodyTimeoutMs);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { error: "payload_too_large" });
      } else if (err instanceof BodyTimeoutError) {
        sendJson(res, 408, { error: "request_timeout" });
      } else {
        sendJson(res, 400, { error: "bad_request" });
      }
      return;
    }

    // Verify over the raw bytes BEFORE any parse. No permissive fallback.
    const verdict = route.provider.verify(rawBody, req.headers, route.secrets);
    if (!verdict.ok) {
      sendJson(res, 401, { error: "invalid_signature" });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return;
    }

    if (route.provider.isControlEvent(req.headers, parsed)) {
      sendJson(res, 200, { ok: true });
      return;
    }

    const deliveryId = route.provider.deliveryId(req.headers);
    if (deliveryId === null) {
      sendJson(res, 400, { error: "missing_delivery_id" });
      return;
    }

    const ctx: AdaptCtx = {
      sourceId: route.sourceId,
      deliveryId,
      receivedAt: new Date().toISOString(),
      eventHeader: headerValue(req.headers, route.provider.eventHeaderName) ?? "",
      hookId: route.provider.hookIdHeaderName
        ? headerValue(req.headers, route.provider.hookIdHeaderName)
        : null,
    };

    if (allowlist.size) {
      const project = route.provider.projectPath(parsed);
      if (!project || !allowlist.has(project)) {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    opts.queue.enqueue(route.pathSegment, ctx, parsed);
    sendJson(res, 202, { ok: true });
    notify({ type: "queued" });
  }

  // Public webhook ingress: POST /webhooks/<provider> (+ /healthz) only. No read
  // routes, so this listener can face public ingress directly. Abuse controls bound
  // an unauthenticated POST flood (per-request + headers timeouts, conn cap).
  const webhookServer = createServer((req, res) => {
    const method = req.method ?? "GET";
    const path = new URL(req.url ?? "/", LOCAL_BASE).pathname;
    if (method === "GET" && path === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && path.startsWith("/webhooks/")) {
      const route = routes.get(path.slice("/webhooks/".length));
      if (!route) {
        sendJson(res, 404, { error: "unknown_provider" });
        return;
      }
      const providerDelivery = route.provider.deliveryId(req.headers) !== null;
      res.once("finish", () => {
        notify({ type: "response", status: res.statusCode, providerDelivery });
      });
      void handleWebhook(req, res, route).catch((err: unknown) => {
        log.error(`[live] webhook handler error: ${(err as Error).message}`);
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  webhookServer.requestTimeout =
    opts.webhookRequestTimeoutMs ?? DEFAULT_WEBHOOK_REQUEST_TIMEOUT_MS;
  webhookServer.headersTimeout =
    opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  webhookServer.maxConnections =
    opts.maxWebhookConnections ?? DEFAULT_MAX_WEBHOOK_CONNECTIONS;

  return webhookServer;
}

export function createLiveReader(opts: ReaderOptions) {
  const { store, queue } = opts;
  const routes = new Map(opts.routes.map((r) => [r.pathSegment, r]));
  const allowlist = new Set((opts.projectAllowlist ?? []).filter(Boolean));
  const snapshotLimit = opts.snapshotLimit ?? DEFAULT_SNAPSHOT_LIMIT;
  const maxSnapshotLimit = opts.maxSnapshotLimit ?? DEFAULT_MAX_SNAPSHOT_LIMIT;
  const maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const replayLimit = opts.replayLimit ?? REPLAY_LIMIT;
  const snapshotMaxBytes = opts.snapshotMaxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;
  const replayMaxBytes = opts.replayMaxBytes ?? DEFAULT_REPLAY_MAX_BYTES;
  const broadcaster = new Broadcaster(maxConnections);
  const now = opts.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const webhookStats = new WebhookStats(now);

  function onIngress(notice: IngressNotice): void {
    if (notice.type === "queued") scheduleDrain();
    else webhookStats.record(notice.status, notice.providerDelivery);
  }

  // Only wakeups cross threads. Read one durable job at a time. A new job
  // can preempt a retry delay without moving any failed job ahead of it.
  let wakeup: NodeJS.Timeout | undefined;
  let scheduled = false;
  function scheduleDrain(delay = 0): void {
    if (!readServer.listening || scheduled) return;
    clearTimeout(wakeup);
    if (delay > 0) {
      wakeup = setTimeout(() => scheduleDrain(), delay);
    } else {
      scheduled = true;
      setImmediate(drain);
    }
  }

  function drain(): void {
    scheduled = false;
    if (!readServer.listening) return;
    try {
      const job = queue.nextDelivery();
      if (!job) return;
      const delay = job.availableAt - Date.now();
      if (delay > 0) return scheduleDrain(delay);

      let appended: LiveEvent[];
      try {
        const route = routes.get(job.route);
        if (!route || route.sourceId !== job.ctx.sourceId) {
          throw new Error("queued source unavailable");
        }
        const events = route.provider.toLiveEvents(job.payload, job.ctx);
        const scoped = allowlist.size
          ? events.filter(e => e.target?.project_path && allowlist.has(e.target.project_path))
          : events;
        appended = store.appendDelivery(scoped);
      } catch (err) {
        log.error(`[live] delivery processing failed: ${(err as Error).message}`);
        queue.defer(job.id);
        return scheduleDrain();
      }

      // Dequeue only after commit. Replay after a crash or a failed deletion
      // is a no-op for every retained ordinal and cannot rebroadcast it.
      if (appended.length) publish(appended);
      queue.remove(job.id);
      scheduleDrain();
    } catch (err) {
      log.error(`[live] queue processing failed: ${(err as Error).message}`);
      scheduleDrain(1000);
    }
  }

  function publish(appended: LiveEvent[]): void {
    const broadcastEvents = store.hydrateEvents(appended);
    for (let i = 0; i < appended.length; i++) {
      const ev = appended[i]!;
      const broadcastEvent = broadcastEvents[i] ?? ev;
      try {
        opts.actorProfiles?.observe(ev, (updated) => {
          try {
            broadcaster.broadcast(updated, { replace: true });
          } catch (err) {
            log.warn(`[live] actor profile update broadcast failed: ${(err as Error).message}`);
          }
        });
      } catch (err) {
        log.warn(`[live] actor profile observer failed: ${(err as Error).message}`);
      }
      try {
        broadcaster.broadcast(broadcastEvent);
      } catch (err) {
        log.warn(`[live] broadcast failed: ${(err as Error).message}`);
      }
    }
  }

  function writeSseHead(res: ServerResponse): void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
  }

  // Tell the client to re-seed from the snapshot, then stream live from the
  // current max. Used when the resume cursor is ahead of what we retain or the
  // backlog is larger than we will replay (see handleSse).
  function sendReset(
    req: IncomingMessage,
    res: ServerResponse,
    reason: "stale_cursor" | "gap",
    maxSeq: number,
  ): void {
    writeSseHead(res);
    const sub = broadcaster.add(res, maxSeq);
    res.write(`id: ${maxSeq}\nevent: reset\ndata: ${JSON.stringify({ reason, max_seq: maxSeq })}\n\n`);
    req.on("close", () => broadcaster.remove(sub.id));
  }

  function handleSse(req: IncomingMessage, res: ServerResponse): void {
    if (!broadcaster.hasCapacity()) {
      sendJson(res, 503, { error: "too_many_connections" });
      return;
    }
    const url = new URL(req.url ?? "/", LOCAL_BASE);
    // Resume cursor: Last-Event-ID on auto-reconnect; ?since= for the initial
    // connect seeded from the snapshot's max_seq (EventSource cannot set the
    // header on first connect, so the gap is closed via the query param).
    const lastEventId = headerValue(req.headers, "last-event-id");
    const sinceParam = url.searchParams.get("since");
    let cursor = 0;
    if (lastEventId !== null && /^\d+$/.test(lastEventId)) {
      cursor = Number(lastEventId);
    } else if (sinceParam !== null && /^\d+$/.test(sinceParam)) {
      cursor = Number(sinceParam);
    }

    const maxSeq = store.maxSeq();
    // The client is ahead of everything retained (receiver restarted / pruned
    // below the cursor): re-seed rather than stream nothing forever.
    if (cursor > maxSeq) {
      sendReset(req, res, "stale_cursor", maxSeq);
      return;
    }
    // More backlog than the resume cap: a partial replay would silently drop the
    // middle of the gap, so signal a re-snapshot instead.
    const { events: backlog, matched } = store.page({
      order: "asc",
      after: cursor,
      limit: replayLimit,
      maxBytes: replayMaxBytes,
    });
    if (backlog[0] && backlog[0].seq > cursor + 1) {
      sendReset(req, res, "gap", maxSeq);
      return;
    }
    if (matched > replayLimit) {
      sendReset(req, res, "gap", maxSeq);
      return;
    }

    writeSseHead(res);
    // The backlog is within the row bound but heavier than the replay byte
    // budget: send the in-order prefix and close. EventSource reconnects with
    // Last-Event-ID = the last frame's id and continues, so nothing is lost and
    // the subscriber buffer is never pushed past its eviction cap mid-replay.
    // The prefix goes through a transient registered subscriber so it shares the
    // guarded writer and the response 'error' listener (#852): an async socket
    // error mid-prefix is logged and evicted, never an unhandled 'error'.
    if (backlog.length < matched) {
      const sub = broadcaster.add(res, cursor);
      for (const ev of backlog) broadcaster.send(sub, ev);
      broadcaster.remove(sub.id);
      if (!res.writableEnded) res.end();
      return;
    }
    // Register BEFORE replaying so an event appended concurrently is never lost
    // between replay and subscribe; send() dedupes by seq.
    const sub = broadcaster.add(res, cursor);
    for (const ev of backlog) broadcaster.send(sub, ev);
    req.on("close", () => broadcaster.remove(sub.id));
  }

  function handleSnapshot(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", LOCAL_BASE);
    const raw = Number(url.searchParams.get("limit"));
    const limit =
      Number.isFinite(raw) && raw > 0
        ? Math.min(Math.trunc(raw), maxSnapshotLimit)
        : snapshotLimit;
    const sinceParam = url.searchParams.get("since");
    const since =
      sinceParam !== null && /^\d+$/.test(sinceParam)
        ? Number(sinceParam)
        : null;
    const beforeParam = url.searchParams.get("before");
    const before =
      beforeParam !== null && /^\d+$/.test(beforeParam)
        ? Number(beforeParam)
        : undefined;
    const maxSeq = store.maxSeq();
    // A cursor at the head has nothing newer; one ahead of the head (store
    // recreated / pruned) falls back to the newest rows, like no cursor at all.
    const delta = since !== null && since < maxSeq ? since : undefined;
    const { events, matched } =
      since === maxSeq
        ? { events: [] as LiveEvent[], matched: 0 }
        : store.page({
            order: "desc",
            limit,
            maxBytes: snapshotMaxBytes,
            after: delta,
            before,
          });
    // More matching rows exist than this page carries (row limit or byte
    // budget): say so, and give the cursor for the next-older page, so a capped
    // page is never mistaken for "no more rows".
    const truncated = matched > events.length;
    const oldest = events[events.length - 1];
    sendJsonMaybeGzip(
      res,
      200,
      {
        schema: "live-snapshot/1",
        events,
        max_seq: maxSeq,
        truncated,
        next_before: truncated && oldest ? oldest.seq : null,
        generated_at: new Date().toISOString(),
      },
      req.headers["accept-encoding"],
    );
  }

  // Raw ingestion status for an external monitor. Values only; the consumer
  // decides what is stale.
  function handleStatus(res: ServerResponse): void {
    sendJson(res, 200, {
      schema: "live-status/1",
      observed_at: new Date(now()).toISOString(),
      started_at: startedAt,
      window_seconds: WEBHOOK_STATS_WINDOW_SECONDS,
      webhooks: webhookStats.snapshot(),
      latest_event_received_at: store.latestReceivedAt(),
      sources: [...new Set(opts.routes.map((r) => r.sourceId))],
    });
  }

  // Tailnet-only reads: GET /api/live (SSE) + /api/live-snapshot (+ /healthz).
  const readServer = createServer((req, res) => {
    const method = req.method ?? "GET";
    const path = new URL(req.url ?? "/", LOCAL_BASE).pathname;
    if (method === "GET" && path === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === "GET" && path === "/api/live") {
      handleSse(req, res);
      return;
    }
    if (method === "GET" && path === "/api/live-snapshot") {
      handleSnapshot(req, res);
      return;
    }
    if (method === "GET" && path === "/api/live-status") {
      handleStatus(res);
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  // SSE streams are long-lived: a per-request timeout would kill an open stream,
  // so disable it here (the headers timeout still bounds a slow header send).
  readServer.requestTimeout = 0;
  readServer.headersTimeout =
    opts.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  // Allow the SSE cap plus a little slack for concurrent snapshot requests.
  readServer.maxConnections = maxConnections + 32;

  readServer.on("listening", () => scheduleDrain());
  readServer.on("close", () => clearTimeout(wakeup));
  return { readServer, broadcaster, onIngress };
}
