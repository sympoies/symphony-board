// An independent HTTP client can observe responses while the receiver's
// event database writer is blocked in a synchronous transaction.
import { createHmac } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";

const { hook, secret, gate } = workerData;
const body = JSON.stringify({ action: "opened", issue: { number: 1 } });
async function post(id: string): Promise<number> {
  const res = await fetch(hook + "/webhooks/github", {
    method: "POST",
    body,
    headers: {
      "x-github-event": "issues",
      "x-github-delivery": id,
      "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    },
  });
  await res.arrayBuffer();
  return res.status;
}

const first = await post("first");
Atomics.wait(gate, 0, 0, 5000);
const start = performance.now();
const second = await post("second");
const elapsed = performance.now() - start;
Atomics.store(gate, 0, 2);
Atomics.notify(gate, 0);
parentPort!.postMessage({ first, second, elapsed });
