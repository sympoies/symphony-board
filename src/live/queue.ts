// The inbox has its own SQLite writer lock. A long event transaction must
// never hold up acceptance of the next webhook on the ingress thread.
import { DatabaseSync } from "node:sqlite";
import { scrubSecrets, type AdaptCtx } from "./provider.ts";

export class DeliveryQueue {
  readonly #db: DatabaseSync;

  constructor(eventPath: string) {
    this.#db = new DatabaseSync(eventPath === ":memory:" ? eventPath : eventPath + ".queue.db");
    this.#db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS live_delivery (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        available_at INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        delivery_id TEXT NOT NULL,
        route TEXT NOT NULL,
        received_at TEXT NOT NULL,
        event_header TEXT NOT NULL,
        hook_id TEXT,
        payload_json TEXT NOT NULL,
        UNIQUE (source_id, delivery_id)
      );
      CREATE INDEX IF NOT EXISTS live_delivery_ready ON live_delivery(available_at, id);
    `);
  }

  enqueue(route: string, ctx: AdaptCtx, payload: unknown): void {
    this.#db.prepare(
      `INSERT INTO live_delivery
         (source_id, delivery_id, route, received_at, event_header, hook_id, payload_json, available_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, delivery_id) DO NOTHING`,
    ).run(
      ctx.sourceId, ctx.deliveryId, route, ctx.receivedAt, ctx.eventHeader,
      ctx.hookId ?? null, JSON.stringify(scrubSecrets(payload)), Date.now(),
    );
  }

  nextDelivery() {
    const row = this.#db.prepare(
      "SELECT * FROM live_delivery ORDER BY available_at, id LIMIT 1",
    ).get() as {
      id: number;
      available_at: number;
      route: string;
      source_id: string;
      delivery_id: string;
      received_at: string;
      event_header: string;
      hook_id: string | null;
      payload_json: string;
    } | undefined;
    if (!row) return undefined;
    return {
      id: row.id,
      availableAt: row.available_at,
      route: row.route,
      ctx: {
        sourceId: row.source_id,
        deliveryId: row.delivery_id,
        receivedAt: row.received_at,
        eventHeader: row.event_header,
        hookId: row.hook_id,
      },
      payload: JSON.parse(row.payload_json) as unknown,
    };
  }

  // Keep the original identity while placing a failed delivery behind all
  // currently ready work. The next deadline survives a receiver restart.
  defer(id: number): void {
    this.#db.prepare("UPDATE live_delivery SET available_at = ? WHERE id = ?")
      .run(Date.now() + 1000, id);
  }

  remove(id: number): void {
    this.#db.prepare("DELETE FROM live_delivery WHERE id = ?").run(id);
  }

  close(): void {
    this.#db.close();
  }
}
