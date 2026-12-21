// Public ingress owns its event loop and writes only the delivery queue.
// The reader can be busy adapting, appending or broadcasting a large push.
import { parentPort, workerData } from "node:worker_threads";
import type { LiveConfig } from "../cli/live-receiver.ts";
import { githubRoute } from "./github.ts";
import { DeliveryQueue } from "./queue.ts";
import { createWebhookServer } from "./receiver.ts";

const port = parentPort!;
const cfg: LiveConfig = workerData;
const queue = new DeliveryQueue(cfg.dbPath);
const server = createWebhookServer({
  queue,
  routes: [githubRoute(cfg.githubSecrets)],
  projectAllowlist: cfg.allowlist,
}, notice => port.postMessage(notice));

server.listen(cfg.webhookPort, cfg.host, () => {
  const address = server.address();
  if (address && typeof address !== "string") port.postMessage({ type: "listening", port: address.port });
});
port.once("message", () => server.close(() => queue.close()));
