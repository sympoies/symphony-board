import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqliteStore, openSqliteStoreReadOnly } from "../src/db/sqlite.ts";
import { buildContract, buildRangeContract, PROGRAM_TRACKER_PIN_LIMIT } from "../src/contract/build.ts";
import { validateContract } from "../src/contract/validate.ts";
import type { ActivityRow, EdgeRow, ItemRow, LabelRow, SourceRow } from "../src/db/store.ts";
import type { CanonicalActivity, CanonicalItem } from "../src/model/types.ts";
import type { ReconciledEdge } from "../src/model/edges.ts";
import { toLabel, TRACKING_LABEL } from "../src/model/labels.ts";

const SQLITE_SCHEMA_DIR = join(process.cwd(), "schema", "sqlite");
const SQLITE_MIGRATIONS = [
  "0001_init.sql",
  "0002_activity.sql",
  "0003_actor_identity.sql",
  "0004_review_threads.sql",
  "0005_repo_activity_bounds.sql",
  "0006_review_thread_detail.sql",
  "0007_review_thread_target_iid_bigint.sql",
  "0008_review_thread_last_comment_at.sql",
];
const SQLITE_V4_MIGRATIONS = SQLITE_MIGRATIONS.slice(0, 4);

function applyLegacySqliteMigrations(db: DatabaseSync, files: string[]): void {
  files.forEach((file, index) => {
    db.exec(readFileSync(join(SQLITE_SCHEMA_DIR, file), "utf8"));
    db.exec(`PRAGMA user_version = ${index + 1}`);
  });
}

function item(over: Partial<CanonicalItem> = {}): CanonicalItem {
  return {
    sourceId: "github:github.com",
    externalId: "ISSUE_recent",
    kind: "issue",
    projectPath: "sympoies/symphony-board",
    iid: 1,
    url: "https://example/1",
    title: "Recent issue",
    body: null,
    state: "open",
    stateRaw: "OPEN",
    stateReason: null,
    isDraft: null,
    author: "dev-a",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-05-15T12:00:00Z",
    closedAt: null,
    mergedAt: null,
    reviewState: null,
    ciState: null,
    mergeState: null,
    openReviewThreads: null,
    totalReviewThreads: null,
    milestone: null,
    demand: 0,
    ...over,
    commentTotal: over.commentTotal ?? null,
  };
}

function edge(over: Partial<ReconciledEdge> = {}): ReconciledEdge {
  return {
    type: "closes",
    from: { sourceId: "github:github.com", externalId: "PR_old" },
    to: { sourceId: "github:github.com", externalId: "ISSUE_recent" },
    fromState: "merged",
    toState: "open",
    lifecycle: "declared",
    discoveredFrom: "from",
    ...over,
  };
}

function activity(over: Partial<CanonicalActivity> = {}): CanonicalActivity {
  return {
    sourceId: "github:github.com",
    externalId: "activity-recent",
    kind: "issue",
    action: "closed",
    projectPath: "sympoies/symphony-board",
    targetKind: "issue",
    target: { sourceId: "github:github.com", externalId: "ISSUE_recent" },
    targetIid: 1,
    title: "Recent activity",
    url: "https://example/1",
    actor: "dev-a",
    actorKey: "provider-user:github:github.com:dev-a",
    occurredAt: "2026-05-16T12:00:00Z",
    summary: "Closed issue #1",
    details: { source: "test" },
    ...over,
  };
}

function itemRow(over: Partial<ItemRow> = {}): ItemRow {
  return {
    item_id: 1,
    source_id: "github:github.com",
    external_id: "ISSUE_recent",
    kind: "issue",
    project_path: "sympoies/symphony-board",
    iid: 1,
    url: "https://example/1",
    title: "Recent issue",
    body: null,
    state: "open",
    state_raw: "OPEN",
    state_reason: null,
    is_draft: null,
    author: "dev-a",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-05-15T12:00:00Z",
    closed_at: null,
    merged_at: null,
    review_state: null,
    ci_state: null,
    merge_state: null,
    open_review_threads: null,
    total_review_threads: null,
    milestone: null,
    demand: 0,
    last_seen_at: "2026-05-15T12:00:00Z",
    ...over,
    comment_total: over.comment_total ?? null,
  };
}

function activityRow(over: Partial<ActivityRow> = {}): ActivityRow {
  return {
    source_id: "github:github.com",
    external_id: "activity-recent",
    kind: "issue",
    action: "closed",
    project_path: "sympoies/symphony-board",
    target_kind: "issue",
    target_source_id: "github:github.com",
    target_external_id: "ISSUE_recent",
    target_iid: 1,
    title: "Recent activity",
    url: "https://example/1",
    actor: "dev-a",
    actor_key: "provider-user:github:github.com:dev-a",
    occurred_at: "2026-05-16T12:00:00Z",
    summary: "Closed issue #1",
    details: null,
    first_seen_at: null,
    last_seen_at: null,
    ...over,
  };
}

