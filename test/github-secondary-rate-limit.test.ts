// GitHub can answer a full sweep with a secondary rate limit although the hourly
// budget is not used up. The limit clears within minutes, so the sweep waits and
// reads the affected project and kind again instead of ending partial. The clock
// is faked: a test moves it, and checks what was requested before and after.
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { GitHubSource } from "../src/sources/github.ts";
import { makeGqlClient } from "../src/sources/graphql.ts";
import { makeRestClient } from "../src/sources/rest.ts";
import { syncSource } from "../src/sync-engine.ts";
import { openSqliteStore } from "../src/db/sqlite.ts";
import type { FetchResult } from "../src/sources/types.ts";

const START = Date.parse("2026-06-10T00:00:00Z");
const MINUTE = 60_000;
const DESC = { sourceId: "github:github.com", kind: "github", host: "github.com", displayName: null };

const originalFetch = globalThis.fetch;
beforeEach(() => { mock.timers.enable({ apis: ["setTimeout", "Date"], now: START }); });
afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = originalFetch;
});

interface Request {
  // "<repo> issue", "<repo> change_request", "<repo> facts", "<repo> rest <path>" or "tracker refs"
  read: string;
  cursor: string | null;
  at: number; // ms on the fake clock since the start of the test
}

// Answers every GitHub request of a sweep; `reply` may answer one itself, else
// it gets an empty but valid response.
function mockGitHub(reply: (request: Request) => Response | undefined): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    let request: Request;
    let fallback: unknown = [];
    if (url.pathname === "/graphql") {
      const { query, variables } = JSON.parse(String(init?.body));
      const kind = query.includes("object(oid:") ? "facts" : query.includes("pullRequests(") ? "change_request" : "issue";
      request = { read: query.includes("query TrackerRefs") ? "tracker refs" : `${variables.name} ${kind}`, cursor: variables.cursor ?? null, at: Date.now() - START };
      fallback = { data: { repository: { issues: connection([]), pullRequests: connection([]) } } };
    } else {
      const [, , , name, ...rest] = url.pathname.split("/");
      request = { read: `${name} rest ${rest.join("/")}`, cursor: null, at: Date.now() - START };
      if (rest.length === 0) fallback = { default_branch: "main" };
    }
    requests.push(request);
    return reply(request) ?? json(fallback);
  }) as typeof fetch;
  return requests;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const limited = (headers: Record<string, string> = {}) => json({ message: "You have exceeded a secondary rate limit" }, 403, headers);

