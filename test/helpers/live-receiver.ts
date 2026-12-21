// In-process wiring for listener and store tests. The concurrent delivery
// regression runs the production webhook worker against a file-backed queue.
import { DeliveryQueue } from "../../src/live/queue.ts";
import {
  createLiveReader,
  createWebhookServer,
  type ReaderOptions,
  type WebhookOptions,
} from "../../src/live/receiver.ts";

export function buildListeners(opts: Omit<ReaderOptions & WebhookOptions, "queue">) {
  const queue = new DeliveryQueue(opts.store.path);
  const reader = createLiveReader({ ...opts, queue });
  const webhookServer = createWebhookServer({ ...opts, queue }, reader.onIngress);
  reader.readServer.on("close", () => queue.close());
  return { ...reader, webhookServer, queue };
}
