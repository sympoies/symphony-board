// CLI entrypoint for the live receiver service (Docker `SYNC_MODE=live`). Reads
// config from the environment BY NAME only — the webhook secret(s), the live DB
// path (also used for the adjacent delivery queue), the bind host, the reads + webhook ports, and the optional project
// allowlist — and wires the GitHub provider. It opens ONLY the live store; it
// never touches the canonical store, a provider token, or config. Binds loopback
// by default; the Docker entrypoint sets LIVE_BIND_HOST so the separate nginx
// container can proxy /api/live* and the host Funnel can reach /webhooks. The
// two listeners (reads vs webhooks) are bound on separate ports so the public
// Funnel surface carries no read routes (see src/live/receiver.ts).
import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { log } from "../log.ts";
import { openLiveStore } from "../live/store.ts";
import { createGithubActorProfileObserver } from "../live/actor-profiles.ts";
import { githubRoute } from "../live/github.ts";
import { DeliveryQueue } from "../live/queue.ts";
import { createLiveReader, type IngressNotice } from "../live/receiver.ts";
import { resolvePruneConfig, startPruneTimer } from "../live/prune.ts";

function nonEmpty(...values: (string | undefined)[]): string[] {
  return values.filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
}

export interface LiveConfig {
  dbPath: string;
  host: string;
  // Reads listener (/api/live*), proxied by the web sidecar.
  port: number;
  // Webhook listener (/webhooks/*), the Funnel-facing surface.
  webhookPort: number;
  // Current + previous secret, merged for zero-downtime rotation.
  githubSecrets: string[];
  allowlist: string[];
  warnings: string[];
}

// Pure environment -> config resolution (no IO), so the env wiring — secret
// rotation merge, allowlist parsing, port fallback, and the empty-secret
// warning — is unit-testable without binding a socket.
export function resolveLiveConfig(
  env: Record<string, string | undefined> = process.env,
): LiveConfig {
  const warnings: string[] = [];
  const githubSecrets = nonEmpty(
    env.WEBHOOK_GITHUB_SECRET,
    env.WEBHOOK_GITHUB_SECRET_PREVIOUS,
  );
  if (githubSecrets.length === 0) {
    warnings.push(
      "WEBHOOK_GITHUB_SECRET is unset; every GitHub delivery will be rejected",
    );
  }
  const allowlist = (env.LIVE_PROJECT_ALLOWLIST ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    dbPath: env.LIVE_DB_PATH ?? "data/live.db",
    host: env.LIVE_BIND_HOST ?? "127.0.0.1",
    port: Number(env.LIVE_PORT ?? "8090") || 8090,
    webhookPort: Number(env.LIVE_WEBHOOK_PORT ?? "8091") || 8091,
    githubSecrets,
    allowlist,
    warnings,
  };
}

export function startWebhookWorker(cfg: LiveConfig, onIngress: (notice: IngressNotice) => void) {
  if (!cfg.dbPath || cfg.dbPath === ":memory:") {
    throw new Error("Live webhook intake requires a file-backed LIVE_DB_PATH");
  }
  const worker = new Worker(new URL("../live/webhook-worker.ts", import.meta.url), {
    workerData: cfg,
    env: {},
  });
  worker.on("message", (notice: IngressNotice | { type: "listening"; port: number }) => {
    if (notice.type === "listening") {
      log.info(`[live] webhooks on ${cfg.host}:${notice.port}`);
    } else {
      onIngress(notice);
    }
  });
  return worker;
}

export function main(): void {
  const cfg = resolveLiveConfig();
  for (const w of cfg.warnings) log.warn(`[live] ${w}`);

  const store = openLiveStore(cfg.dbPath);
  const actorProfiles = createGithubActorProfileObserver(store);
  const queue = new DeliveryQueue(cfg.dbPath);
  const { readServer, broadcaster, onIngress } = createLiveReader({
    queue,
    store,
    routes: [githubRoute([])],
    projectAllowlist: cfg.allowlist,
    actorProfiles,
  });

  const pruneConfig = resolvePruneConfig();
  const stopPrune = startPruneTimer(store, pruneConfig);

  readServer.listen(cfg.port, cfg.host, () => {
    log.info(`[live] reads (/api/live*) on ${cfg.host}:${cfg.port}`);
  });
  const worker = startWebhookWorker(cfg, onIngress);
  log.info(
    `[live] db ${cfg.dbPath} (allowlist: ` +
      `${cfg.allowlist.length ? cfg.allowlist.join(",") : "all"}, ` +
      `ttl ${pruneConfig.ttlDays}d, cap ${pruneConfig.maxRows})`,
  );

  const shutdown = (sig: string): void => {
    log.info(`[live] ${sig} received; shutting down`);
    stopPrune();
    actorProfiles.close?.();
    broadcaster.closeAll();
    worker.postMessage("close");
    readServer.close();
    queue.close();
    store.close();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