function connection(ids: string[], cursor: string | null = null) {
  return {
    nodes: ids.map((id, i) => ({ id, number: i + 1, title: id, body: "", state: "OPEN", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", repository: { nameWithOwner: "example/a" } })),
    pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
  };
}
const issues = (ids: string[], cursor: string | null = null) => json({ data: { repository: { issues: connection(ids, cursor) } } });

function source(projects = ["example/a", "example/b"], withRest = false): GitHubSource {
  const rest = withRest ? makeRestClient("https://api.github.com", "fixture-token", "github") : null;
  return new GitHubSource(DESC, makeGqlClient("https://api.github.com/graphql", "fixture-token"), projects, rest);
}

// Lets every step that needs no clock finish.
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function advance(ms: number): Promise<void> {
  await settle();
  mock.timers.tick(ms);
  await settle();
}

// Moves the clock a minute at a time until `work` ends.
async function finish<T>(work: Promise<T>): Promise<T> {
  let done = false;
  void work.finally(() => { done = true; }).catch(() => {});
  for (let i = 0; i < 60 && !done; i++) await advance(MINUTE);
  assert.ok(done, "the sweep ends within an hour on the fake clock");
  return work;
}

const readsOf = (requests: Request[], read: string) => requests.filter((r) => r.read === read).map((r) => r.at);
const ids = (result: FetchResult) => result.records.map((r) => r.externalId);

test("without Retry-After a limited read waits one minute, then is read again from its first page", async () => {
  let hits = 0;
  const requests = mockGitHub((r) => {
    if (r.read !== "a issue") return undefined;
    if (r.cursor === null) return issues(["I1"], "next");
    return ++hits === 1 ? limited() : issues(["I2"]);
  });
  const sweep = source().fetch({ full: true, since: null });

  await advance(MINUTE - 1);
  assert.deepEqual(requests.map((r) => [r.read, r.cursor]), [["a issue", null], ["a issue", "next"]], "nothing else is requested during the wait");
  await advance(1);

  const result = await finish(sweep);
  assert.deepEqual(requests.slice(2, 4).map((r) => [r.read, r.cursor, r.at]), [["a issue", null, MINUTE], ["a issue", "next", MINUTE]]);
  assert.equal(result.complete, true);
  assert.equal(result.error, null);
  assert.deepEqual(ids(result), ["I1", "I2"], "the first attempt leaves no duplicate records");
});

test("Retry-After sets the wait", async () => {
  let hits = 0;
  const requests = mockGitHub((r) => (r.read === "a change_request" && ++hits === 1 ? limited({ "retry-after": "90" }) : undefined));
  const sweep = source().fetch({ full: true, since: null });

  await advance(90_000 - 1);
  assert.deepEqual(readsOf(requests, "a change_request"), [0]);
  await advance(1);
  const result = await finish(sweep);
  assert.deepEqual(readsOf(requests, "a change_request"), [0, 90_000]);
  assert.equal(result.complete, true);
});

test("when every attempt is limited the waits grow, the attempts end and the sweep is partial", async () => {
  const requests = mockGitHub((r) => (r.read.endsWith(" change_request") ? limited() : undefined));
  const result = await finish(source().fetch({ full: true, since: null }));

  assert.deepEqual(readsOf(requests, "a change_request"), [0, 1 * MINUTE, 3 * MINUTE, 7 * MINUTE], "waits of 1, 2 and 4 minutes");
  assert.deepEqual(readsOf(requests, "b change_request"), [7 * MINUTE], "the sweep has no wait left for a later project");
  assert.equal(result.complete, false);
  assert.equal(result.watermark, null);
  assert.match(result.error ?? "", /^example\/a change_request: .*secondary rate limit/);
});

test("a wait that the sweep cannot afford is not started", async () => {
  const requests = mockGitHub((r) => (r.read === "a issue" ? limited({ "retry-after": "3600" }) : undefined));
  const result = await finish(source().fetch({ full: true, since: null }));
  assert.deepEqual(readsOf(requests, "a issue"), [0]);
  assert.equal(result.complete, false);
});

test("without Retry-After an empty budget is waited out until its reset", async () => {
  let hits = 0;
  const reset = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String((START + 5 * MINUTE) / 1000) };
  const requests = mockGitHub((r) => (r.read === "a issue" && ++hits === 1 ? limited(reset) : undefined));
  const result = await finish(source().fetch({ full: true, since: null }));
  assert.deepEqual(readsOf(requests, "a issue"), [0, 5 * MINUTE]);
  assert.equal(result.complete, true);
});

test("a limited activity read, and a limited commit facts batch in it, are read again", async () => {
  const sha = "a".repeat(40);
  let comments = 0;
  let facts = 0;
  const requests = mockGitHub((r) => {
    if (r.read === "a rest issues/comments" && ++comments === 1) return limited();
    if (r.read === "a rest commits") return json([{ sha, parents: [], commit: { committer: { date: "2026-01-01T00:00:00Z" } } }]);
    if (r.read === "a facts") return ++facts === 1 ? limited() : json({ data: { repository: { c0: { additions: 3, deletions: 1 } } } });
    return undefined;
  });
  const result = await finish(source(["example/a"], true).fetch({ full: true, since: null }));
  assert.deepEqual(readsOf(requests, "a rest issues/comments"), [0, 1 * MINUTE]);
  assert.deepEqual(readsOf(requests, "a facts"), [1 * MINUTE, 3 * MINUTE]);
  assert.equal(result.complete, true);
  assert.deepEqual((result.records[0]!.payload as any).stats, { additions: 3, deletions: 1 });
});

test("a limited tracker lookup reads the project's issues again", async () => {
  const body = "## Phase table\n\n- [ ] **A** First item: #2\n";
  let lookups = 0;
  const requests = mockGitHub((r) => {
    if (r.read === "a issue") {
      const conn = connection(["I1"]);
      return json({ data: { repository: { issues: { ...conn, nodes: [{ ...conn.nodes[0], body }] } } } });
    }
    if (r.read === "tracker refs") return ++lookups === 1 ? limited() : json({ data: { t0: { issueOrPullRequest: { id: "I2", state: "OPEN" } } } });
    return undefined;
  });
  const result = await finish(source(["example/a"]).fetch({ full: true, since: null }));
  assert.equal(lookups, 2);
  assert.deepEqual(readsOf(requests, "a issue"), [0, MINUTE]);
  assert.equal(result.complete, true);
});

test("an incremental sync does not wait", async () => {
  const requests = mockGitHub((r) => (r.read === "a issue" ? limited() : undefined));
  const result = await finish(source().fetch({ full: false, since: "2026-06-01T00:00:00Z" }));
  assert.deepEqual(readsOf(requests, "a issue"), [0]);
  assert.deepEqual(readsOf(requests, "b issue"), [0]);
  assert.equal(result.complete, false);
});

test("unseen items are removed after a successful second read, and kept when every attempt failed", async () => {
  const db = await openSqliteStore(":memory:");
  try {
    const sweep = async () => finish(syncSource(db, source(["example/a"]), null, { full: true, dryRun: false }));
    mockGitHub((r) => (r.read === "a issue" ? issues(["I1", "I2"]) : undefined));
    assert.equal((await sweep()).itemsSeen, 2);

    mockGitHub((r) => (r.read === "a issue" ? limited() : undefined));
    const failed = await sweep();
    assert.deepEqual([failed.status, failed.softDeleted], ["partial", 0]);

    let hits = 0;
    mockGitHub((r) => (r.read !== "a issue" ? undefined : ++hits === 1 ? limited() : issues(["I1"])));
    const recovered = await sweep();
    assert.deepEqual([recovered.status, recovered.softDeleted], ["ok", 1]);
  } finally {
    await db.close();
  }
});