function createLegacySqliteV4Store(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    applyLegacySqliteMigrations(db, SQLITE_V4_MIGRATIONS);
    db.prepare(`INSERT INTO source (source_id, kind, host, display_name, created_at) VALUES (?,?,?,?,?)`)
      .run("github:github.com", "github", "github.com", "GitHub", "2026-06-01T00:00:00Z");
    const insertActivity = db.prepare(
      `INSERT INTO activity (
         source_id, external_id, kind, action, project_path, target_kind,
         target_source_id, target_external_id, target_iid, title, url, actor,
         occurred_at, summary, details, first_seen_at, last_seen_at, actor_key
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    insertActivity.run(
      "github:github.com",
      "legacy-earliest",
      "commit",
      "committed",
      "sympoies/symphony-board",
      "commit",
      null,
      null,
      null,
      "Legacy earliest",
      "https://example/commit/1",
      "dev-a",
      "2026-01-01T05:00:00.000+08:00",
      null,
      "{}",
      "2026-06-01T00:00:00Z",
      "2026-06-01T00:00:00Z",
      "provider-user:github:github.com:dev-a",
    );
    insertActivity.run(
      "github:github.com",
      "legacy-latest",
      "commit",
      "committed",
      "sympoies/symphony-board",
      "commit",
      null,
      null,
      null,
      "Legacy latest",
      "https://example/commit/2",
      "dev-a",
      "2026-05-31T20:00:00.000-10:00",
      null,
      "{}",
      "2026-06-01T00:00:00Z",
      "2026-06-01T00:00:00Z",
      "provider-user:github:github.com:dev-a",
    );
  } finally {
    db.close();
  }
}

function createSqliteV8StoreWithAppliedBodyColumn(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    applyLegacySqliteMigrations(db, SQLITE_MIGRATIONS);
    db.exec("ALTER TABLE item ADD COLUMN body TEXT");
    db.exec("PRAGMA user_version = 8");
  } finally {
    db.close();
  }
}

test("buildRangeContract returns explicit range rows with endpoint closure and activity filtering", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const items: ItemRow[] = [
    itemRow({ item_id: 1, external_id: "ISSUE_recent", updated_at: "2026-05-31T23:59:59Z" }),
    itemRow({ item_id: 2, external_id: "PR_old", kind: "change_request", iid: 2, title: "Old PR", state: "merged", state_raw: "MERGED", is_draft: false, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", merged_at: "2025-01-02T00:00:00Z" }),
    itemRow({ item_id: 3, external_id: "ISSUE_older", iid: 3, title: "Older issue", state: "closed", state_raw: "CLOSED", created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", closed_at: "2025-01-02T00:00:00Z" }),
  ];
  const edges: EdgeRow[] = [
    { type: "closes", from_source_id: "github:github.com", from_external_id: "PR_old", to_source_id: "github:github.com", to_external_id: "ISSUE_recent", from_state: "merged", to_state: "open", lifecycle: "declared" },
  ];
  const activities: ActivityRow[] = [
    activityRow({ occurred_at: "2026-05-31T23:59:59Z" }),
    activityRow({ external_id: "activity-old", target_source_id: null, target_external_id: null, target_iid: null, occurred_at: "2025-01-01T00:00:00Z" }),
  ];
  const env = buildRangeContract({
    sources: [source],
    items,
    labels: [{ item_id: 1, name: "type::feature", scope: "type", color: null }],
    edges,
    activities,
    generatedAt: "2026-06-08T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
  });

  assert.deepEqual(env.range_query, { kind: "time_range", timezone: "UTC", from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" });
  assert.deepEqual(validateContract(env), []);
  assert.deepEqual(env.items.map((it) => [it.external_id, it.window_reasons]).sort(), [
    // The in-range "closed" row names ISSUE_recent too (4.9.1); it is already
    // primary, so it adds a reason and no support row.
    ["ISSUE_recent", ["primary", "edge_endpoint", "activity_target"]],
    ["PR_old", ["edge_endpoint"]],
  ]);
  assert.equal(env.items.find((it) => it.external_id === "ISSUE_recent")?.labels[0]?.name, "type::feature");
  assert.equal(env.item_window?.primary_items, 1);
  assert.equal(env.item_window?.edge_endpoint_items, 1);
  assert.equal(env.item_window?.activity_target_items, 0);
  assert.equal(env.item_window?.total_items, 3);
  assert.equal(env.edges.length, 1);
  assert.deepEqual(env.activities?.map((a) => a.external_id), ["activity-recent"]);
  assert.equal(env.repo_stats?.[0]?.items, 3, "repo stats remain full canonical counts");
  assert.equal(env.repo_metrics?.[0]?.window.kind, "time_range");
  assert.equal(env.repo_metrics?.[0]?.window.from, "2026-05-01T00:00:00.000Z");
  assert.equal(env.repo_metrics?.[0]?.window.to, "2026-05-31T23:59:59.999Z");
  assert.equal(env.repo_metrics?.[0]?.window.bucket, "day");
  assert.equal(env.repo_metrics?.[0]?.totals.items_active, 1);
  assert.equal(env.repo_metrics?.[0]?.totals.activities, 1);
  assert.equal(env.repo_metrics?.[0]?.totals.activity_score, 0);
  // A windowed range response now also carries the board-wide aggregates and a
  // calendar activity_daily so a mobile client that loads it AS its primary env
  // (the board-scope setting) gets working Board/Graph stat bars and an Activity
  // Overview instead of blank panels. activity_daily counts the SAME in-range
  // activities the response emits (one here), never the out-of-range rows.
  assert.ok((env.aggregates?.length ?? 0) > 0, "range response carries board-wide aggregates");
  assert.ok(env.activity_daily != null, "range response carries activity_daily");
  assert.equal(env.activity_daily?.total, 1, "activity_daily reconciles with the in-range activities (the out-of-range row is excluded)");
});

test("buildRangeContract includes in-range review activity targets as support items", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const items: ItemRow[] = [
    itemRow({ item_id: 1, external_id: "ISSUE_recent", updated_at: "2026-05-20T00:00:00Z" }),
    itemRow({
      item_id: 2,
      external_id: "PR_reviewed_later",
      kind: "change_request",
      iid: 22,
      title: "Later-updated PR",
      state: "open",
      state_raw: "OPEN",
      is_draft: false,
      updated_at: "2026-06-20T00:00:00Z",
      open_review_threads: 2,
      total_review_threads: 3,
    }),
  ];
  const env = buildRangeContract({
    sources: [source],
    items,
    labels: [],
    edges: [],
    activities: [
      activityRow({
        external_id: "review-in-range",
        kind: "review",
        action: "reviewed",
        target_kind: "change_request",
        target_source_id: "github:github.com",
        target_external_id: "PR_reviewed_later",
        target_iid: 22,
        occurred_at: "2026-05-15T12:00:00Z",
      }),
    ],
    generatedAt: "2026-06-21T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
  });

  assert.deepEqual(validateContract(env), []);
  const target = env.items.find((it) => it.external_id === "PR_reviewed_later");
  assert.ok(target, "review activity target is emitted even when its item.updated_at is outside the range");
  assert.deepEqual(target?.window_reasons, ["activity_target"], "support rows stay out of primary Board cards");
  assert.deepEqual(target?.review_threads, { open: 2, total: 3 }, "review unresolved filters can resolve the target's current thread state");
  assert.equal(env.review_threads?.length ?? 0, 0, "detail rows are unchanged when no review-thread details were supplied");
  assert.equal(env.item_window?.primary_items, 1);
  assert.equal(env.item_window?.edge_endpoint_items, 0);
  assert.equal(env.item_window?.activity_target_items, 1);
});

test("buildRangeContract includes the change requests in-range commits belong to", () => {
  // A commit row names its change request in `details.change_request`. The
  // Commits page shows that item's title and state, so the item has to be in
  // the payload even when its own `updated_at` is outside the range.
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const items: ItemRow[] = [
    itemRow({ item_id: 1, external_id: "ISSUE_recent", updated_at: "2026-05-20T00:00:00Z" }),
    itemRow({ item_id: 2, external_id: "PR_landed", kind: "change_request", iid: 31, title: "Landed PR", state: "merged", state_raw: "MERGED", updated_at: "2026-06-20T00:00:00Z" }),
    itemRow({ item_id: 3, external_id: "PR_unrelated", kind: "change_request", iid: 32, title: "Unrelated PR", state: "open", state_raw: "OPEN", updated_at: "2026-06-20T00:00:00Z" }),
  ];
  const commit = (externalId: string, details: Record<string, unknown>, occurredAt = "2026-05-15T12:00:00Z") =>
    activityRow({
      external_id: externalId,
      kind: "commit",
      action: "committed",
      target_kind: "commit",
      target_source_id: null,
      target_external_id: null,
      target_iid: null,
      occurred_at: occurredAt,
      details: JSON.stringify({ sha: externalId, ...details }),
    });
  const env = buildRangeContract({
    sources: [source],
    items,
    labels: [],
    edges: [],
    activities: [
      commit("c-linked", { change_request: { ref: "github:github.com|PR_landed", iid: 31 } }),
      commit("c-direct", { change_request: null }),
      commit("c-unknown", {}),
      commit("c-malformed", { change_request: { ref: 7 } }),
      // Names a change request the store does not hold: nothing to include.
      commit("c-dangling", { change_request: { ref: "github:github.com|PR_gone", iid: 99 } }),
      // Out of range: its change request is not pulled in.
      commit("c-late", { change_request: { ref: "github:github.com|PR_unrelated", iid: 32 } }, "2026-06-15T12:00:00Z"),
    ],
    generatedAt: "2026-06-21T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
  });

  assert.deepEqual(validateContract(env), []);
  const landed = env.items.find((it) => it.external_id === "PR_landed");
  assert.ok(landed, "the change request an in-range commit belongs to is emitted");
  assert.deepEqual(landed?.window_reasons, ["activity_target"], "as a support row, not a primary Board card");
  assert.equal(env.items.find((it) => it.external_id === "PR_unrelated"), undefined);
  assert.equal(env.item_window?.activity_target_items, 1);
  assert.equal(env.activities?.length, 5, "the rows themselves are emitted as they are stored");
});

test("a commit cannot pull in a change request of a repository that is no longer configured", () => {
  // The projection's config gate drops a de-configured repository's items. A
  // commit row naming one of them must not be a way back in.
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const env = buildRangeContract({
    sources: [source],
    items: [
      itemRow({ item_id: 1, external_id: "PR_kept", kind: "change_request", iid: 1, project_path: "o/kept", state: "merged", state_raw: "MERGED", updated_at: "2026-06-20T00:00:00Z" }),
      itemRow({ item_id: 2, external_id: "PR_removed", kind: "change_request", iid: 2, project_path: "o/removed", state: "merged", state_raw: "MERGED", updated_at: "2026-06-20T00:00:00Z" }),
    ],
    labels: [],
    edges: [],
    activities: [
      activityRow({ external_id: "c-kept", kind: "commit", action: "committed", project_path: "o/kept", target_kind: "commit", target_source_id: null, target_external_id: null, target_iid: null, occurred_at: "2026-05-15T12:00:00Z", details: JSON.stringify({ sha: "a", change_request: { ref: "github:github.com|PR_kept", iid: 1 } }) }),
      activityRow({ external_id: "c-cross", kind: "commit", action: "committed", project_path: "o/kept", target_kind: "commit", target_source_id: null, target_external_id: null, target_iid: null, occurred_at: "2026-05-15T13:00:00Z", details: JSON.stringify({ sha: "b", change_request: { ref: "github:github.com|PR_removed", iid: 2 } }) }),
    ],
    generatedAt: "2026-06-21T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
    configuredRepos: [{ source_id: "github:github.com", project_path: "o/kept" }],
  });
  assert.deepEqual(validateContract(env), []);
  assert.deepEqual(env.items.map((it) => it.external_id), ["PR_kept"]);
});

test("comment rows resolve their issue or change request by repository and number (4.9.1)", () => {
  // A GitHub REST comment carries no node id for the issue or pull request it
  // is on, so normalize stores the row with a repository and number but no
  // target_ref. The builder looks the item up among the live items and emits
  // its immutable ref, and the item's title for a row that stored none.
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const items: ItemRow[] = [
    itemRow({ item_id: 1, external_id: "ISSUE_recent", iid: 7, title: "Recent issue", updated_at: "2026-05-20T00:00:00Z" }),
    itemRow({ item_id: 2, external_id: "PR_discussed", kind: "change_request", iid: 22, title: "Discussed PR", state: "merged", state_raw: "MERGED", updated_at: "2026-06-20T00:00:00Z" }),
    itemRow({ item_id: 3, external_id: "PR_other_repo", kind: "change_request", iid: 22, project_path: "sympoies/other", title: "Same number elsewhere", updated_at: "2026-06-20T00:00:00Z" }),
    // Two live items claim #40 in one repository (a transfer mid-sync, say):
    // the number cannot say which, so neither is picked.
    itemRow({ item_id: 4, external_id: "PR_twin_a", kind: "change_request", iid: 40, title: "Twin A", updated_at: "2026-06-20T00:00:00Z" }),
    itemRow({ item_id: 5, external_id: "PR_twin_b", kind: "change_request", iid: 40, title: "Twin B", updated_at: "2026-06-20T00:00:00Z" }),
  ];
  const comment = (externalId: string, over: Partial<ActivityRow>) =>
    activityRow({
      external_id: externalId,
      kind: "comment",
      action: "commented",
      target_kind: "change_request",
      target_source_id: null,
      target_external_id: null,
      target_iid: 22,
      title: null,
      occurred_at: "2026-05-15T12:00:00Z",
      ...over,
    });
  const env = buildRangeContract({
    sources: [source],
    items,
    labels: [],
    edges: [],
    activities: [
      comment("on-pr", {}),
      comment("on-issue", { target_kind: "issue", target_iid: 7, occurred_at: "2026-05-15T13:00:00Z" }),
      // Issue #22 does not exist: the number is the pull request's, and the kind
      // has to match too.
      comment("wrong-kind", { target_kind: "issue", occurred_at: "2026-05-15T14:00:00Z" }),
      // A repository the store holds no item #23 for.
      comment("unknown-number", { target_iid: 23, occurred_at: "2026-05-15T15:00:00Z" }),
      // A stored title is the producer's and is kept.
      comment("titled", { title: "Stored title", occurred_at: "2026-05-15T16:00:00Z" }),
      // A row that already names its target keeps it.
      comment("stored-ref", { target_source_id: "github:github.com", target_external_id: "PR_other_repo", occurred_at: "2026-05-15T17:00:00Z" }),
      comment("ambiguous", { target_iid: 40, occurred_at: "2026-05-15T18:00:00Z" }),
    ],
    generatedAt: "2026-06-21T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
  });

  assert.deepEqual(validateContract(env), []);
  const row = (id: string) => env.activities?.find((a) => a.external_id === id);
  assert.equal(row("on-pr")?.target_ref, "github:github.com|PR_discussed");
  assert.equal(row("on-pr")?.title, "Discussed PR", "an untitled comment row carries its target's title");
  assert.equal(row("on-issue")?.target_ref, "github:github.com|ISSUE_recent");
  assert.equal(row("wrong-kind")?.target_ref, null);
  assert.equal(row("wrong-kind")?.title, null);
  assert.equal(row("unknown-number")?.target_ref, null);
  assert.equal(row("titled")?.target_ref, "github:github.com|PR_discussed");
  assert.equal(row("titled")?.title, "Stored title");
  assert.equal(row("stored-ref")?.target_ref, "github:github.com|PR_other_repo");
  assert.equal(row("stored-ref")?.title, "Same number elsewhere", "a stored target supplies a missing title too (GitLab notes)");
  assert.equal(row("ambiguous")?.target_ref, null, "a number two live items share resolves to neither");
  assert.equal(row("ambiguous")?.title, null);
  assert.equal(env.items.some((it) => it.external_id.startsWith("PR_twin")), false, "and pulls neither into the response");

  // The items those rows point at are support rows of the response.
  const discussed = env.items.find((it) => it.external_id === "PR_discussed");
  assert.deepEqual(discussed?.window_reasons, ["activity_target"]);
  assert.deepEqual(env.items.find((it) => it.external_id === "PR_other_repo")?.window_reasons, ["activity_target"]);
  assert.deepEqual(env.items.find((it) => it.external_id === "ISSUE_recent")?.window_reasons, ["primary", "activity_target"]);
  assert.equal(env.item_window?.activity_target_items, 2);
});

test("any in-range row that names a target pulls its item into a range response", () => {
  // 4.4.0 included only review targets, and 4.8.2 added commits' change
  // requests. Item transitions and comments name an item too, and the Activity
  // detail shows its state and title.
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const env = buildRangeContract({
    sources: [source],
    items: [
      itemRow({ item_id: 1, external_id: "ISSUE_closed_later", iid: 4, updated_at: "2026-06-20T00:00:00Z" }),
    ],
    labels: [],
    edges: [],
    activities: [
      activityRow({ external_id: "opened", action: "opened", target_external_id: "ISSUE_closed_later", target_iid: 4, occurred_at: "2026-05-10T00:00:00Z" }),
    ],
    generatedAt: "2026-06-21T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
  });
  assert.deepEqual(validateContract(env), []);
  assert.deepEqual(env.items.find((it) => it.external_id === "ISSUE_closed_later")?.window_reasons, ["activity_target"]);
  assert.equal(env.item_window?.activity_target_items, 1);
});

test("the static contract resolves comment targets the same way", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const env = buildContract({
    sources: [source],
    items: [itemRow({ item_id: 1, external_id: "PR_discussed", kind: "change_request", iid: 22, title: "Discussed PR", updated_at: "2026-06-20T00:00:00Z" })],
    labels: [],
    edges: [],
    activities: [
      activityRow({ external_id: "on-pr", kind: "comment", action: "commented", target_kind: "change_request", target_source_id: null, target_external_id: null, target_iid: 22, title: null, occurred_at: "2026-06-19T00:00:00Z" }),
    ],
    generatedAt: "2026-06-21T00:00:00Z",
  });
  assert.deepEqual(validateContract(env), []);
  assert.equal(env.activities?.[0]?.target_ref, "github:github.com|PR_discussed");
  assert.equal(env.activities?.[0]?.title, "Discussed PR");
});

test("buildRangeContract pins open program trackers whatever the range (4.8.0)", () => {
  const SRC = "github:github.com";
  const source: SourceRow = { source_id: SRC, kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const OLD = "2025-01-01T00:00:00Z";
  const closed = { state: "closed", state_raw: "CLOSED", closed_at: "2025-01-02T00:00:00Z" } as const;
  const items: ItemRow[] = [
    itemRow({ item_id: 1, external_id: "ISSUE_in_range", updated_at: "2026-05-15T12:00:00Z" }),
    itemRow({ item_id: 2, external_id: "TRACKER_old", iid: 2, title: "Program tracker", updated_at: OLD }),
    itemRow({ item_id: 3, external_id: "CHILD_done", iid: 3, updated_at: OLD, ...closed }),
    itemRow({ item_id: 4, external_id: "CHILD_waiting", iid: 4, updated_at: OLD }),
    itemRow({ item_id: 5, external_id: "PR_open", kind: "change_request", iid: 5, is_draft: false, updated_at: OLD }),
    itemRow({ item_id: 6, external_id: "TRACKER_closed", iid: 6, updated_at: OLD, ...closed }),
    itemRow({ item_id: 7, external_id: "CHILD_of_closed", iid: 7, updated_at: OLD, ...closed }),
    itemRow({ item_id: 8, external_id: "TRACKER_in_range", iid: 8, updated_at: "2026-05-20T00:00:00Z" }),
    itemRow({ item_id: 9, external_id: "KID_a", iid: 9, updated_at: OLD, ...closed }),
    itemRow({ item_id: 10, external_id: "KID_b", iid: 10, updated_at: OLD }),
    itemRow({ item_id: 11, external_id: "PHASE_unlabeled", iid: 11, updated_at: OLD }),
    itemRow({ item_id: 12, external_id: "CHILD_of_unlabeled", iid: 12, updated_at: OLD }),
    itemRow({ item_id: 13, external_id: "OUTSIDER_old", iid: 13, updated_at: OLD }),
  ];
  // TRACKER_old, TRACKER_closed, TRACKER_in_range carry the tracking label;
  // PHASE_unlabeled has a phase table (a `parent` edge) and no label.
  const labels: LabelRow[] = [2, 6, 8].map((item_id) => ({ item_id, name: TRACKING_LABEL, scope: "workflow", color: null }));
  const e = (type: string, from: string, to: string, from_state: string, to_state: string, lifecycle: string | null = null): EdgeRow =>
    ({ type, from_source_id: SRC, from_external_id: from, to_source_id: SRC, to_external_id: to, from_state, to_state, lifecycle });
  const edges: EdgeRow[] = [
    e("parent", "PHASE_unlabeled", "CHILD_of_unlabeled", "open", "open"),
    // Children of two different pinned trackers: pinned.
    e("blocks", "CHILD_waiting", "KID_b", "open", "open"),
    // From an item that is no pinned tracker's child into one that is: not pinned.
    e("blocks", "OUTSIDER_old", "CHILD_waiting", "open", "open"),
    e("blocks", "CHILD_done", "CHILD_of_unlabeled", "closed", "open"),
    e("parent", "TRACKER_old", "CHILD_done", "open", "closed"),
    e("parent", "TRACKER_old", "CHILD_waiting", "open", "open"),
    e("blocks", "CHILD_done", "CHILD_waiting", "closed", "open"),
    e("closes", "PR_open", "CHILD_waiting", "open", "open", "declared"),
    e("parent", "TRACKER_closed", "CHILD_of_closed", "closed", "closed"),
    e("parent", "TRACKER_in_range", "KID_a", "open", "closed"),
    e("parent", "TRACKER_in_range", "KID_b", "open", "open"),
    e("blocks", "KID_a", "KID_b", "closed", "open"),
  ];
  const input = { sources: [source], items, labels, activities: [], generatedAt: "2026-06-08T00:00:00Z", range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" } };
  const env = buildRangeContract({ ...input, edges });

  assert.deepEqual(validateContract(env), []);
  assert.deepEqual(Object.fromEntries(env.items.map((it) => [it.external_id, it.window_reasons])), {
    ISSUE_in_range: ["primary"],
    TRACKER_old: ["edge_endpoint", "program_tracker"],
    CHILD_done: ["edge_endpoint"],
    CHILD_waiting: ["edge_endpoint"],
    TRACKER_in_range: ["primary", "edge_endpoint", "program_tracker"],
    KID_a: ["edge_endpoint"],
    KID_b: ["edge_endpoint"],
  }, "an open labeled tracker outside the range arrives with its children; a closed one, an unlabeled phase-table issue, a change request closing a child, and a non-child blocker do not");
  assert.deepEqual(env.edges.map((edge) => `${edge.type}:${edge.from.split("|")[1]}>${edge.to.split("|")[1]}`).sort(), [
    "blocks:CHILD_done>CHILD_waiting",
    "blocks:CHILD_waiting>KID_b",
    "blocks:KID_a>KID_b",
    "parent:TRACKER_in_range>KID_a",
    "parent:TRACKER_in_range>KID_b",
    "parent:TRACKER_old>CHILD_done",
    "parent:TRACKER_old>CHILD_waiting",
  ]);
  assert.equal(env.item_window?.primary_items, 2, "a pinned tracker is a support row, not a primary Board item");
  assert.equal(env.item_window?.edge_endpoint_items, 5);
  assert.equal(env.item_window?.activity_target_items, 0);
  assert.equal(env.item_window?.total_items, 13);
  assert.equal(env.repo_metrics?.[0]?.totals.items_active, 2, "repo metrics count in-range items only");
  // Aggregates describe the full live set, so they are the same rows whether or
  // not any tracker is pinned into the payload.
  const month = env.aggregates?.find((a) => a.scope === "boardWindow" && a.window.days === 30);
  assert.equal(month?.stats.items, 2);
  assert.deepEqual(month?.stats.by_lifecycle, { other: 2 });
});

test("buildRangeContract caps the program tracker pin at the newest trackers", () => {
  const SRC = "github:github.com";
  const source: SourceRow = { source_id: SRC, kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  // Two more labeled open trackers than the cap, all outside the range, one
  // child each. The three oldest share one updated_at, so the id breaks the tie.
  const count = PROGRAM_TRACKER_PIN_LIMIT + 2;
  const name = (prefix: string, i: number) => `${prefix}${String(i).padStart(3, "0")}`;
  const items: ItemRow[] = [itemRow({ item_id: 1, external_id: "ISSUE_in_range", updated_at: "2026-05-15T12:00:00Z" })];
  const labels: LabelRow[] = [];
  const edges: EdgeRow[] = [];
  for (let i = 0; i < count; i++) {
    const updated_at = new Date(Date.UTC(2020, 0, 1) + Math.max(i, 2) * 86_400_000).toISOString();
    items.push(itemRow({ item_id: 100 + i, external_id: name("T", i), iid: 100 + i, updated_at }));
    items.push(itemRow({ item_id: 1000 + i, external_id: name("C", i), iid: 1000 + i, state: "closed", state_raw: "CLOSED", updated_at: "2019-01-01T00:00:00Z" }));
    labels.push({ item_id: 100 + i, name: TRACKING_LABEL, scope: "workflow", color: null });
    edges.push({ type: "parent", from_source_id: SRC, from_external_id: name("T", i), to_source_id: SRC, to_external_id: name("C", i), from_state: "open", to_state: "closed", lifecycle: null });
  }
  const input = { sources: [source], items, edges, activities: [], generatedAt: "2026-06-08T00:00:00Z", range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" } };
  const env = buildRangeContract({ ...input, labels });
  const unpinned = buildRangeContract({ ...input, labels: [] });

  assert.deepEqual(validateContract(env), []);
  const kept = [0, ...Array.from({ length: count - 3 }, (_, i) => i + 3)];
  const pinned = env.items.filter((it) => it.window_reasons?.includes("program_tracker")).map((it) => it.external_id).sort();
  assert.equal(pinned.length, PROGRAM_TRACKER_PIN_LIMIT);
  assert.deepEqual(pinned, kept.map((i) => name("T", i)), "newest updated_at first; the id breaks a tie");
  assert.deepEqual(
    env.items.map((it) => it.external_id).filter((id) => id.startsWith("C")).sort(),
    kept.map((i) => name("C", i)),
    "a tracker beyond the cap brings no child row",
  );
  assert.equal(env.edges.length, PROGRAM_TRACKER_PIN_LIMIT);
  assert.deepEqual(unpinned.items.map((it) => it.external_id), ["ISSUE_in_range"], "without the label nothing is pinned");
  assert.equal(env.item_window?.primary_items, 1);
  assert.equal(unpinned.item_window?.primary_items, 1);
  assert.deepEqual(env.aggregates, unpinned.aggregates, "the pin changes no aggregate");
});

test("buildRangeContract keeps data_quality coverage all-time when no activity falls inside the range", () => {
  // Repo coverage (observed_since / last_activity_at / activity_available) is a
  // documented ALL-TIME bound (docs/CONTRACT.md). On /api/range the response
  // activity list is range-bounded, so coverage must come from the separate
  // all-time bounds (Store.listRepoActivityBounds), not the windowed rows —
  // otherwise a repo with history but no in-range events wrongly reports
  // "No activity rows observed" and a null coverage badge.
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const env = buildRangeContract({
    sources: [source],
    items: [itemRow({ item_id: 1, updated_at: "2026-05-15T00:00:00Z" })],
    labels: [],
    edges: [],
    activities: [], // range-bounded read: no activity inside the selected range
    repoActivityBounds: [
      { source_id: "github:github.com", project_path: "sympoies/symphony-board", observed_since: "2025-01-01T00:00:00Z", last_activity_at: "2026-02-01T00:00:00Z" },
    ],
    generatedAt: "2026-06-08T00:00:00Z",
    range: { from: "2026-06-01T00:00:00.000Z", to: "2026-06-07T23:59:59.999Z" },
  });
  const metric = env.repo_metrics?.[0];
  const dq = metric?.data_quality;
  assert.equal(dq?.activity_available, true, "coverage stays all-time, not range-bounded");
  assert.equal(dq?.observed_since, "2025-01-01T00:00:00Z");
  assert.equal(dq?.last_activity_at, "2026-02-01T00:00:00Z");
  assert.equal(metric?.totals.activities, 0, "in-window activity totals stay range-scoped");
  assert.equal(dq?.notes.some((n) => n.includes("No activity rows observed")) ?? false, false, "no missing-activity note when all-time activity exists");
  // activity_daily follows the IN-RANGE activities (none here), while aggregates
  // follows the FULL item set — the two must not be conflated. With no in-range
  // activity but a (full-set) item present, activity_daily is an empty-but-valid
  // panel and aggregates still populate, so the mobile windowed board renders.
  assert.equal(env.activity_daily?.total, 0, "activity_daily counts only in-range activities (none)");
  assert.equal(env.activity_daily?.days.length, 0, "no in-range activity -> no day buckets");
  assert.equal(env.activity_daily?.to, "2026-06-08", "activity_daily anchors to the generatedAt calendar day");
  assert.ok((env.aggregates?.length ?? 0) > 0, "aggregates stay full-set even when no activity is in range");
  assert.deepEqual(validateContract(env), []);
});

test("buildRangeContract carries the configured timezone onto the envelope and range_query", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const env = buildRangeContract({
    sources: [source],
    items: [itemRow({ item_id: 1, updated_at: "2026-05-15T00:00:00Z" })],
    labels: [],
    edges: [],
    activities: [],
    generatedAt: "2026-06-08T00:00:00Z",
    timezone: "Asia/Taipei",
    // The range-api expands date queries at the zone boundary; here we pass the
    // resulting instants and assert the zone label rides along on the response.
    range: { from: "2026-04-30T16:00:00.000Z", to: "2026-05-31T15:59:59.999Z" },
  });
  assert.equal(env.timezone, "Asia/Taipei");
  assert.deepEqual(env.range_query, { kind: "time_range", timezone: "Asia/Taipei", from: "2026-04-30T16:00:00.000Z", to: "2026-05-31T15:59:59.999Z" });
  assert.deepEqual(validateContract(env), []);
});

test("buildRangeContract buckets activity_daily by the configured zone's calendar day", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  // Two events 1h apart that straddle Taipei (+08:00) midnight: 15:30Z is
  // 2026-06-08 23:30 local, 16:30Z is 2026-06-09 00:30 local. Under UTC both land
  // on 2026-06-08; under Asia/Taipei they split across two calendar days. This
  // pins activity_daily's zone bucketing (distinct from repo_metrics, covered
  // separately), and that `to` anchors to the zoned generatedAt day.
  const env = buildRangeContract({
    sources: [source],
    items: [itemRow({ item_id: 1, updated_at: "2026-06-09T00:00:00Z" })],
    labels: [],
    edges: [],
    activities: [
      activityRow({ external_id: "before-midnight", occurred_at: "2026-06-08T15:30:00Z" }),
      activityRow({ external_id: "after-midnight", occurred_at: "2026-06-08T16:30:00Z" }),
    ],
    generatedAt: "2026-06-09T12:00:00Z",
    timezone: "Asia/Taipei",
    range: { from: "2026-06-08T00:00:00.000Z", to: "2026-06-09T23:59:59.999Z" },
  });
  assert.equal(env.activity_daily?.timezone, "Asia/Taipei");
  assert.equal(env.activity_daily?.total, 2, "both in-range events are counted");
  assert.equal(env.activity_daily?.to, "2026-06-09", "to anchors to the zoned generatedAt day");
  assert.deepEqual(
    env.activity_daily?.days.map((d) => d.date),
    ["2026-06-08", "2026-06-09"],
    "events split across the Taipei midnight boundary, not bucketed as one UTC day",
  );
  assert.deepEqual(validateContract(env), []);
});

test("repo-metric sub-day series tiles a single local day into 12 two-hour buckets aligned to the zone", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  // One Taipei calendar day (2026-06-09), expanded at +08:00 by the range API:
  // 2026-06-08T16:00Z .. 2026-06-09T15:59:59.999Z. A single day now resolves the
  // TREND sparkline at 2-hour granularity (12 bars) instead of one flat bucket.
  const range = { from: "2026-06-08T16:00:00.000Z", to: "2026-06-09T15:59:59.999Z" };
  const tpe = buildRangeContract({
    sources: [source],
    items: [itemRow({ item_id: 1, updated_at: "2026-06-09T02:00:00Z" })],
    labels: [],
    edges: [],
    // Taipei 10:00 (UTC 02:00) -> the 10:00-12:00 local bucket (index 5).
    activities: [activityRow({ occurred_at: "2026-06-09T02:00:00Z", kind: "commit", action: "committed" })],
    generatedAt: "2026-06-09T18:00:00Z",
    timezone: "Asia/Taipei",
    range,
  });
  const metric = tpe.repo_metrics?.[0];
  assert.deepEqual(validateContract(tpe), []);
  assert.equal(metric?.window.bucket, "2h");
  const series = metric?.series ?? [];
  assert.equal(series.length, 12, "one local day tiles into 12 two-hour buckets");
  assert.equal(series[0]?.bucket_start, "2026-06-08T16:00:00.000Z", "first bucket starts at the local day start");
  assert.equal(series[11]?.bucket_end, "2026-06-09T15:59:59.999Z", "last bucket ends at the local day end");
  // Each 2h bucket starts exactly 1ms after the previous ends (no fence-post drift).
  for (let i = 1; i < series.length; i++) {
    assert.equal(Date.parse(series[i]!.bucket_start), Date.parse(series[i - 1]!.bucket_end) + 1, `bucket ${i} is contiguous`);
  }
  // The single commit lands in exactly one bucket (Taipei 10:00 -> index 5); the rest are zero.
  series.forEach((p, i) => assert.equal(p.stats.commits, i === 5 ? 1 : 0, `commits in bucket ${i}`));
});

test("repo-metric sub-day buckets widen with the range: 2 days -> 4h, 3 days -> 6h, 4 days -> day", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  // One item is enough to materialize a repo row; series length is range-driven,
  // not data-driven, so the exact item instant does not matter here.
  const common = { sources: [source], items: [itemRow({ item_id: 1, updated_at: "2026-06-10T05:00:00Z" })], labels: [], edges: [], activities: [], generatedAt: "2026-06-14T00:00:00Z", timezone: "UTC" };

  // 2 UTC days (48h) -> 4-hour buckets -> 12 bars.
  const twoDay = buildRangeContract({ ...common, range: { from: "2026-06-10T00:00:00.000Z", to: "2026-06-11T23:59:59.999Z" } });
  assert.deepEqual(validateContract(twoDay), []);
  assert.equal(twoDay.repo_metrics?.[0]?.window.bucket, "4h");
  assert.equal(twoDay.repo_metrics?.[0]?.series.length, 12);

  // 3 UTC days (72h) -> 6-hour buckets -> 12 bars.
  const threeDay = buildRangeContract({ ...common, range: { from: "2026-06-10T00:00:00.000Z", to: "2026-06-12T23:59:59.999Z" } });
  assert.deepEqual(validateContract(threeDay), []);
  assert.equal(threeDay.repo_metrics?.[0]?.window.bucket, "6h");
  assert.equal(threeDay.repo_metrics?.[0]?.series.length, 12);

  // 4 days falls back to whole-day buckets (the prior behavior, capped to 16 bars in the UI).
  const fourDay = buildRangeContract({ ...common, range: { from: "2026-06-10T00:00:00.000Z", to: "2026-06-13T23:59:59.999Z" } });
  assert.equal(fourDay.repo_metrics?.[0]?.window.bucket, "day");
  assert.equal(fourDay.repo_metrics?.[0]?.series.length, 4);
});

test("a range build parses each row's time a fixed number of times, however many chart bars it has", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const dayMs = 86_400_000;
  const from = Date.parse("2026-01-01T00:00:00.000Z");
  const parses = (days: number, rows: number): number => {
    const at = (i: number) => new Date(from + (i * days * dayMs) / rows).toISOString();
    const input = {
      sources: [source],
      items: Array.from({ length: rows }, (_, i) => itemRow({ item_id: i + 1, external_id: `I${i}`, updated_at: at(i) })),
      labels: [],
      edges: [],
      activities: Array.from({ length: rows }, (_, i) => activityRow({ external_id: `A${i}`, occurred_at: at(i), kind: "commit", action: "committed" })),
      generatedAt: new Date(from + days * dayMs).toISOString(),
      range: { from: new Date(from).toISOString(), to: new Date(from + days * dayMs - 1).toISOString() },
    };
    const nativeParse = Date.parse;
    let calls = 0;
    Date.parse = (value) => { calls += 1; return nativeParse(value); };
    try {
      const series = buildRangeContract(input).repo_metrics?.[0]?.series ?? [];
      assert.equal(series.length, days);
      assert.deepEqual(series.map((bar) => [bar.stats.commits, bar.stats.items_active]), series.map(() => [rows / days, rows / days]), "every row is in its own bar");
      return calls;
    } finally {
      Date.parse = nativeParse;
    }
  };
  // The difference leaves out the parses that do not depend on the rows.
  const perRow = (days: number) => (parses(days, 400) - parses(days, 200)) / 200;
  const [five, ten] = [perRow(5), perRow(10)];
  assert.ok(Math.abs(ten - five) < 1, `${five} parses per row with 5 bars, ${ten} with 10`);
});

test("openSqliteStoreReadOnly can read but cannot write or migrate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-range-"));
  const dbPath = join(dir, "store.db");
  try {
    const db = await openSqliteStore(dbPath);
    await db.ensureSource({ sourceId: "github:github.com", kind: "github", host: "github.com", displayName: "GitHub" }, "2026-06-01T00:00:00Z");
    const itemId = await db.upsertItem(item(), "test", "2026-06-01T00:00:00Z");
    await db.replaceLabels(itemId, [toLabel("state::ready")]);
    await db.upsertItem(item({ externalId: "PR_old", kind: "change_request", state: "merged", updatedAt: "2025-01-01T00:00:00Z" }), "test", "2026-06-01T00:00:00Z");
    await db.upsertEdge(edge(), "2026-06-01T00:00:00Z");
    await db.upsertActivity(activity(), "2026-06-01T00:00:00Z");
    await db.close();

    const ro = await openSqliteStoreReadOnly(dbPath);
    assert.equal((await ro.listSources()).length, 1);
    assert.equal((await ro.listLiveItems()).length, 2);
    assert.equal((await ro.listLabels()).length, 1);
    assert.equal((await ro.listLiveEdges()).length, 1);
    assert.equal((await ro.listActivities()).length, 1);
    await assert.rejects(
      ro.ensureSource({ sourceId: "x", kind: "github", host: "x", displayName: null }, "2026-06-01T00:00:00Z"),
      /readonly|read-only|attempt/i,
    );
    await ro.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite migrations from v4 backfill cached repo activity bounds and review-thread detail schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-bounds-migration-"));
  const dbPath = join(dir, "store.db");
  try {
    createLegacySqliteV4Store(dbPath);

    const db = await openSqliteStore(dbPath);
    const diag = await db.diagnostics();
    assert.equal(diag.schema_version, 14, "opening a v4 store applies later migrations");
    assert.equal((await db.overview(1)).tables.commit_files, 0, "including the commit file table, which starts empty");
    assert.equal((await db.overview(1)).tables.repo_activity_bounds, 1, "the summary table is backfilled once per repo");
    const bounds = await db.listRepoActivityBounds();
    assert.equal(bounds.length, 1);
    assert.equal(bounds[0]?.observed_since, "2026-01-01T05:00:00.000+08:00", "backfill preserves instant-earliest row text");
    assert.equal(bounds[0]?.last_activity_at, "2026-05-31T20:00:00.000-10:00", "backfill preserves instant-latest row text");
    await db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite migration recovers when item.body exists but user_version is still 8", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sb-body-migration-skew-"));
  const dbPath = join(dir, "store.db");
  try {
    createSqliteV8StoreWithAppliedBodyColumn(dbPath);

    const db = await openSqliteStore(dbPath);
    const diag = await db.diagnostics();
    assert.equal(diag.schema_version, 14, "opening advances the migration ledger after detecting the applied body column");
    const live = await db.listLiveItems();
    assert.deepEqual(live, []);
    await db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listRepoActivityBounds skips activity rows whose occurred_at does not parse (SQLite)", async () => {
  // occurred_at is stored as TEXT and upsertActivity does not validate it. An
  // unparsable instant makes julianday() NULL, which SQLite would sort FIRST for
  // the ascending bound — so the bad string could surface as observed_since. The
  // bounds query must skip such rows, matching the prior JS coverage helper.
  const dir = mkdtempSync(join(tmpdir(), "sb-bounds-"));
  const dbPath = join(dir, "store.db");
  try {
    const db = await openSqliteStore(dbPath);
    await db.ensureSource({ sourceId: "github:github.com", kind: "github", host: "github.com", displayName: "GitHub" }, "2026-06-01T00:00:00Z");
    await db.upsertActivity(activity({ externalId: "good", occurredAt: "2026-05-16T12:00:00Z" }), "2026-06-01T00:00:00Z");
    await db.upsertActivity(activity({ externalId: "bad", occurredAt: "not-a-timestamp" }), "2026-06-01T00:00:00Z");
    await db.close();

    const ro = await openSqliteStoreReadOnly(dbPath);
    const bounds = await ro.listRepoActivityBounds();
    assert.equal(bounds.length, 1, "one repo row");
    assert.equal(bounds[0]?.observed_since, "2026-05-16T12:00:00Z", "the unparsable row is skipped, not surfaced as the earliest bound");
    assert.equal(bounds[0]?.last_activity_at, "2026-05-16T12:00:00Z");
    await ro.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildRangeContract view=commits keeps commit rows and the change requests they name, and drops the rest", () => {
  const source: SourceRow = { source_id: "github:github.com", kind: "github", host: "github.com", display_name: "GitHub", last_success_at: null, last_status: "ok" };
  const items: ItemRow[] = [
    itemRow({ item_id: 1, external_id: "ISSUE_recent", updated_at: "2026-05-20T00:00:00Z" }),
    itemRow({ item_id: 2, external_id: "PR_old", kind: "change_request", iid: 2, title: "Old PR", body: "A long description.", state: "merged", state_raw: "MERGED", is_draft: false, created_at: "2025-01-01T00:00:00Z", updated_at: "2025-01-01T00:00:00Z", merged_at: "2025-01-02T00:00:00Z" }),
  ];
  const edges: EdgeRow[] = [
    { type: "closes", from_source_id: "github:github.com", from_external_id: "PR_old", to_source_id: "github:github.com", to_external_id: "ISSUE_recent", from_state: "merged", to_state: "open", lifecycle: "declared" },
  ];
  const commitWithChangeRequest = activityRow({
    external_id: "commit-1",
    kind: "commit",
    action: "committed",
    target_kind: "commit",
    target_source_id: null,
    target_external_id: null,
    target_iid: null,
    occurred_at: "2026-05-21T10:00:00Z",
    details: JSON.stringify({ sha: "abc", change_request: { ref: "github:github.com|PR_old", iid: 2 } }),
  });
  const activities: ActivityRow[] = [
    commitWithChangeRequest,
    activityRow({ external_id: "comment-1", kind: "comment", action: "commented", occurred_at: "2026-05-21T11:00:00Z" }),
  ];
  const base = {
    sources: [source],
    items,
    labels: [],
    edges,
    activities,
    reviewThreads: [],
    generatedAt: "2026-06-08T00:00:00Z",
    range: { from: "2026-05-01T00:00:00.000Z", to: "2026-05-31T23:59:59.999Z" },
  };
  const full = buildRangeContract(base);
  const slim = buildRangeContract({ ...base, view: "commits" });

  assert.deepEqual(full.range_query?.view, undefined, "the default shape does not name a view");
  assert.equal(full.items.find((it) => it.external_id === "PR_old")?.body, "A long description.", "the default shape keeps item bodies");
  assert.equal(slim.range_query?.view, "commits");
  assert.deepEqual(validateContract(slim), []);
  assert.deepEqual(slim.activities?.map((a) => a.external_id), ["commit-1"]);
  assert.deepEqual(slim.items.map((it) => it.external_id), ["PR_old"], "only the change request a commit names stays");
  assert.equal("body" in slim.items[0]!, false, "item bodies are only read by the Items detail");
  assert.deepEqual(slim.edges, []);
  assert.deepEqual(slim.review_threads, []);
  // Aggregates are still computed over the whole in-range set, so the daily
  // series and the repo roll-ups reconcile with the default shape.
  assert.deepEqual(slim.activity_daily, full.activity_daily);
  assert.deepEqual(slim.actor_directory, full.actor_directory);
  assert.deepEqual(slim.repo_metrics, full.repo_metrics);
  assert.deepEqual(slim.repo_stats, full.repo_stats);
  assert.ok(JSON.stringify(slim).length < JSON.stringify(full).length);
});
