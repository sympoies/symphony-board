import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubSource } from "../src/sources/github.ts";
import { GitLabSource } from "../src/sources/gitlab.ts";
import { openSqliteStore } from "../src/db/sqlite.ts";
import { syncSource } from "../src/sync-engine.ts";
import { GqlResponseError, type GqlClient } from "../src/sources/graphql.ts";
import type { RestClient } from "../src/sources/rest.ts";
import type { SourceDescriptor, RawRecord } from "../src/sources/types.ts";
import { PROVIDER_BODY_MAX_CHARS, PROVIDER_BODY_TRUNCATED_SUFFIX } from "../src/model/text.ts";

const DESC: SourceDescriptor = { sourceId: "github:github.com", kind: "github", host: "github.com", displayName: null };

// Run a body with SYNC_RESOLVE_CONCURRENCY set, restoring it afterwards so the
// per-item resolve concurrency bound can be exercised without leaking the
// setting across tests in this file.
async function withResolveConcurrency(value: string, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.SYNC_RESOLVE_CONCURRENCY;
  process.env.SYNC_RESOLVE_CONCURRENCY = value;
  try {
    await fn();
  } finally {
    if (prev === undefined) delete process.env.SYNC_RESOLVE_CONCURRENCY;
    else process.env.SYNC_RESOLVE_CONCURRENCY = prev;
  }
}

function issueNode(id: string, updatedAt: string) {
  return {
    __typename: "Issue", id, number: 1, title: id, body: `${id} body`, url: `https://x/${id}`, state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z", updatedAt, closedAt: null, stateReason: null,
    author: { login: "a" }, repository: { nameWithOwner: "o/r" },
    labels: { nodes: [] }, comments: { totalCount: 0 }, reactions: { totalCount: 0 },
    closedByPullRequestsReferences: { nodes: [] },
  };
}

function hasGraphqlCostSelection(query: string): boolean {
  return query.includes("rateLimit { cost remaining used resetAt }");
}

// A fake gql that serves one page of two issues (a fresh one and a stale one)
// and an empty PR connection. The issue list is UPDATED_AT desc, as the real
// query requests, so the incremental early-stop can fire on the stale node.
const gql: GqlClient = (async (query: string) => {
  if (query.includes("pullRequests(")) {
    return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }
  return {
    repository: {
      issues: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [issueNode("I_fresh", "2026-06-10T00:00:00Z"), issueNode("I_stale", "2026-01-01T00:00:00Z")],
      },
    },
  };
}) as GqlClient;

function isGitHubCommentActivityPath(path: string): boolean {
  return path === "repos/o/r/issues/comments" || path === "repos/o/r/pulls/comments";
}

test("incremental fetch stops at the first record older than the watermark", async () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const res = await src.fetch({ since: "2026-03-01T00:00:00Z", full: false });
  const ids = res.records.map((r) => r.externalId);
  assert.deepEqual(ids, ["I_fresh"], "the stale issue (older than the watermark) is not fetched");
  assert.equal(res.complete, true);
});

test("a full sweep ignores the watermark and fetches everything", async () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  // Even with a `since` supplied, full:true nulls it inside the source.
  const res = await src.fetch({ since: "2026-03-01T00:00:00Z", full: true });
  const ids = res.records.map((r) => r.externalId).sort();
  assert.deepEqual(ids, ["I_fresh", "I_stale"], "full sweep keeps the stale issue too");
  assert.equal(res.watermark, "2026-06-10T00:00:00Z", "watermark is the max updatedAt seen");
});

test("GitHub incremental PR fetch probes update metadata and resolves only fresh details", async () => {
  const calls: Array<{ query: string; vars: Record<string, unknown> }> = [];
  const richFresh = {
    ...prNode("PR_fresh", "OPEN", "MERGEABLE"),
    number: 10,
    updatedAt: "2026-06-10T00:00:00Z",
  };
  const incrementalGql: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    calls.push({ query, vars: vars ?? {} });
    if (/\bpullRequest\s*\(/.test(query)) {
      assert.equal(vars?.number, 10, "only the fresh PR is resolved through the rich detail query");
      return { repository: { pullRequest: richFresh } };
    }
    if (query.includes("pullRequests(")) {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { id: "PR_fresh", number: 10, updatedAt: "2026-06-10T00:00:00Z" },
              { id: "PR_stale", number: 11, updatedAt: "2026-01-01T00:00:00Z" },
            ],
          },
        },
      };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;

  const src = new GitHubSource(DESC, incrementalGql, ["o/r"]);
  const res = await src.fetch({ since: "2026-03-01T00:00:00Z", full: false });

  const probe = calls.find((call) => call.query.includes("pullRequests("));
  assert.ok(probe, "incremental fetch performs a PR update probe");
  assert.doesNotMatch(
    probe.query,
    /reviewThreads|timelineItems|statusCheckRollup|closingIssuesReferences/,
    "the per-repo incremental probe does not expand expensive nested PR connections",
  );
  assert.ok(hasGraphqlCostSelection(probe.query), "the incremental probe keeps GraphQL cost telemetry observable");
  assert.equal(calls.filter((call) => /\bpullRequest\s*\(/.test(call.query)).length, 1);
  assert.deepEqual(res.records.map((record) => record.externalId), ["PR_fresh"]);
  assert.equal(src.normalize(res.records[0]!)?.item?.body, "PR_fresh body", "the resolved record keeps the full canonical payload");
  assert.equal(res.watermark, "2026-06-10T00:00:00Z");
  assert.equal(res.complete, true);
});

test("GitHub incremental PR detail failure keeps successful records and retries from the prior watermark", async () => {
  let failOlderDetail = true;
  const detailNumbers: number[] = [];
  const incrementalGql: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    if (/\bpullRequest\s*\(/.test(query)) {
      const number = Number(vars?.number);
      detailNumbers.push(number);
      if (number === 11 && failOlderDetail) throw new Error("temporary detail failure");
      return {
        repository: {
          pullRequest: {
            ...prNode(number === 11 ? "PR_failed" : "PR_fresh", "OPEN", "MERGEABLE"),
            number,
            updatedAt: number === 11 ? "2026-06-09T00:00:00Z" : "2026-06-10T00:00:00Z",
          },
        },
      };
    }
    if (query.includes("pullRequests(")) {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { id: "PR_fresh", number: 10, updatedAt: "2026-06-10T00:00:00Z" },
              { id: "PR_failed", number: 11, updatedAt: "2026-06-09T00:00:00Z" },
            ],
          },
        },
      };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;

  const src = new GitHubSource(DESC, incrementalGql, ["o/r"]);
  const res = await src.fetch({ since: "2026-03-01T00:00:00Z", full: false });

  assert.deepEqual(res.records.map((record) => record.externalId), ["PR_fresh"]);
  assert.equal(res.watermark, null, "a partial PR resolve retains the stored source watermark");
  assert.equal(res.complete, false);
  assert.match(res.error ?? "", /o\/r #11 incremental detail: temporary detail failure/);

  failOlderDetail = false;
  const retry = await src.fetch({ since: "2026-03-01T00:00:00Z", full: false });
  assert.deepEqual(retry.records.map((record) => record.externalId), ["PR_fresh", "PR_failed"]);
  assert.equal(retry.watermark, "2026-06-10T00:00:00Z");
  assert.equal(retry.complete, true);
  assert.equal(detailNumbers.filter((number) => number === 11).length, 2, "the failed PR is retried on the next incremental");
});

test("a GitHub incremental sweep that stops at the pull request page cap is partial and holds the watermark", async () => {
  const at = (index: number) => new Date(Date.parse("2026-06-10T00:00:00Z") - index * 1000).toISOString();
  const prs = Array.from({ length: 2101 }, (_, i) => ({ ...prNode(`PR_${i}`, "OPEN", "MERGEABLE"), number: i + 1, updatedAt: at(i) }));
  const manyPrs: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    if (/\bpullRequest\s*\(/.test(query)) return { repository: { pullRequest: prs[Number(vars?.number) - 1] } };
    if (query.includes("pullRequests(")) {
      const start = Number(vars?.cursor ?? 0);
      const end = start + 50;
      return { repository: { pullRequests: { pageInfo: { hasNextPage: end < prs.length, endCursor: String(end) }, nodes: prs.slice(start, end) } } };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;

  const src = new GitHubSource(DESC, manyPrs, ["o/r"]);
  const capped = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(capped.complete, false, "101 changed pull requests were not read");
  assert.match(capped.error ?? "", /o\/r change_request: stopped after 2000 records with more pages left/);
  assert.equal(capped.watermark, null, "the unread pull requests are newer than the stored watermark, so it is held");

  const full = await src.fetch({ since: "2026-06-01T00:00:00Z", full: true });
  assert.equal(full.records.length, prs.length, "the next full sweep reads the pull requests past the cap");
  assert.equal(full.complete, true);
  assert.equal(full.watermark, at(0));
});

test("GitHub item queries request provider body text", async () => {
  const queries: string[] = [];
  const gql: GqlClient = (async (query: string) => {
    queries.push(query);
    if (query.includes("pullRequests(")) {
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  await src.fetch({ since: null, full: true });
  assert.match(queries.find((q) => q.includes("issues(")) ?? "", /\bbody\b/, "issue query selects body");
  assert.match(queries.find((q) => q.includes("pullRequests(")) ?? "", /\bbody\b/, "PR query selects body");
});

test("GitHub item queries request GraphQL rate-limit cost", async () => {
  const queries: string[] = [];
  const gql: GqlClient = (async (query: string) => {
    queries.push(query);
    if (query.includes("pullRequests(")) {
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  await src.fetch({ since: null, full: true });
  assert.ok(hasGraphqlCostSelection(queries.find((q) => q.includes("issues(")) ?? ""), "issue query selects GraphQL rate-limit cost");
  assert.ok(hasGraphqlCostSelection(queries.find((q) => q.includes("pullRequests(")) ?? ""), "PR query selects GraphQL rate-limit cost");
});

test("GitHub PR queries request the list-bubble comment aggregate", async () => {
  const queries: string[] = [];
  const gql: GqlClient = (async (query: string) => {
    queries.push(query);
    if (query.includes("pullRequests(")) {
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  await src.fetch({ since: null, full: true });
  assert.match(queries.find((q) => q.includes("pullRequests(")) ?? "", /\btotalCommentsCount\b/, "PR query selects GitHub's PR-list comment count");
});

test("GitHub provider bodies are bounded before canonical projection", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "issue",
    externalId: "ISSUE_BIG_BODY",
    apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z",
    contentHash: "h",
    payload: { ...issueNode("ISSUE_BIG_BODY", "2026-06-01T00:00:00Z"), body: ` ${"x".repeat(PROVIDER_BODY_MAX_CHARS + 100)} ` },
  };
  const body = src.normalize(raw)!.item!.body;
  assert.equal(body?.length, PROVIDER_BODY_MAX_CHARS);
  assert.ok(body?.endsWith(PROVIDER_BODY_TRUNCATED_SUFFIX));
});

test("GitHub fetch and normalize includes commit and repository activity from REST", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "repos/o/r") {
      return { default_branch: "main" } as T;
    }
    if (path === "repos/o/r/commits") {
      return (params?.page === 1
        ? [
            {
              sha: "abcdef123456",
              html_url: "https://github.com/o/r/commit/abcdef123456",
              commit: {
                message: "Ship activity feed\n\nBody",
                author: { name: "A", email: "octo@example.com", date: "2026-06-09T10:00:00Z" },
                committer: { name: "A", date: "2026-06-09T10:00:00Z" },
              },
              author: { login: "octocat" },
            },
          ]
        : []) as T;
    }
    if (path === "repos/o/r/activity") {
      // The real repository-activity shape: timestamp / activity_type / actor
      // (NOT pushed_at / push_type / pusher — those never existed on the wire).
      return [
        {
          activity_type: "push",
          ref: "refs/heads/main",
          before: "1111111",
          after: "2222222",
          timestamp: "2026-06-09T11:00:00Z",
          actor: { login: "octocat" },
        },
      ] as T;
    }
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  const activityBundles = res.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!);
  assert.equal(activityBundles.length, 2);
  assert.deepEqual(activityBundles.map((b) => b.activities[0]!.kind).sort(), ["branch", "commit"]);
  assert.ok(calls.some((c) => c.path === "repos/o/r"));
  assert.ok(calls.some((c) => c.path === "repos/o/r/commits" && c.params?.since === "2026-06-01T00:00:00Z"));
  assert.ok(calls.some((c) => c.path === "repos/o/r/activity" && c.params?.time_period === "month"));
  // The linked account login wins over the commit email, and the push reuses it.
  const commit = activityBundles.find((b) => b.activities[0]!.kind === "commit")!.activities[0]!;
  assert.equal(commit.actorKey, "provider-user:github:github.com:octocat");
  assert.deepEqual(commit.details, {
    sha: "abcdef123456",
    message: "Ship activity feed",
    body: "Body",
    branch: "main",
    ref: "refs/heads/main",
    default_branch: "main",
  });
  const push = activityBundles.find((b) => b.activities[0]!.kind === "branch")!.activities[0]!;
  assert.equal(push.actorKey, "provider-user:github:github.com:octocat");
  assert.equal(push.url, "https://github.com/o/r/compare/1111111...2222222");
});

test("a full sweep backfills a year window and reads the cursor-paginated activity surface once", async () => {
  // An active repo can exceed 1000 commits per year, so a fresh-DB rebuild needs
  // >10 commit pages (issue context: nils-cli at ~1006 commits per 365d). The
  // repository-activity endpoint is cursor-paginated through the Link header
  // and ignores `page`, so it is read exactly once — re-requesting "page 2"
  // would re-serve the same newest 100 events.
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const fullPage = (path: string, page: number): unknown[] =>
    Array.from({ length: 100 }, (_, i) =>
      path === "repos/o/r/commits"
        ? {
            sha: `sha-${page}-${i}`,
            html_url: `https://github.com/o/r/commit/sha-${page}-${i}`,
            commit: { message: "m", author: { name: "A", date: "2026-06-09T10:00:00Z" }, committer: { name: "A", date: "2026-06-09T10:00:00Z" } },
          }
        : { activity_type: "push", ref: "refs/heads/main", before: `b${page}${i}`, after: `a${page}${i}`, timestamp: "2026-06-09T11:00:00Z", actor: { login: "octocat" } },
    );
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    return fullPage(path, Number(params?.page ?? 0)) as T;
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  await src.fetch({ since: null, full: true });
  assert.ok(
    calls.some((c) => c.path === "repos/o/r/activity" && c.params?.time_period === "year"),
    "a full sweep asks the activity surface for the full year window",
  );
  assert.equal(calls.filter((c) => c.path === "repos/o/r/commits").length, 20, "commits page to 2000 per project");
  assert.equal(calls.filter((c) => c.path === "repos/o/r/activity").length, 1, "the activity surface is read once per sweep");
});

test("GitHub fetch and normalize includes issue and pull request comments from REST", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/activity") return [] as T;
    if (path === "repos/o/r/commits") return [] as T;
    if (path === "repos/o/r/issues/comments") {
      return [
        {
          id: 101,
          node_id: "IC_kwDO_issue",
          html_url: "https://github.com/o/r/issues/7#issuecomment-101",
          issue_url: "https://api.github.com/repos/o/r/issues/7",
          created_at: "2026-06-09T12:00:00Z",
          updated_at: "2026-06-09T12:10:00Z",
          user: { login: "alice", html_url: "https://github.com/alice", type: "User" },
          author_association: "MEMBER",
        },
      ] as T;
    }
    if (path === "repos/o/r/pulls/comments") {
      return [
        {
          id: 202,
          node_id: "PRRC_kwDO_review",
          html_url: "https://github.com/o/r/pull/8#discussion_r202",
          pull_request_url: "https://api.github.com/repos/o/r/pulls/8",
          created_at: "2026-06-10T12:20:00Z",
          updated_at: "2026-06-10T12:21:00Z",
          user: { login: "review-maintainability", html_url: "https://github.com/apps/review-maintainability", type: "Bot" },
          path: "src/sources/github.ts",
          line: 42,
          side: "RIGHT",
        },
      ] as T;
    }
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  const comments = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "comment");

  assert.equal(comments.length, 2);
  assert.equal(res.watermark, "2026-06-10T12:21:00Z", "comment updated_at advances the incremental watermark");
  assert.ok(calls.some((c) => c.path === "repos/o/r/issues/comments" && c.params?.since === "2026-06-01T00:00:00Z" && c.params?.sort === "updated"));
  assert.ok(calls.some((c) => c.path === "repos/o/r/pulls/comments" && c.params?.since === "2026-06-01T00:00:00Z" && c.params?.sort === "updated"));

  const issue = comments.find((a) => a.targetKind === "issue")!;
  assert.equal(issue.action, "commented");
  assert.equal(issue.targetIid, 7);
  assert.equal(issue.url, "https://github.com/o/r/issues/7#issuecomment-101");
  assert.equal(issue.actor, "alice");
  assert.equal(issue.actorKey, "provider-user:github:github.com:alice");
  assert.equal(issue.occurredAt, "2026-06-09T12:00:00Z");
  assert.deepEqual(issue.details, {
    comment_id: 101,
    node_id: "IC_kwDO_issue",
    updated_at: "2026-06-09T12:10:00Z",
    author_association: "MEMBER",
    actor_profile_url: "https://github.com/alice",
    actor_type: "User",
  });

  const review = comments.find((a) => a.targetKind === "change_request")!;
  assert.equal(review.action, "commented");
  assert.equal(review.targetIid, 8);
  assert.equal(review.url, "https://github.com/o/r/pull/8#discussion_r202");
  assert.equal(review.actor, "review-maintainability");
  assert.equal(review.actorKey, "provider-user:github:github.com:review-maintainability");
  assert.equal(review.occurredAt, "2026-06-10T12:20:00Z");
  assert.deepEqual(review.details, {
    comment_id: 202,
    node_id: "PRRC_kwDO_review",
    updated_at: "2026-06-10T12:21:00Z",
    actor_profile_url: "https://github.com/apps/review-maintainability",
    actor_type: "Bot",
    path: "src/sources/github.ts",
    line: 42,
    side: "RIGHT",
  });
});

// --- multi-branch commit expansion (side branches via push events + compare) --

// Shared fixtures for the GitHub expansion tests: one commit that lives on the
// default feed and one that only exists on side branches.
const ghMainCommit = {
  sha: "aaa111",
  html_url: "https://github.com/o/r/commit/aaa111",
  commit: {
    message: "On main",
    author: { name: "A", email: "octo@example.com", date: "2026-06-09T10:00:00Z" },
    committer: { name: "A", date: "2026-06-09T10:00:00Z" },
  },
  author: { login: "octocat" },
};
const ghSideCommit = {
  sha: "bbb222",
  html_url: "https://github.com/o/r/commit/bbb222",
  commit: {
    message: "On branches",
    author: { name: "A", email: "octo@example.com", date: "2026-06-09T11:30:00Z" },
    committer: { name: "A", date: "2026-06-09T11:30:00Z" },
  },
  author: { login: "octocat" },
};
const ghPush = (ref: string, timestamp: string, activityType = "push") => ({
  activity_type: activityType,
  ref,
  before: "1111111",
  after: "2222222",
  timestamp,
  actor: { login: "octocat" },
});

test("GitHub fetch expands live side branches via compare and merges branch membership by sha", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? [ghMainCommit] : []) as T;
    if (path === "repos/o/r/activity") {
      return [
        ghPush("refs/heads/main", "2026-06-09T10:00:01Z"), // default branch: never compared
        ghPush("refs/heads/feature-x", "2026-06-09T11:31:00Z"), // live side branch
        ghPush("refs/heads/feature/y", "2026-06-09T11:32:00Z"), // slash in the branch name
        ghPush("refs/heads/stale", "2026-05-01T00:00:00Z"), // pushed before the watermark
        ghPush("refs/heads/gone", "2026-06-09T11:33:00Z", "branch_deletion"), // deleted: skipped
        ghPush("refs/tags/v1", "2026-06-09T11:34:00Z"), // tag: skipped
      ] as T;
    }
    if (path === "repos/o/r/compare/main...feature-x") return { commits: [ghSideCommit] } as T;
    // A side branch can also carry a commit the default feed already saw (e.g.
    // a merge that landed mid-sweep) — membership must union, not duplicate.
    if (path === "repos/o/r/compare/main...feature%2Fy") return { commits: [ghSideCommit, ghMainCommit] } as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);

  const comparePaths = calls.filter((c) => c.path.startsWith("repos/o/r/compare/")).map((c) => c.path).sort();
  assert.deepEqual(
    comparePaths,
    ["repos/o/r/compare/main...feature%2Fy", "repos/o/r/compare/main...feature-x"],
    "only live side branches pushed since the watermark are compared",
  );

  const commits = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit");
  assert.equal(commits.length, 2, "branch feeds merge by sha into one record per commit");

  const main = commits.find((a) => (a.details as any).sha === "aaa111")!;
  assert.deepEqual(main.details, {
    sha: "aaa111",
    message: "On main",
    branch: "main",
    ref: "refs/heads/main",
    branches: ["main", "feature/y"],
    refs: ["refs/heads/main", "refs/heads/feature/y"],
    default_branch: "main",
  });

  const side = commits.find((a) => (a.details as any).sha === "bbb222")!;
  assert.deepEqual(side.details, {
    sha: "bbb222",
    message: "On branches",
    branch: "feature-x",
    ref: "refs/heads/feature-x",
    branches: ["feature-x", "feature/y"],
    refs: ["refs/heads/feature-x", "refs/heads/feature/y"],
    default_branch: "main",
  });
});

test("a GitHub full sweep compares side branches from the whole activity window", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return [] as T;
    if (path === "repos/o/r/activity") {
      return [ghPush("refs/heads/feature-x", "2025-09-01T00:00:00Z")] as T;
    }
    if (path === "repos/o/r/compare/main...feature-x") return { commits: [ghSideCommit] } as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: true });
  assert.ok(
    calls.some((c) => c.path === "repos/o/r/compare/main...feature-x"),
    "with no watermark, any branch pushed inside the activity window is compared",
  );
  const commit = res.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!.activities[0]!).find((a) => a.kind === "commit")!;
  assert.equal((commit.details as any).branch, "feature-x");
});

test("a side branch deleted before its compare is skipped without failing the sweep", async () => {
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? [ghMainCommit] : []) as T;
    if (path === "repos/o/r/activity") {
      return [ghPush("refs/heads/feature-x", "2026-06-09T11:31:00Z")] as T;
    }
    if (path === "repos/o/r/compare/main...feature-x") throw new Error("REST HTTP 404: Not Found");
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true, "a vanished side branch is branch lifecycle, not an incomplete sweep");
  const commits = res.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!.activities[0]!).filter((a) => a.kind === "commit");
  assert.deepEqual(commits.map((a) => (a.details as any).sha), ["aaa111"], "the default feed still lands");
});

test("a failed GitHub default-branch lookup holds the watermark, and the next incremental reads the side branch", async () => {
  let failing = true;
  const rest: RestClient = async <T = any>(path: string): Promise<T> => {
    if (path === "repos/o/r") {
      if (failing) throw new Error("REST HTTP 500: Server Error");
      return { default_branch: "main" } as T;
    }
    if (path === "repos/o/r/commits") return [ghMainCommit] as T;
    if (path === "repos/o/r/activity") return [ghPush("refs/heads/feature-x", "2026-06-09T11:31:00Z")] as T;
    if (path === "repos/o/r/compare/main...feature-x") return { commits: [ghSideCommit] } as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, false, "side branches cannot be compared without the default branch");
  assert.match(res.error ?? "", /o\/r activity: REST HTTP 500/);
  assert.equal(res.watermark, null);

  failing = false;
  const retry = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  const commits = retry.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!.activities[0]!).filter((a) => a.kind === "commit");
  assert.deepEqual(commits.map((a) => (a.details as any).sha).sort(), ["aaa111", "bbb222"]);
  assert.equal(retry.complete, true);
  assert.equal(retry.watermark, "2026-06-10T00:00:00Z");
});

test("a GitHub repository with no commits yet completes its sweep with no commit activity", async () => {
  const rest: RestClient = async <T = any>(path: string): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") throw new Error("REST HTTP 409: Git Repository is empty.");
    if (path === "repos/o/r/activity") return [] as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, true, "an empty repository is a complete sweep, not a failed one");
  assert.equal(res.error, null);
  const commits = res.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!.activities[0]!).filter((a) => a.kind === "commit");
  assert.deepEqual(commits, []);
});

test("a GitHub commit-list 409 other than an empty repository still fails the sweep", async () => {
  const rest: RestClient = async <T = any>(path: string): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") throw new Error("REST HTTP 409: Conflict");
    if (path === "repos/o/r/activity") return [] as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, false);
  assert.match(res.error ?? "", /o\/r activity: REST HTTP 409: Conflict/);
  assert.equal(res.watermark, null, "the watermark is held so the next incremental reads the missed activity");
});

test("a pre-expansion GitHub commit payload (defaultBranch, no branches) replays unchanged", () => {
  // Stored raw is immutable history: payloads written before the multi-branch
  // expansion only carry `defaultBranch`, and normalize must keep emitting the
  // exact pre-expansion details shape for them.
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "activity",
    externalId: "commit:o%2Fr:0ddba11",
    apiVersion: "github.graphql.v4.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "github_commit",
      project: "o/r",
      defaultBranch: "main",
      commit: {
        sha: "0ddba11",
        html_url: "https://github.com/o/r/commit/0ddba11",
        commit: { message: "Old shape", author: { name: "A", date: "2026-06-09T10:00:00Z" }, committer: { name: "A", date: "2026-06-09T10:00:00Z" } },
        author: { login: "octocat" },
      },
    },
  };
  assert.deepEqual(src.normalize(raw)!.activities[0]!.details, {
    sha: "0ddba11",
    message: "Old shape",
    branch: "main",
    ref: "refs/heads/main",
    default_branch: "main",
  });
});

test("a GitHub commit row says when it is a merge and names the default branch", () => {
  // A merge carries no line counts by design, which made it indistinguishable
  // from a commit whose counts could not be read; and `details.branch` is the
  // commit's PRIMARY branch, so a side-branch-only commit hid which branch the
  // repository's default is. Both facts are already in the stored payload.
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const commitRaw = (sha: string, parents: number, extra: Record<string, unknown>): RawRecord => ({
    entityKind: "activity",
    externalId: `commit:o%2Fr:${sha}`,
    apiVersion: "github.graphql.v4.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "github_commit",
      project: "o/r",
      ...extra,
      commit: {
        sha,
        html_url: `https://github.com/o/r/commit/${sha}`,
        commit: { message: "Subject", author: { name: "A", date: "2026-06-09T10:00:00Z" }, committer: { name: "A", date: "2026-06-09T10:00:00Z" } },
        author: { login: "octocat" },
        parents: Array.from({ length: parents }, (_, i) => ({ sha: `000000${i}` })),
      },
    },
  });
  const details = (raw: RawRecord) => src.normalize(raw)!.activities[0]!.details as Record<string, unknown>;

  const merge = details(commitRaw("aaa0001", 2, { defaultBranch: "main", branches: ["main"] }));
  assert.equal(merge.merge, true);
  assert.equal(merge.default_branch, "main");

  const plain = details(commitRaw("aaa0002", 1, { defaultBranch: "main", branches: ["main"] }));
  assert.ok(!("merge" in plain), "absent, not false: only a merge carries the key");
  assert.equal(plain.default_branch, "main");

  const side = details(commitRaw("aaa0003", 1, { defaultBranch: "main", branches: ["feature-x"] }));
  assert.equal(side.branch, "feature-x", "the primary branch is still the side branch");
  assert.equal(side.default_branch, "main", "and the default branch is named beside it");

  const unknown = details(commitRaw("aaa0004", 1, {}));
  assert.ok(!("default_branch" in unknown), "a payload that never read the default branch says nothing");
});

test("GitHub commit line counts batch through one GraphQL query and skip merges", async () => {
  // Neither REST commit feed carries `stats`, so the counts come from an
  // aliased GraphQL lookup. A merge commit must never be asked for: its counts
  // are the diff against the first parent, so a range that sums them counts the
  // merged branch twice.
  const solo = { ...ghMainCommit, parents: [{ sha: "0000001" }] };
  const merge = {
    sha: "ccc333",
    html_url: "https://github.com/o/r/commit/ccc333",
    commit: {
      message: "Merge pull request #7",
      author: { name: "A", email: "octo@example.com", date: "2026-06-09T12:00:00Z" },
      committer: { name: "A", date: "2026-06-09T12:00:00Z" },
    },
    author: { login: "octocat" },
    parents: [{ sha: "0000001" }, { sha: "0000002" }],
  };
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? [solo, merge] : []) as T;
    if (path === "repos/o/r/activity") return [] as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };
  const statsQueries: string[] = [];
  const statsGql: GqlClient = (async (query: string) => {
    if (query.includes("object(oid:")) {
      statsQueries.push(query);
      assert.ok(hasGraphqlCostSelection(query), "the batch reports its rate-limit cost like every other query");
      return { repository: { c0: { oid: "aaa111", additions: 12, deletions: 4 } } };
    }
    return gql(query);
  }) as GqlClient;

  const src = new GitHubSource(DESC, statsGql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);
  assert.equal(statsQueries.length, 1, "every sha of the sweep is read in ONE round trip");
  assert.match(statsQueries[0]!, /c0: object\(oid:"aaa111"\)/);
  // The merge is in the document for its pull request (see the next test), but
  // its line counts are never selected.
  assert.doesNotMatch(
    statsQueries[0]!.split("\n").find((line) => line.includes('oid:"ccc333"')) ?? "",
    /additions|deletions/,
    "the merge commit's counts are never asked for",
  );

  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  const soloDetails = details.find((d) => d.sha === "aaa111")!;
  assert.equal(soloDetails.additions, 12);
  assert.equal(soloDetails.deletions, 4);
  const mergeDetails = details.find((d) => d.sha === "ccc333")!;
  assert.ok(!("additions" in mergeDetails) && !("deletions" in mergeDetails), "a merge row carries no line counts");
});

test("the GitHub commit batch also reads the pull request each commit belongs to, merges included", async () => {
  // The batch that reads line counts already fetches every commit object, so
  // the association rides in it. A merge is skipped for COUNTS (its diff is
  // against the first parent) but it still belongs to a pull request, so it
  // has to be in the document — without the count selection.
  const solo = { ...ghMainCommit, parents: [{ sha: "0000001" }] };
  const direct = { ...ghMainCommit, sha: "ddd444", html_url: "https://github.com/o/r/commit/ddd444", parents: [{ sha: "0000001" }] };
  const unresolved = { ...ghMainCommit, sha: "eee555", html_url: "https://github.com/o/r/commit/eee555", parents: [{ sha: "0000001" }] };
  const crowded = { ...ghMainCommit, sha: "fff666", html_url: "https://github.com/o/r/commit/fff666", parents: [{ sha: "0000001" }] };
  const merge = {
    sha: "ccc333",
    html_url: "https://github.com/o/r/commit/ccc333",
    commit: {
      message: "Merge pull request #7",
      author: { name: "A", email: "octo@example.com", date: "2026-06-09T12:00:00Z" },
      committer: { name: "A", date: "2026-06-09T12:00:00Z" },
    },
    author: { login: "octocat" },
    parents: [{ sha: "0000001" }, { sha: "0000002" }],
  };
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? [solo, direct, merge, unresolved, crowded] : []) as T;
    if (path === "repos/o/r/activity") return [] as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };
  const queries: string[] = [];
  const pr = (id: string, number: number, extra: Record<string, unknown> = {}) => ({
    id,
    number,
    state: "MERGED",
    mergeCommit: null,
    repository: { nameWithOwner: "o/r" },
    ...extra,
  });
  const batchGql: GqlClient = (async (query: string) => {
    if (query.includes("object(oid:")) {
      queries.push(query);
      return {
        repository: {
          // Two candidates in GraphQL shape, the right one second: what reaches
          // the row depends on `state` and `mergeCommit.oid` surviving the trip
          // into the stored payload, not only on the choosing rule.
          c0: { oid: "aaa111", additions: 12, deletions: 4, associatedPullRequests: { totalCount: 2, nodes: [pr("PR_5", 5, { state: "OPEN" }), pr("PR_6", 6)] } },
          c1: { oid: "ddd444", additions: 1, deletions: 1, associatedPullRequests: { totalCount: 1, nodes: [pr("PR_F", 9, { repository: { nameWithOwner: "fork/r" } })] } },
          c2: { oid: "ccc333", associatedPullRequests: { totalCount: 2, nodes: [pr("PR_8", 8), pr("PR_7", 7, { mergeCommit: { oid: "ccc333" } })] } },
          // An oid GitHub cannot resolve: no answer for this commit, and no
          // effect on the others in the batch.
          c3: null,
          // More pull requests than were read, none of them this repository's.
          c4: { oid: "fff666", additions: 2, deletions: 2, associatedPullRequests: { totalCount: 7, nodes: [pr("PR_G", 1, { repository: { nameWithOwner: "fork/r" } })] } },
        },
      };
    }
    return gql(query);
  }) as GqlClient;

  const src = new GitHubSource(DESC, batchGql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);
  assert.equal(queries.length, 1, "still ONE round trip for the sweep's commits");
  assert.match(queries[0]!, /associatedPullRequests/);
  assert.match(queries[0]!, /c2: object\(oid:"ccc333"\)/, "the merge is looked up for its pull request");
  assert.doesNotMatch(
    queries[0]!.split("\n").find((line) => line.includes('oid:"ccc333"')) ?? "",
    /additions|deletions/,
    "but never for its line counts",
  );

  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  const bySha = (sha: string) => details.find((d) => d.sha === sha)!;
  assert.deepEqual(bySha("aaa111").change_request, { ref: "github:github.com|PR_6", iid: 6 });
  assert.equal(bySha("aaa111").additions, 12, "line counts are unchanged by the wider batch");
  assert.deepEqual(bySha("ccc333").change_request, { ref: "github:github.com|PR_7", iid: 7 });
  assert.ok(!("additions" in bySha("ccc333")), "a merge still carries no line counts");
  // Looked up, and there is none in this repository: `null`, which is a fact a
  // pane can count. Its only pull request belongs to a fork.
  assert.ok("change_request" in bySha("ddd444"));
  assert.equal(bySha("ddd444").change_request, null);
  // No answer, and the rest of the batch kept theirs.
  assert.ok(!("change_request" in bySha("eee555")));
  assert.ok(!("additions" in bySha("eee555")));
  // Seven associated, one read, none of it ours: an own pull request may be
  // among the unread six, so this is unknown rather than "none".
  assert.ok(!("change_request" in bySha("fff666")));
  assert.equal(bySha("fff666").additions, 2);
  // A pull request of a repository the board does not track is not stored.
  const stored = JSON.stringify(res.records.filter((r) => r.entityKind === "activity").map((r) => r.payload));
  assert.ok(!stored.includes("fork/r") && !stored.includes("PR_F") && !stored.includes("PR_G"));
});

test("the GitHub commit batch keeps alias and commit aligned past the first hundred", async () => {
  // Aliases restart at c0 in every document. A lookup that indexed the whole
  // list instead of the batch would be right for the first hundred commits and
  // attach the wrong pull request to every one after.
  const commitAt = (i: number) => ({
    ...ghMainCommit,
    sha: i.toString(16).padStart(8, "0"),
    html_url: `https://github.com/o/r/commit/${i.toString(16).padStart(8, "0")}`,
    // The last one is a merge: in the second document, without count fields.
    parents: i === 100 ? [{ sha: "0000001" }, { sha: "0000002" }] : [{ sha: "0000001" }],
  });
  const commits = Array.from({ length: 101 }, (_, i) => commitAt(i));
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? commits.slice(0, 100) : params?.page === 2 ? commits.slice(100) : []) as T;
    if (path === "repos/o/r/activity") return [] as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };
  const queries: string[] = [];
  const batchGql: GqlClient = (async (query: string) => {
    if (!query.includes("object(oid:")) return gql(query);
    queries.push(query);
    // Answer each alias from the oid the document itself asked it for.
    const repository: Record<string, unknown> = {};
    for (const match of query.matchAll(/(c\d+): object\(oid:"([0-9a-f]+)"\)/g)) {
      const number = parseInt(match[2]!, 16) + 1;
      repository[match[1]!] = {
        oid: match[2],
        additions: number,
        deletions: 0,
        associatedPullRequests: { totalCount: 1, nodes: [{ id: `PR_${number}`, number, state: "MERGED", mergeCommit: null, repository: { nameWithOwner: "o/r" } }] },
      };
    }
    return { repository };
  }) as GqlClient;

  const src = new GitHubSource(DESC, batchGql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(queries.length, 2, "one document per hundred commits");
  assert.match(queries[1]!, /c0: object\(oid:"00000064"\)/, "the second document starts again at c0");
  assert.doesNotMatch(queries[1]!, /additions/, "its one commit is the merge");
  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  const bySha = (sha: string) => details.find((d) => d.sha === sha)!;
  assert.deepEqual(bySha("00000000").change_request, { ref: "github:github.com|PR_1", iid: 1 });
  assert.deepEqual(bySha("00000063").change_request, { ref: "github:github.com|PR_100", iid: 100 });
  assert.equal(bySha("00000063").additions, 100);
  assert.deepEqual(bySha("00000064").change_request, { ref: "github:github.com|PR_101", iid: 101 });
});

test("a GitHub commit row picks its pull request from the stored lookup, or says nothing", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const commitRaw = (extra: Record<string, unknown>): RawRecord => ({
    entityKind: "activity",
    externalId: "commit:o%2Fr:abc1234",
    apiVersion: "github.graphql.v4.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "github_commit",
      project: "o/r",
      defaultBranch: "main",
      branches: ["main"],
      ...extra,
      commit: {
        sha: "abc1234",
        html_url: "https://github.com/o/r/commit/abc1234",
        commit: { message: "Subject", author: { name: "A", date: "2026-06-09T10:00:00Z" }, committer: { name: "A", date: "2026-06-09T10:00:00Z" } },
        author: { login: "octocat" },
        parents: [{ sha: "0000001" }],
      },
    },
  });
  const link = (extra: Record<string, unknown>) => (src.normalize(commitRaw(extra))!.activities[0]!.details as Record<string, unknown>).change_request;
  const pull = (id: string, number: number, extra: Record<string, unknown> = {}) => ({ id, number, state: "OPEN", mergeCommitOid: null, repo: "o/r", ...extra });

  // A payload stored before the lookup existed, or whose lookup failed: the key
  // is absent, which is "unknown" and not "no pull request".
  const unknown = src.normalize(commitRaw({}))!.activities[0]!.details as Record<string, unknown>;
  assert.ok(!("change_request" in unknown));

  assert.equal(link({ pulls: [] }), null);
  assert.deepEqual(link({ pulls: [pull("PR_1", 1)] }), { ref: "github:github.com|PR_1", iid: 1 });
  // Several candidates: the one this commit landed as, then a merged one, then
  // whatever is first. A cherry-pick into a second pull request must not win.
  assert.deepEqual(
    link({ pulls: [pull("PR_1", 1), pull("PR_2", 2, { state: "MERGED" }), pull("PR_3", 3, { state: "MERGED", mergeCommitOid: "ABC1234" })] }),
    { ref: "github:github.com|PR_3", iid: 3 },
  );
  assert.deepEqual(link({ pulls: [pull("PR_1", 1), pull("PR_2", 2, { state: "MERGED" })] }), { ref: "github:github.com|PR_2", iid: 2 });
  // A pull request of another repository is not this repository's change
  // request; with nothing else it is "none", not a link into a repo the board
  // may not even track.
  assert.equal(link({ pulls: [pull("PR_9", 9, { repo: "fork/r" })] }), null);
  assert.deepEqual(link({ pulls: [pull("PR_9", 9, { repo: "fork/r" }), pull("PR_4", 4, { repo: "O/R" })] }), { ref: "github:github.com|PR_4", iid: 4 });
  // Malformed entries are ignored rather than half-read.
  assert.equal(link({ pulls: [{ id: "", number: 5, repo: "o/r" }, { id: "PR_5", number: "5", repo: "o/r" }] }), null);
  // The list was not read to its end and nothing in it is ours: an own pull
  // request may be among the unread, so this is unknown, not "none". A match
  // among what WAS read is still a match.
  assert.equal(link({ pulls: [], pullsMore: true }), undefined);
  assert.deepEqual(link({ pulls: [pull("PR_1", 1)], pullsMore: true }), { ref: "github:github.com|PR_1", iid: 1 });
});

test("a failed GitHub commit-stats batch degrades to no counts, not a partial sweep", async () => {
  // Line counts are a decoration. Marking the sweep incomplete over them would
  // block the soft-delete pass that only a complete sweep may run.
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? [{ ...ghMainCommit, parents: [{ sha: "0000001" }] }] : []) as T;
    if (path === "repos/o/r/activity") return [] as T;
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };
  const statsGql: GqlClient = (async (query: string) => {
    if (query.includes("object(oid:")) throw new Error("GraphQL HTTP 502");
    return gql(query);
  }) as GqlClient;

  const src = new GitHubSource(DESC, statsGql, ["o/r"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true, "a stats failure is not an incomplete sweep");
  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  assert.equal(details.length, 1);
  assert.ok(!("additions" in details[0]!), "the commit still lands, just without counts");
  assert.ok(!("change_request" in details[0]!), "and without a change request answer: unknown, not none");
});

test("commit_branches=default keeps the commit feed on the default branch only", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "repos/o/r") return { default_branch: "main" } as T;
    if (path === "repos/o/r/commits") return (params?.page === 1 ? [ghMainCommit] : []) as T;
    if (path === "repos/o/r/activity") {
      return [ghPush("refs/heads/feature-x", "2026-06-09T11:31:00Z")] as T;
    }
    if (isGitHubCommentActivityPath(path)) return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitHubSource(DESC, gql, ["o/r"], rest, { commitBranches: "default" });
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);
  assert.ok(!calls.some((c) => c.path.startsWith("repos/o/r/compare/")), "no compare calls in default-only mode");
});

test("GitHub commit avatars require a linked account, while anonymous authors use hashed email", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "activity",
    externalId: "commit:o/r:deadbeefcafe",
    apiVersion: "github.graphql.v4.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "github_commit",
      project: "o/r",
      commit: {
        sha: "deadbeefcafe",
        html_url: "https://github.com/o/r/commit/deadbeefcafe",
        commit: {
          message: "Anonymous fix",
          author: { name: "Anon Dev", email: "anon@example.com", date: "2026-06-09T10:00:00Z" },
          committer: { name: "Anon Dev", date: "2026-06-09T10:00:00Z" },
        },
        author: null,
      },
    },
  };
  const activity = src.normalize(raw)!.activities[0]!;
  assert.equal(activity.actor, "Anon Dev", "display string is unchanged");
  assert.match(activity.actorKey ?? "", /^email:[0-9a-f]{16}$/, "no linked login -> hashed email key");
  assert.equal(activity.details?.actor_avatar_url, undefined, "an unlinked commit has no account photo");

  const linked = src.normalize({
    ...raw,
    externalId: "commit:o/r:linkedcafe",
    payload: {
      ...(raw.payload as Record<string, unknown>),
      commit: {
        ...(raw.payload as { commit: Record<string, unknown> }).commit,
        sha: "linkedcafe",
        author: { login: "octocat", avatar_url: "https://avatars.example/octocat.png" },
      },
    },
  })!.activities[0]!;
  assert.equal(linked.actor, "octocat");
  assert.equal(linked.details?.actor_avatar_url, "https://avatars.example/octocat.png");
});

test("GitHub repository activity links created refs and deleted refs conservatively", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw = (externalId: string, event: Record<string, unknown>): RawRecord => ({
    entityKind: "activity",
    externalId,
    apiVersion: "github.graphql.v4.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: { __activityKind: "github_repo_activity", project: "o/r", event },
  });

  const created = src.normalize(raw("created", {
    activity_type: "branch_creation",
    ref: "refs/heads/feature/link-ui",
    before: "0000000",
    after: "abc1234",
    timestamp: "2026-06-09T11:00:00Z",
    actor: { login: "octocat", avatar_url: "https://avatars.example/octocat.png" },
  }))!.activities[0]!;
  assert.equal(created.action, "created");
  assert.equal(created.actor, "octocat");
  assert.equal(created.details?.actor_avatar_url, "https://avatars.example/octocat.png");
  assert.equal(created.url, "https://github.com/o/r/tree/feature%2Flink-ui");

  // Legacy fixture shape (pushed_at / push_type / pusher): pre-real-API test
  // payloads must keep replaying through normalize's fallbacks.
  const deleted = src.normalize(raw("deleted", {
    push_type: "branch_deletion",
    ref: "refs/heads/feature/link-ui",
    before: "deadbeef",
    after: "0000000",
    pushed_at: "2026-06-09T12:00:00Z",
    pusher: { login: "octocat" },
  }))!.activities[0]!;
  assert.equal(deleted.action, "deleted");
  assert.equal(deleted.actor, "octocat");
  assert.equal(deleted.url, "https://github.com/o/r/commit/deadbeef");
});

test("normalize emits mentions from non-closing cross-references (source -> self)", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "issue",
    externalId: "I_self",
    apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z",
    contentHash: "h",
    payload: {
      ...issueNode("I_self", "2026-06-01T00:00:00Z"),
      timelineItems: {
        nodes: [
          { willCloseTarget: false, source: { __typename: "PullRequest", id: "PR_mention", state: "MERGED" } },
          { willCloseTarget: true, source: { __typename: "PullRequest", id: "PR_closer", state: "MERGED" } },
          { willCloseTarget: false, source: null },
        ],
      },
    },
  };
  const bundle = src.normalize(raw);
  assert.ok(bundle);
  const mentions = bundle!.edges.filter((e) => e.type === "mentions");
  assert.equal(mentions.length, 1, "only the non-closing, resolvable cross-ref becomes a mention");
  const m = mentions[0]!;
  assert.equal(m.from.externalId, "PR_mention", "edge points source -> self");
  assert.equal(m.to.externalId, "I_self");
  assert.equal(m.fromState, "merged");
  assert.equal(m.toState, "open");
});

// --- program tracker phase table -> parent / blocks edges ---------------------

// A tracker body in the row grammar (docs/DESIGN.md "Relationship Edges"): three
// issue rows in two tracked repositories, a gate between two of them, three
// rows whose targets the provider does not resolve, and one row into a
// repository the board does not track.
const TRACKER_BODY = [
  "## Phase table",
  "",
  "- [x] **A** First: #2",
  "- [ ] **B** Second: o/other#7 · after A",
  "- [ ] **REL** Release containing B · after B",
  "- [ ] **C** Third: #4 (PR #5) · after REL",
  "- [ ] **C2** Third, step 2: #4 · after C",
  "- [ ] **D** Deleted: #404 · after A",
  "- [ ] **E** Not visible to this token: o/other#403 · after A",
  "- [ ] **F** Repository gone: o/other#410 · after A",
  "- [ ] **X** Not a tracked repository: o/elsewhere#1 · after A",
].join("\n");

const TRACKER_TARGETS: Record<string, { id: string; state: string }> = {
  "o/r#2": { id: "I_2", state: "CLOSED" },
  "o/other#7": { id: "I_7", state: "OPEN" },
  "o/r#4": { id: "I_4", state: "OPEN" },
};

// What the provider WOULD answer with this token: it can also read an issue in
// a repository the board does not track.
const PROVIDER_TARGETS: Record<string, { id: string; state: string }> = {
  ...TRACKER_TARGETS,
  "o/elsewhere#1": { id: "I_elsewhere", state: "OPEN" },
};

function trackerNode(id: string, body: string, over: Record<string, unknown> = {}) {
  return { ...issueNode(id, "2026-06-10T00:00:00Z"), body, ...over };
}

function isTrackerRefQuery(query: string): boolean {
  return query.includes("issueOrPullRequest(");
}

// Answer the aliased tracker-ref lookup from a table keyed by `owner/repo#N`,
// the way GitHub does: a target that does not exist, or that the token cannot
// see, comes back as a null alias PLUS a NOT_FOUND / FORBIDDEN error — which the
// GraphQL client throws as a GqlResponseError carrying both.
function trackerRefLookup(query: string, known: Record<string, { id: string; state: string }>): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  const errors: Array<{ type: string; path: string[]; message: string }> = [];
  for (const m of query.matchAll(/(t\d+): repository\(owner:"([^"]+)", name:"([^"]+)"\) \{ issueOrPullRequest\(number:(\d+)\)/g)) {
    const [, alias, owner, name, number] = m as unknown as [string, string, string, string, string];
    const hit = known[`${owner}/${name}#${number}`];
    if (hit) {
      data[alias] = { issueOrPullRequest: { __typename: "Issue", ...hit } };
    } else if (number === "410") {
      data[alias] = null;
      errors.push({ type: "NOT_FOUND", path: [alias], message: `Could not resolve to a Repository with the name '${owner}/${name}'.` });
    } else {
      data[alias] = { issueOrPullRequest: null };
      errors.push({
        type: number === "403" ? "FORBIDDEN" : "NOT_FOUND",
        path: [alias, "issueOrPullRequest"],
        message: `Could not resolve to an issue or pull request with the number of ${number}.`,
      });
    }
  }
  if (errors.length > 0) {
    throw new GqlResponseError(`GraphQL errors: ${errors.map((e) => e.message).join("; ")}`, 200, null, errors, data);
  }
  return data;
}

function trackerGql(nodes: () => unknown[], lookup: (query: string) => unknown, seen: string[] = []): GqlClient {
  return (async (query: string) => {
    if (isTrackerRefQuery(query)) {
      seen.push(query);
      return lookup(query);
    }
    if (query.includes("pullRequests(")) {
      return { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: nodes() } } };
  }) as GqlClient;
}

function edgePairs(bundle: { edges: Array<{ type: string; from: { externalId: string }; to: { externalId: string } }> }, type: string): string[] {
  return bundle.edges.filter((e) => e.type === type).map((e) => `${e.from.externalId}>${e.to.externalId}`);
}

test("GitHub fetch resolves a tracker's row refs onto the issue raw, in full and incremental sweeps", async () => {
  const lookups: string[] = [];
  const projectGql = trackerGql(
    () => [trackerNode("I_tracker", TRACKER_BODY), issueNode("I_plain", "2026-06-09T00:00:00Z")],
    (query) => trackerRefLookup(query, PROVIDER_TARGETS),
    lookups,
  );
  const wrongClient = (): never => {
    throw new Error("the tracker's own project client must serve its ref lookup");
  };
  const defaultGql: GqlClient = (async () => wrongClient()) as GqlClient;
  // The second tracked repository is configured in another letter case than
  // the rows spell it; it has no issues of its own in this sweep.
  const otherGql = trackerGql(() => [], wrongClient);
  const src = new GitHubSource(DESC, defaultGql, ["o/r", "O/Other"], null, {
    projectClients: new Map([
      ["o/r", { gql: projectGql, rest: null }],
      ["O/Other", { gql: otherGql, rest: null }],
    ]),
  });

  for (const opts of [{ since: null, full: true }, { since: "2026-03-01T00:00:00Z", full: false }]) {
    lookups.length = 0;
    const res = await src.fetch(opts);
    const mode = opts.full ? "full" : "incremental";

    assert.equal(res.complete, true, `${mode}: NOT_FOUND / FORBIDDEN targets are absent, not a failed sweep`);
    assert.equal(res.error, null);
    assert.equal(res.watermark, "2026-06-10T00:00:00Z", `${mode}: the watermark advances normally`);
    assert.equal(lookups.length, 1, `${mode}: one aliased round trip resolves the tracker`);
    assert.ok(hasGraphqlCostSelection(lookups[0]!), "the lookup reports its rate-limit cost like every other query");
    assert.equal(lookups[0]!.match(/issueOrPullRequest\(/g)?.length, 6, "two rows naming one issue are looked up once");
    assert.doesNotMatch(lookups[0]!, /elsewhere/, "a repository the board does not track is never asked about");

    const tracker = res.records.find((r) => r.externalId === "I_tracker")!;
    assert.deepEqual((tracker.payload as any).__trackerRefs, TRACKER_TARGETS, `${mode}: the resolved map is stored on the raw payload`);
    const plain = res.records.find((r) => r.externalId === "I_plain")!;
    assert.ok(!("__trackerRefs" in (plain.payload as any)), "an issue without a phase table is stored unchanged");

    const bundle = src.normalize(tracker)!;
    assert.deepEqual(edgePairs(bundle, "parent"), ["I_tracker>I_2", "I_tracker>I_7", "I_tracker>I_4"]);
    assert.deepEqual(edgePairs(bundle, "blocks"), ["I_2>I_7", "I_7>I_4"], "the REL gate is contracted to its prerequisite");
  }
});

test("GitHub tracker-ref lookups are chunked and keep each ref with its own answer", async () => {
  const rows = Array.from({ length: 120 }, (_, i) => `- [ ] **R${i}** Row ${i}: #${i + 100}`);
  const known: Record<string, { id: string; state: string }> = {};
  for (let i = 0; i < 120; i++) known[`o/r#${i + 100}`] = { id: `I_${i + 100}`, state: "OPEN" };
  const lookups: string[] = [];
  const src = new GitHubSource(
    DESC,
    trackerGql(() => [trackerNode("I_tracker", ["## Phase table", ...rows].join("\n"))], (query) => trackerRefLookup(query, known), lookups),
    ["o/r"],
  );
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, true);
  assert.ok(lookups.length > 1, "a large tracker is split across several small documents");
  assert.deepEqual((res.records[0]!.payload as any).__trackerRefs, known);
});

test("GitHub resolves tracker refs only into this source's configured repositories", async () => {
  // The sync token usually reads more than the board tracks. A row is text any
  // writer of a tracked repository controls, so resolving whatever it names
  // would let that writer use the board's token to probe other repositories
  // (does #N exist, is it open) and publish the answer as an edge.
  const body = [
    "## Phase table",
    "- [ ] **A** In the tracked repository: #2",
    "- [ ] **B** Spelled out, in another letter case: O/R#4 · after A",
    "- [ ] **C** A repository this token can read but the board does not track: o/other#7 · after B",
    "- [ ] **D** And another: o/elsewhere#1 · after C",
  ].join("\n");
  const lookups: string[] = [];
  const readable = { ...PROVIDER_TARGETS, "O/R#4": { id: "I_4", state: "OPEN" } };
  const src = new GitHubSource(DESC, trackerGql(() => [trackerNode("I_tracker", body)], (query) => trackerRefLookup(query, readable), lookups), ["o/r"]);

  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, true);
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0]!.match(/issueOrPullRequest\(/g)?.length, 2, "only the two refs into the configured repository are looked up");
  assert.doesNotMatch(lookups[0]!, /name:"(other|elsewhere)"/, "the document carries no lookup for another repository");
  assert.deepEqual((res.records[0]!.payload as any).__trackerRefs, {
    "o/r#2": { id: "I_2", state: "CLOSED" },
    "O/R#4": { id: "I_4", state: "OPEN" },
  });
  const bundle = src.normalize(res.records[0]!)!;
  assert.deepEqual(edgePairs(bundle, "parent"), ["I_tracker>I_2", "I_tracker>I_4"], "a row into an untracked repository yields no edge");
  assert.deepEqual(edgePairs(bundle, "blocks"), ["I_2>I_4"]);

  // A tracker whose rows ALL point elsewhere asks nothing and stores no map.
  lookups.length = 0;
  const elsewhere = new GitHubSource(
    DESC,
    trackerGql(() => [trackerNode("I_tracker", "## Phase table\n- [ ] **A** Elsewhere: o/elsewhere#1")], (query) => trackerRefLookup(query, readable), lookups),
    ["o/r"],
  );
  const none = await elsewhere.fetch({ since: null, full: true });
  assert.equal(none.complete, true);
  assert.equal(lookups.length, 0);
  assert.ok(!("__trackerRefs" in (none.records[0]!.payload as any)));
});

test("GitHub looks up at most the first 200 distinct refs of one tracker", async () => {
  // One body must not buy an unbounded number of round trips from the sync
  // token's rate budget on every sweep.
  const rows = Array.from({ length: 3000 }, (_, i) => `- [ ] **R${i}** r: #${i + 100}`);
  const lookups: string[] = [];
  const answer = (query: string): Record<string, unknown> => {
    const data: Record<string, unknown> = {};
    for (const m of query.matchAll(/(t\d+): repository\(owner:"o", name:"r"\) \{ issueOrPullRequest\(number:(\d+)\)/g)) {
      data[m[1]!] = { issueOrPullRequest: { __typename: "Issue", id: `I_${m[2]}`, state: "OPEN" } };
    }
    return data;
  };
  const src = new GitHubSource(DESC, trackerGql(() => [trackerNode("I_tracker", ["## Phase table", ...rows].join("\n"))], answer, lookups), ["o/r"]);

  const res = await src.fetch({ since: null, full: true });
  assert.equal(lookups.length, 4, "200 refs in documents of 50");
  assert.equal(res.complete, true, "refs beyond the bound are unresolved, not a failed sweep");
  assert.equal(res.error, null);
  assert.equal(res.watermark, "2026-06-10T00:00:00Z", "the watermark advances");
  const refs = Object.keys((res.records[0]!.payload as any).__trackerRefs);
  assert.equal(refs.length, 200);
  assert.deepEqual([refs[0], refs.at(-1)], ["o/r#100", "o/r#299"], "the FIRST 200 refs in table order");
  assert.equal(src.normalize(res.records[0]!)!.edges.filter((e) => e.type === "parent").length, 200, "later rows have no edge");
});

test("a tracker ref beyond GraphQL's 32-bit Int is never looked up", async () => {
  // The grammar allows fifteen digits; a number above 2^31-1 names no issue and
  // would fail the whole document's validation, taking its siblings with it.
  const body = ["## Phase table", "- [ ] **A** Oversized: #2147483648", "- [ ] **B** Normal: #2 · after A"].join("\n");
  const lookups: string[] = [];
  const src = new GitHubSource(DESC, trackerGql(() => [trackerNode("I_tracker", body)], (query) => trackerRefLookup(query, TRACKER_TARGETS), lookups), ["o/r"]);

  const res = await src.fetch({ since: null, full: true });
  assert.equal(lookups.length, 1);
  assert.doesNotMatch(lookups[0]!, /2147483648/, "the oversized number is left out of the query");
  assert.equal(res.complete, true);
  assert.equal(res.watermark, "2026-06-10T00:00:00Z");
  assert.deepEqual((res.records[0]!.payload as any).__trackerRefs, { "o/r#2": { id: "I_2", state: "CLOSED" } });
});

test("a failed GitHub tracker-ref lookup marks the sweep incomplete and keeps the issue", async () => {
  // Edge soft-delete is per SOURCE: a full + complete sweep tombstones every
  // intra-source edge it did not re-emit. A tracker whose refs could not be
  // resolved re-emits none of its edges, so that sweep must not read as complete.
  const failures: Array<[string, (query: string) => unknown]> = [
    ["transport", () => { throw new Error("GraphQL HTTP 502: Bad Gateway"); }],
    ["unknown GraphQL error type", () => {
      throw new GqlResponseError("GraphQL errors: Something went wrong", 200, null, [{ type: "INTERNAL", path: ["t0"], message: "Something went wrong" }], { t0: null });
    }],
    ["one unknown error among expected ones", (query) => {
      try {
        return trackerRefLookup(query, TRACKER_TARGETS);
      } catch (err) {
        const partial = err as GqlResponseError;
        throw new GqlResponseError(partial.message, 200, null, [...partial.errors, { message: "timeout" }], partial.data);
      }
    }],
  ];
  for (const [label, lookup] of failures) {
    const src = new GitHubSource(DESC, trackerGql(() => [trackerNode("I_tracker", TRACKER_BODY), issueNode("I_plain", "2026-06-09T00:00:00Z")], lookup), ["o/r"]);
    const res = await src.fetch({ since: null, full: true });

    assert.equal(res.complete, false, `${label}: the sweep is incomplete`);
    assert.match(res.error ?? "", /^o\/r #1 tracker refs: /, `${label}: the first error names the tracker`);
    assert.deepEqual(res.records.map((r) => r.externalId), ["I_tracker", "I_plain"], `${label}: the issue and its siblings are still recorded`);
    assert.equal(res.watermark, null, `${label}: the watermark is held so the next incremental retries the tracker`);
    const tracker = res.records[0]!;
    assert.ok(!("__trackerRefs" in (tracker.payload as any)), `${label}: no partial map is stored`);
    const bundle = src.normalize(tracker)!;
    assert.deepEqual(bundle.edges.filter((e) => e.type === "parent" || e.type === "blocks"), [], `${label}: no tracker edge is guessed`);
  }
});

test("GitHub normalize emits parent and blocks edges from a tracker body and its stored refs", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw = (payload: unknown, entityKind = "issue"): RawRecord => ({
    entityKind, externalId: "I_tracker", apiVersion: "github.graphql.v4", fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h", payload,
  });

  const bundle = src.normalize(raw({ ...trackerNode("I_tracker", TRACKER_BODY), __trackerRefs: TRACKER_TARGETS }))!;
  assert.deepEqual(edgePairs(bundle, "parent"), ["I_tracker>I_2", "I_tracker>I_7", "I_tracker>I_4"], "every resolvable row, once per issue");
  assert.deepEqual(edgePairs(bundle, "blocks"), ["I_2>I_7", "I_7>I_4"], "prerequisite -> dependent, gate contracted, same-issue step dropped");
  assert.deepEqual(edgePairs(bundle, "child"), []);
  assert.deepEqual(edgePairs(bundle, "blocked_by"), [], "one canonical direction only");
  const parent = bundle.edges.find((e) => e.type === "parent" && e.to.externalId === "I_2")!;
  assert.deepEqual(parent.from, { sourceId: DESC.sourceId, externalId: "I_tracker" });
  assert.deepEqual(parent.to, { sourceId: DESC.sourceId, externalId: "I_2" }, "endpoints use the tracker's source on both sides");
  assert.deepEqual([parent.fromState, parent.toState], ["open", "closed"]);
  const blocks = bundle.edges.find((e) => e.type === "blocks" && e.from.externalId === "I_2")!;
  assert.deepEqual([blocks.fromState, blocks.toState], ["closed", "open"]);

  // The `workflow::tracking` label is not what makes a tracker; the phase table is.
  assert.deepEqual(bundle.labels, []);

  const replayed = src.normalize(raw(trackerNode("I_tracker", TRACKER_BODY)))!;
  assert.deepEqual(replayed.edges, [], "raw stored before the lookup existed replays with no tracker edges");

  const pr = src.normalize(raw({ ...prNode("I_tracker", "OPEN", "MERGEABLE"), body: TRACKER_BODY, __trackerRefs: TRACKER_TARGETS }, "change_request"))!;
  assert.deepEqual(pr.edges, [], "only an issue is a tracker");
});

// --- merge_state is open-only (merged/closed PRs must not show a merge badge) -

function prNode(id: string, state: string, mergeable: string) {
  return {
    __typename: "PullRequest", id, number: 9, title: id, body: `${id} body`, url: `https://x/${id}`, state,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z", closedAt: null,
    mergedAt: state === "MERGED" ? "2026-06-01T00:00:00Z" : null, isDraft: false,
    author: { login: "a" }, repository: { nameWithOwner: "o/r" }, labels: { nodes: [] },
    comments: { totalCount: 0 }, totalCommentsCount: 0, reactions: { totalCount: 0 }, reviewDecision: null,
    mergeable, commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    closingIssuesReferences: { nodes: [] },
  };
}

function ghPrBundle(state: string, mergeable: string) {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: `PR_${state}`, apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h", payload: prNode(`PR_${state}`, state, mergeable),
  };
  return src.normalize(raw)!;
}

test("GitHub: a merged PR drops merge_state (UNKNOWN would otherwise read as 'unknown')", () => {
  const b = ghPrBundle("MERGED", "UNKNOWN");
  assert.ok(b.item);
  assert.equal(b.item.state, "merged");
  assert.equal(b.item.body, "PR_MERGED body");
  assert.equal(b.item.mergeState, null, "merged PR carries no merge badge");
  assert.equal(b.item.ciState, "passing", "CI is still meaningful after merge");
});

test("GitHub: an open PR keeps its real merge_state", () => {
  const mergeable = ghPrBundle("OPEN", "MERGEABLE").item;
  const conflicting = ghPrBundle("OPEN", "CONFLICTING").item;
  const unknown = ghPrBundle("OPEN", "UNKNOWN").item;
  assert.ok(mergeable);
  assert.ok(conflicting);
  assert.ok(unknown);
  assert.equal(mergeable.mergeState, "mergeable");
  assert.equal(conflicting.mergeState, "conflicting");
  // UNKNOWN is a legitimate transient state while open and is preserved.
  assert.equal(unknown.mergeState, "unknown");
});

test("GitHub: PR comment total uses totalCommentsCount, not issue comments, reviews, or threads", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "PR_comment_total", apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: {
      ...prNode("PR_comment_total", "MERGED", "UNKNOWN"),
      comments: { totalCount: 1 },
      totalCommentsCount: 24,
      reviews: { totalCount: 18, nodes: [] },
      reviewThreads: { totalCount: 6, pageInfo: { hasNextPage: false }, nodes: [] },
      reactions: { totalCount: 2 },
    },
  };
  const item = src.normalize(raw)!.item!;
  assert.equal(item.commentTotal, 24);
  assert.equal(item.demand, 3, "demand remains comments + reactions");
});

test("GitHub: PR comment total is unknown when totalCommentsCount is absent from stored raw", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const payload = {
    ...prNode("PR_comment_total_legacy", "MERGED", "UNKNOWN"),
    comments: { totalCount: 1 },
    reactions: { totalCount: 2 },
  };
  delete (payload as { totalCommentsCount?: number }).totalCommentsCount;
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "PR_comment_total_legacy", apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload,
  };
  const item = src.normalize(raw)!.item!;
  assert.equal(item.commentTotal, null);
  assert.equal(item.demand, 3, "legacy raw still preserves demand from issue comments + reactions");
});

test("GitHub: issue comment total uses Issue.comments.totalCount without reactions", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "issue",
    externalId: "ISSUE_comment_total",
    apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z",
    contentHash: "h",
    payload: { ...issueNode("ISSUE_comment_total", "2026-06-01T00:00:00Z"), comments: { totalCount: 7 }, reactions: { totalCount: 4 } },
  };
  const item = src.normalize(raw)!.item!;
  assert.equal(item.commentTotal, 7);
  assert.equal(item.demand, 11, "demand remains comments + reactions");
});

test("GitHub: review threads normalize to open/total, and a truncated page reports unknown", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const item = (reviewThreads: unknown) => {
    const raw: RawRecord = {
      entityKind: "change_request", externalId: "PR_rt", apiVersion: "github.graphql.v4",
      fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
      payload: { ...prNode("PR_rt", "MERGED", "UNKNOWN"), reviewThreads },
    };
    return src.normalize(raw)!.item!;
  };

  // A fully-fetched page: open counts unresolved nodes, total is the connection count.
  const counted = item({ totalCount: 3, pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }, { isResolved: false }, { isResolved: false }] });
  assert.equal(counted.openReviewThreads, 2);
  assert.equal(counted.totalReviewThreads, 3);

  // More threads than one page: the node-derived open count would only be a
  // floor, so both are reported as unknown rather than a misleading partial.
  const truncated = item({ totalCount: 120, pageInfo: { hasNextPage: true }, nodes: Array.from({ length: 100 }, () => ({ isResolved: true })) });
  assert.equal(truncated.openReviewThreads, null);
  assert.equal(truncated.totalReviewThreads, null);

  // No reviewThreads field (e.g. an old replayed payload) stays null, not 0.
  const absent = ghPrBundle("MERGED", "UNKNOWN").item!;
  assert.equal(absent.openReviewThreads, null);
  assert.equal(absent.totalReviewThreads, null);

  const raw: RawRecord = {
    entityKind: "change_request", externalId: "PR_rt_detail", apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: {
      ...prNode("PR_rt_detail", "OPEN", "MERGEABLE"),
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: "RT_1",
            isResolved: false,
            isOutdated: false,
            path: "src/app.ts",
            startLine: 10,
            line: 12,
            resolvedBy: null,
            comments: {
              // A long thread: the preview is the OLDEST 10, so the newest
              // comment is NOT in `comments.nodes`.
              totalCount: 12,
              nodes: [
                {
                  id: "C_1",
                  author: { login: "reviewer", avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4" },
                  body: "Please cover this branch.",
                  url: "https://github.com/o/r/pull/9#discussion_r1",
                  createdAt: "2026-06-01T01:00:00Z",
                  updatedAt: "2026-06-01T01:05:00Z",
                },
              ],
            },
            // comments(last:1) alias: the true newest comment, outside the preview.
            latestComment: { nodes: [{ createdAt: "2026-06-02T09:00:00Z", updatedAt: "2026-06-02T09:00:00Z" }] },
          },
        ],
      },
    },
  };
  const detail = src.normalize(raw)!.reviewThreads![0]!;
  assert.equal(detail.externalId, "RT_1");
  assert.equal(detail.target.externalId, "PR_rt_detail");
  assert.equal(detail.isResolved, false);
  assert.equal(detail.path, "src/app.ts");
  assert.equal(detail.comments[0]!.body, "Please cover this branch.");
  assert.equal(detail.comments[0]!.avatarUrl, "https://avatars.githubusercontent.com/u/1?v=4");
  // lastCommentAt comes from the last:1 alias, so it reflects the newest comment
  // even though the preview holds only the older one.
  assert.equal(detail.lastCommentAt, "2026-06-02T09:00:00Z");
});

test("GitHub: a PR whose reviewThreads exceed 100 is paginated to a complete sweep", async () => {
  const cursors: unknown[] = [];
  const paginatedGql: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    if (query.includes("query ReviewThreadsPage")) {
      cursors.push(vars?.cursor);
      return {
        repository: {
          pullRequest: {
            reviewThreads: {
              totalCount: 150,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: Array.from({ length: 50 }, (_, i) => ({ id: `RT_${100 + i}`, isResolved: i % 2 === 0 })),
            },
          },
        },
      };
    }
    if (query.includes("pullRequests(")) {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                ...prNode("PR_big", "OPEN", "MERGEABLE"),
                reviewThreads: {
                  totalCount: 150,
                  pageInfo: { hasNextPage: true, endCursor: "RT_CURSOR_100" },
                  nodes: Array.from({ length: 100 }, (_, i) => ({ id: `RT_${i}`, isResolved: false })),
                },
              },
            ],
          },
        },
      };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, paginatedGql, ["o/r"]);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, true);
  assert.deepEqual(cursors, ["RT_CURSOR_100"]);
  const payload = res.records.find((record) => record.externalId === "PR_big")?.payload as any;
  assert.equal(payload.reviewThreads.nodes.length, 150);
  assert.deepEqual(payload.reviewThreads.pageInfo, { hasNextPage: false, endCursor: null });
});

test("GitHub: a failed later reviewThreads page keeps the sweep partial", async () => {
  let pageCalls = 0;
  const failingGql: GqlClient = (async (query: string) => {
    if (query.includes("query ReviewThreadsPage")) {
      pageCalls++;
      throw new Error("review thread page unavailable");
    }
    if (query.includes("pullRequests(")) {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                ...prNode("PR_big", "OPEN", "MERGEABLE"),
                reviewThreads: {
                  totalCount: 150,
                  pageInfo: { hasNextPage: true, endCursor: "RT_CURSOR_100" },
                  nodes: Array.from({ length: 100 }, (_, i) => ({ id: `RT_${i}`, isResolved: false })),
                },
              },
            ],
          },
        },
      };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, failingGql, ["o/r"]);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(pageCalls, 1);
  assert.equal(res.complete, false);
  assert.match(res.error ?? "", /review thread page unavailable/);
});

test("GitHub: a fully-fetched reviewThreads page keeps the sweep complete", async () => {
  const wholeGql: GqlClient = (async (query: string) => {
    if (query.includes("pullRequests(")) {
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { ...prNode("PR_small", "OPEN", "MERGEABLE"), reviewThreads: { totalCount: 2, pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }, { isResolved: false }] } },
            ],
          },
        },
      };
    }
    return { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, wholeGql, ["o/r"]);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, true, "a non-truncated review-threads page is a complete sweep");
});

test("GitHub fetch routes each repo through its configured project client", async () => {
  const calls: Array<{ client: string; owner: unknown; name: unknown }> = [];
  const emptyConn = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  const gqlFor = (client: string): GqlClient => (async (query: string, vars?: Record<string, unknown>) => {
    calls.push({ client, owner: vars?.owner, name: vars?.name });
    if (query.includes("pullRequests(")) return { repository: { pullRequests: emptyConn } };
    return { repository: { issues: emptyConn } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, gqlFor("default"), ["default/repo", "sympoies/repo"], null, {
    projectClients: new Map([["sympoies/repo", { gql: gqlFor("sympoies"), rest: null }]]),
  });

  const res = await src.fetch({ since: null, full: true });

  assert.equal(res.complete, true);
  assert.deepEqual(
    calls.map((c) => `${c.owner}/${c.name}:${c.client}`),
    ["default/repo:default", "default/repo:default", "sympoies/repo:sympoies", "sympoies/repo:sympoies"],
  );
});

test("a partial run (some projects omitted for missing tokens) does not advance the watermark", async () => {
  // The fresh issue would normally push the watermark to 2026-06-10. But this
  // run was forced partial (a configured repo was omitted because its token was
  // missing). Advancing the per-source watermark here would make the next
  // incremental start past the omitted repo's older, still-unread events.
  const partial = new GitHubSource(DESC, gql, ["o/r"], null, {
    partialReason: "default-token repo omitted (secret missing); covered repos still synced",
  });
  const partialRes = await partial.fetch({ since: "2026-03-01T00:00:00Z", full: false });

  assert.equal(partialRes.complete, false, "an omitted-project run reports an incomplete sweep");
  assert.ok(partialRes.records.length > 0, "covered projects are still read");
  assert.equal(
    partialRes.watermark,
    null,
    "a partial run must leave the stored watermark unchanged (COALESCE/GREATEST keeps it) so the next incremental re-reads the omitted repo",
  );

  // Same data, no partialReason: the watermark advances normally.
  const whole = new GitHubSource(DESC, gql, ["o/r"]);
  const wholeRes = await whole.fetch({ since: "2026-03-01T00:00:00Z", full: false });
  assert.equal(wholeRes.complete, true);
  assert.equal(
    wholeRes.watermark,
    "2026-06-10T00:00:00Z",
    "a non-partial run advances the watermark to the max updatedAt seen",
  );
});

for (const { sweep, kind } of [
  { sweep: "full", kind: "issue" },
  { sweep: "full", kind: "change_request" },
  { sweep: "incremental", kind: "issue" },
] as const) {
  test(`a project whose ${kind} fetch fails in a GitHub ${sweep} sweep is caught up by the next incremental`, async () => {
    const itemNode = (id: string, project: string, number: number, updatedAt: string) => ({
      ...(kind === "issue" ? issueNode(id, updatedAt) : prNode(id, "OPEN", "MERGEABLE")),
      number, updatedAt, repository: { nameWithOwner: project },
    });
    const nodes: Record<string, ReturnType<typeof itemNode>[]> = {
      "o/ok": [itemNode("OK_old", "o/ok", 1, "2026-06-01T00:00:00Z")],
      "o/flaky": [itemNode("FLAKY_old", "o/flaky", 2, "2026-06-01T00:00:00Z")],
    };
    let failing = false;
    const twoProjects: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
      const project = `${vars?.owner}/${vars?.name}`;
      const all = nodes[project]!;
      if (/\bpullRequest\s*\(/.test(query)) {
        return { repository: { pullRequest: all.find((node) => node.number === vars?.number) } };
      }
      const queried = query.includes("pullRequests(") ? "change_request" : "issue";
      if (failing && project === "o/flaky" && queried === kind) throw new Error("API rate limit exceeded");
      const conn = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: queried === kind ? all : [] };
      return { repository: queried === "issue" ? { issues: conn } : { pullRequests: conn } };
    }) as GqlClient;

    const db = await openSqliteStore(":memory:");
    const src = new GitHubSource(DESC, twoProjects, ["o/ok", "o/flaky"]);
    const run = async (full: boolean) =>
      syncSource(db, src, full ? null : await db.getWatermark(DESC.sourceId), { full, dryRun: false });

    assert.equal((await run(true)).status, "ok");
    assert.equal(await db.getWatermark(DESC.sourceId), "2026-06-01T00:00:00Z");

    // Both projects change before the partial sweep; the covered one is newer.
    nodes["o/ok"]!.unshift(itemNode("OK_new", "o/ok", 3, "2026-06-10T00:00:00Z"));
    nodes["o/flaky"]!.unshift(itemNode("FLAKY_new", "o/flaky", 4, "2026-06-08T00:00:00Z"));
    failing = true;
    assert.equal((await run(sweep === "full")).status, "partial");

    failing = false;
    assert.equal((await run(false)).status, "ok");
    assert.deepEqual(
      (await db.listLiveItems()).map((row) => row.external_id).sort(),
      ["FLAKY_new", "FLAKY_old", "OK_new", "OK_old"],
      "the incremental reads the failed project's change from before the partial sweep",
    );
    assert.equal(await db.getWatermark(DESC.sourceId), "2026-06-10T00:00:00Z", "a complete sweep advances the watermark");
    await db.close();
  });
}

test("GitHub CI refresh fetches configured PR candidates without advancing the watermark", async () => {
  const calls: Array<{ query: string; vars: Record<string, unknown> }> = [];
  const refreshGql: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    calls.push({ query, vars: vars ?? {} });
    return { repository: { pullRequest: prNode("PR_refresh", "MERGED", "UNKNOWN") } };
  }) as GqlClient;
  const src = new GitHubSource(DESC, refreshGql, ["o/r"]);

  const res = await src.fetchRefresh([
    { externalId: "PR_refresh", projectPath: "o/r", iid: 9, reason: "ci_unresolved" },
    { externalId: "PR_skip", projectPath: "outside/repo", iid: 1, reason: "ci_unresolved" },
  ], { since: null, full: false });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.vars.number, 9);
  assert.ok(hasGraphqlCostSelection(calls[0]!.query), "PR refresh query selects GraphQL rate-limit cost");
  assert.equal(res.watermark, null, "refresh records must not move the updatedAt watermark");
  assert.equal(res.records[0]!.externalId, "PR_refresh");
  assert.equal(src.normalize(res.records[0]!)?.item?.ciState, "passing");
});

test("GitHub CI refresh folds per-candidate errors in input order and bounds concurrency", async () => {
  await withResolveConcurrency("2", async () => {
    // #1 (early) rejects slowly, #3 (later) rejects fast — completion order is
    // #3 then #1, but firstError must reflect INPUT order (#1).
    const failDelayMs: Record<number, number> = { 1: 20, 3: 0 };
    let inFlight = 0;
    let peak = 0;
    const refreshGql: GqlClient = (async (_query: string, vars?: Record<string, unknown>) => {
      const number = Number(vars?.number);
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (number in failDelayMs) {
          await new Promise((r) => setTimeout(r, failDelayMs[number]));
          throw new Error(`boom#${number}`);
        }
        return { repository: { pullRequest: prNode(`PR_${number}`, "OPEN", "MERGEABLE") } };
      } finally {
        inFlight--;
      }
    }) as GqlClient;
    const src = new GitHubSource(DESC, refreshGql, ["o/r"]);
    const res = await src.fetchRefresh(
      [1, 2, 3, 4].map((iid) => ({ externalId: `PR_${iid}`, projectPath: "o/r", iid, reason: "ci_unresolved" as const })),
      { since: null, full: false },
    );
    assert.equal(res.complete, false, "a failed candidate degrades the sweep");
    assert.match(res.error ?? "", /#1 ci refresh:/, "firstError is the earliest-input failure (#1), not the first to reject (#3)");
    assert.deepEqual(res.records.map((r) => r.externalId), ["PR_2", "PR_4"], "only survivors record, in input order");
    assert.ok(peak > 1 && peak <= 2, `peak in-flight ${peak} should be bounded by 2`);
  });
});

test("GitHub: submitted PR reviews normalize into review activities", () => {
  const src = new GitHubSource(DESC, gql, ["o/r"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "PR_rev", apiVersion: "github.graphql.v4",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: {
      ...prNode("PR_rev", "OPEN", "MERGEABLE"),
      reviews: {
        nodes: [
          { id: "R1", author: { login: "alice", url: "https://github.com/alice", __typename: "User" }, state: "APPROVED", submittedAt: "2026-06-05T09:00:00Z", url: "https://x/r1" },
          { id: "R0", author: { login: "review-maintainability", url: "https://github.com/apps/review-maintainability", __typename: "Bot" }, state: "COMMENTED", submittedAt: "2026-06-05T08:00:00Z", url: "https://x/r0" },
          { id: "R2", author: { login: "bob" }, state: "CHANGES_REQUESTED", submittedAt: "2026-06-05T10:00:00Z", url: null },
          { id: "R3", author: { login: "carol" }, state: "COMMENTED", submittedAt: "2026-06-05T11:00:00Z", url: null },
          { id: "R4", author: { login: "dan" }, state: "PENDING", submittedAt: null, url: null },
        ],
      },
    },
  };
  const reviews = src.normalize(raw)!.activities.filter((a) => a.kind === "review");
  assert.equal(reviews.length, 4, "PENDING (unsubmitted) reviews are skipped");
  assert.deepEqual(reviews.map((a) => a.action).sort(), ["approved", "changes_requested", "reviewed", "reviewed"]);
  const approved = reviews.find((a) => a.action === "approved")!;
  assert.equal(approved.actor, "alice");
  assert.equal(approved.occurredAt, "2026-06-05T09:00:00Z");
  assert.equal(approved.target?.externalId, "PR_rev", "review targets the tracked PR");
  assert.equal(approved.targetKind, "change_request");
  assert.deepEqual(approved.details, { state: "APPROVED", actor_profile_url: "https://github.com/alice", actor_type: "User" });
  const botReview = reviews.find((a) => a.actor === "review-maintainability")!;
  assert.deepEqual(botReview.details, { state: "COMMENTED", actor_profile_url: "https://github.com/apps/review-maintainability", actor_type: "Bot" });
});

function glMrBundle(state: string, detailedMergeStatus: string) {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: `gid:MR_${state}`, apiVersion: "gitlab.graphql",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: glNode(`gid:MR_${state}`, "9", {
      state, mergedAt: state === "merged" ? "2026-06-01T00:00:00Z" : null, draft: false,
      approved: false, approvalsRequired: 0, headPipeline: { status: "SUCCESS" }, detailedMergeStatus,
    }),
  };
  return src.normalize(raw)!;
}

test("GitLab: a merged MR drops merge_state (NOT_OPEN would otherwise read as 'mergeable')", () => {
  const b = glMrBundle("merged", "NOT_OPEN");
  assert.ok(b.item);
  assert.equal(b.item.state, "merged");
  assert.equal(b.item.mergeState, null, "merged MR carries no merge badge");
  assert.equal(b.item.ciState, "passing");
});

test("GitLab: an open MR keeps its real merge_state", () => {
  const mergeable = glMrBundle("opened", "MERGEABLE").item;
  const blocked = glMrBundle("opened", "CI_MUST_PASS").item;
  assert.ok(mergeable);
  assert.ok(blocked);
  assert.equal(mergeable.mergeState, "mergeable");
  assert.equal(blocked.mergeState, "blocked");
});

test("GitLab: item comment total uses userNotesCount without upvotes", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "change_request",
    externalId: "gid:MR_comments",
    apiVersion: "gitlab.graphql",
    fetchedAt: "2026-06-01T00:00:00Z",
    contentHash: "h",
    payload: glNode("gid:MR_comments", "10", {
      userNotesCount: 5,
      upvotes: 3,
      state: "opened",
      mergedAt: null,
      draft: false,
      approved: false,
      approvalsRequired: 0,
      headPipeline: { status: "SUCCESS" },
      detailedMergeStatus: "MERGEABLE",
    }),
  };
  const item = src.normalize(raw)!.item!;
  assert.equal(item.commentTotal, 5);
  assert.equal(item.demand, 8, "demand remains notes + upvotes");
});

test("GitLab CI refresh fetches configured MR candidates without advancing the watermark", async () => {
  const calls: Array<{ query: string; vars: Record<string, unknown> }> = [];
  const refreshGql: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    calls.push({ query, vars: vars ?? {} });
    return {
      project: {
        mergeRequest: glNode("gid:MR_refresh", "9", {
          state: "merged",
          mergedAt: "2026-06-01T00:00:00Z",
          draft: false,
          approved: false,
          approvalsRequired: 0,
          headPipeline: { status: "SUCCESS" },
          detailedMergeStatus: "NOT_OPEN",
        }),
      },
    };
  }) as GqlClient;
  const src = new GitLabSource(GL_DESC, refreshGql, ["g/p"]);

  const res = await src.fetchRefresh([
    { externalId: "gid:MR_refresh", projectPath: "g/p", iid: 9, reason: "ci_unresolved" },
    { externalId: "gid:MR_skip", projectPath: "outside/project", iid: 1, reason: "ci_unresolved" },
  ], { since: null, full: false });

  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.vars.path, "g/p");
  assert.equal(calls[0]!.vars.iid, "9", "GitLab GraphQL mergeRequest iid is string-valued");
  assert.equal(res.watermark, null, "refresh records must not move the updatedAt watermark");
  assert.equal(res.records[0]!.externalId, "gid:MR_refresh");
  const item = src.normalize(res.records[0]!)?.item;
  assert.equal(item?.ciState, "passing");
  assert.equal(item?.projectPath, "g/p");
});

test("GitLab project events name their issue or merge request by its global id", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "activity",
    externalId: "event:1",
    apiVersion: "gitlab.graphql.rest",
    fetchedAt: "2026-06-01T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "gitlab_project_event",
      project: "g/p",
      event: {
        id: 1,
        action_name: "closed",
        target_type: "Issue",
        target_id: 99,
        target_iid: 5,
        target_title: "Close me",
        created_at: "2026-06-09T12:00:00Z",
        author_username: "gitlab-user",
        author: { username: "gitlab-user", avatar_url: "/uploads/user/avatar/1/photo.png" },
      },
    },
  };
  const b = src.normalize(raw);
  assert.ok(b);
  assert.equal(b!.item, null);
  assert.equal(b!.activities.length, 1);
  assert.equal(b!.activities[0]!.kind, "issue");
  assert.equal(b!.activities[0]!.action, "closed");
  // REST target_id is the database id the GraphQL global id is built from, so
  // the event names the same item the GraphQL sweep stored (gitlab/13).
  assert.deepEqual(b!.activities[0]!.target, { sourceId: GL_DESC.sourceId, externalId: "gid://gitlab/Issue/99" });
  assert.equal(b!.activities[0]!.targetIid, 5);
  assert.equal(b!.activities[0]!.url, "https://gitlab.com/g/p/-/issues/5");
  assert.equal(b!.activities[0]!.details?.actor_avatar_url, "https://gitlab.com/uploads/user/avatar/1/photo.png");
});

test("GitLab project events link reliable push destinations and comments to their note permalink", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const ev = (id: number, event: Record<string, unknown>): RawRecord => ({
    entityKind: "activity",
    externalId: `event:${id}`,
    apiVersion: "gitlab.graphql.rest",
    fetchedAt: "2026-06-01T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "gitlab_project_event",
      project: "g/p",
      event: { id, created_at: "2026-06-09T12:00:00Z", author_username: "gitlab-user", ...event },
    },
  });

  const push = src.normalize(ev(2, {
    action_name: "pushed to",
    push_data: { ref: "main", commit_from: "aaaaaaaa", commit_to: "bbbbbbbb" },
  }))!.activities[0]!;
  assert.equal(push.url, "https://gitlab.com/g/p/-/compare/aaaaaaaa...bbbbbbbb");

  const otherAuthor = src.normalize(ev(20, {
    action_name: "pushed to",
    author: { username: "different-user", avatar_url: "https://gitlab.com/uploads/other.png" },
    push_data: { ref: "main", commit_from: "aaaaaaaa", commit_to: "bbbbbbbb" },
  }))!.activities[0]!;
  assert.equal(otherAuthor.details?.actor_avatar_url, undefined, "a mismatched author must not supply this actor's photo");

  // A note event's target_iid is the NOTE id, not the parent item iid; the parent
  // lives in event.note.noteable_iid. Comments (plain Note, plus DiffNote and
  // DiscussionNote) are kind "comment" and link to the noteable item, anchored at
  // the specific note.
  const mrComment = src.normalize(ev(3, {
    action_name: "commented on", target_type: "Note", target_iid: 77, target_title: "A note",
    note: { id: 77, noteable_type: "MergeRequest", noteable_iid: 5 },
  }))!.activities[0]!;
  assert.equal(mrComment.kind, "comment");
  assert.equal(mrComment.targetIid, 5, "comment targets the noteable item, not the note id");
  assert.equal(mrComment.url, "https://gitlab.com/g/p/-/merge_requests/5#note_77");

  const issueDiffComment = src.normalize(ev(4, {
    action_name: "commented on", target_type: "DiffNote", target_iid: 88,
    note: { id: 88, noteable_type: "Issue", noteable_iid: 9 },
  }))!.activities[0]!;
  assert.equal(issueDiffComment.kind, "comment", "DiffNote is a comment, not a repository event");
  assert.equal(issueDiffComment.url, "https://gitlab.com/g/p/-/issues/9#note_88");

  const discussionComment = src.normalize(ev(5, {
    action_name: "commented on", target_type: "DiscussionNote",
    note: { id: 90, noteable_type: "MergeRequest", noteable_iid: 11 },
  }))!.activities[0]!;
  assert.equal(discussionComment.kind, "comment");
  assert.equal(discussionComment.url, "https://gitlab.com/g/p/-/merge_requests/11#note_90");

  // A note names its issue or merge request by database id, which is the
  // number in that item's GraphQL global id (gitlab/13).
  const mrNote = src.normalize(ev(7, {
    action_name: "commented on", target_type: "DiffNote", target_id: 70,
    note: { id: 70, noteable_type: "MergeRequest", noteable_id: 4321, noteable_iid: 5 },
  }))!.activities[0]!;
  assert.deepEqual(mrNote.target, { sourceId: GL_DESC.sourceId, externalId: "gid://gitlab/MergeRequest/4321" });
  assert.equal(mrNote.targetKind, "comment", "the target kind is unchanged");
  const issueNote = src.normalize(ev(8, {
    action_name: "commented on", target_type: "Note",
    note: { id: 71, noteable_type: "Issue", noteable_id: 98, noteable_iid: 9 },
  }))!.activities[0]!;
  assert.deepEqual(issueNote.target, { sourceId: GL_DESC.sourceId, externalId: "gid://gitlab/Issue/98" });
  // A commit comment has no tracked item, and a note without a usable id names none.
  const commitNote = src.normalize(ev(9, {
    action_name: "commented on", target_type: "DiffNote",
    note: { id: 72, noteable_type: "Commit", noteable_id: 5 },
  }))!.activities[0]!;
  assert.equal(commitNote.target, null);
  assert.equal(mrComment.target, null, "no noteable_id, no target");
  const badId = src.normalize(ev(10, {
    action_name: "commented on", target_type: "Note",
    note: { id: 73, noteable_type: "MergeRequest", noteable_id: "12; drop", noteable_iid: 5 },
  }))!.activities[0]!;
  assert.equal(badId.target, null);
  // A push names no item.
  assert.equal(push.target, null);

  // Conservative fallback: a comment whose noteable cannot be resolved stays
  // unlinked rather than pointing at a guessed (wrong) location.
  const orphan = src.normalize(ev(6, { action_name: "commented on", target_type: "Note", target_iid: 12 }))!.activities[0]!;
  assert.equal(orphan.kind, "comment");
  assert.equal(orphan.url, null);
});

test("GitLab fetch and normalize includes commit body and default branch refs from REST", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "projects/g%2Fp") {
      return { default_branch: "main" } as T;
    }
    if (path === "projects/g%2Fp/repository/commits") {
      return (params?.page === 1
        ? [
            {
              id: "cafebabefeed",
              short_id: "cafebabe",
              title: "Wire commit body",
              message: "Wire commit body\n\nDetailed body",
              web_url: "https://gitlab.com/g/p/-/commit/cafebabefeed",
              committed_date: "2026-06-09T10:00:00Z",
              author_name: "GitLab Dev",
              author_email: "gitlab@example.com",
            },
          ]
        : []) as T;
    }
    if (path === "projects/g%2Fp/events") {
      return [] as T;
    }
    if (path === "projects/g%2Fp/merge_requests") return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  const activityBundles = res.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!);
  const commit = activityBundles.find((b) => b.activities[0]!.kind === "commit")!.activities[0]!;
  assert.ok(calls.some((c) => c.path === "projects/g%2Fp"));
  assert.ok(calls.some((c) => c.path === "projects/g%2Fp/repository/commits" && c.params?.since === "2026-06-01T00:00:00Z"));
  assert.equal(commit.actorKey, "email:08c2f7b1d187a0ca");
  assert.deepEqual(commit.details, {
    sha: "cafebabefeed",
    message: "Wire commit body",
    body: "Detailed body",
    branch: "main",
    ref: "refs/heads/main",
    default_branch: "main",
  });
});

test("GitLab fetch expands live side branches via compare and labels their commits", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const glMainCommit = {
    id: "cafebabefeed",
    short_id: "cafebabe",
    title: "On main",
    message: "On main",
    web_url: "https://gitlab.com/g/p/-/commit/cafebabefeed",
    committed_date: "2026-06-09T10:00:00Z",
    author_name: "GitLab Dev",
    author_email: "gitlab@example.com",
  };
  const glSideCommit = {
    id: "feedfacecafe",
    short_id: "feedface",
    title: "On a side branch",
    message: "On a side branch",
    web_url: "https://gitlab.com/g/p/-/commit/feedfacecafe",
    committed_date: "2026-06-09T11:30:00Z",
    author_name: "GitLab Dev",
    author_email: "gitlab@example.com",
  };
  const glPushEvent = (id: number, createdAt: string, ref: string, refType: string, action: string) => ({
    id,
    action_name: action === "removed" ? "deleted" : "pushed to",
    created_at: createdAt,
    author_username: "gitlab-user",
    push_data: { ref, ref_type: refType, action, commit_from: "aaaaaaaa", commit_to: "bbbbbbbb" },
  });
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/repository/commits") return (params?.page === 1 ? [glMainCommit] : []) as T;
    if (path === "projects/g%2Fp/events") {
      return (params?.page === 1
        ? [
            glPushEvent(10, "2026-06-09T11:31:00Z", "feature-x", "branch", "pushed"), // live side branch
            glPushEvent(11, "2026-06-09T11:32:00Z", "main", "branch", "pushed"), // default: never compared
            glPushEvent(12, "2026-06-09T11:33:00Z", "gone", "branch", "removed"), // deleted: skipped
            glPushEvent(13, "2026-06-09T11:34:00Z", "v1", "tag", "created"), // tag: skipped
            glPushEvent(14, "2026-05-01T00:00:00Z", "stale", "branch", "pushed"), // before the watermark
          ]
        : []) as T;
    }
    if (path === "projects/g%2Fp/repository/compare") return { commits: [glSideCommit] } as T;
    if (path === "projects/g%2Fp/merge_requests") return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);

  const compares = calls.filter((c) => c.path === "projects/g%2Fp/repository/compare");
  assert.deepEqual(
    compares.map((c) => ({ from: c.params?.from, to: c.params?.to })),
    [{ from: "main", to: "feature-x" }],
    "only the live side branch pushed since the watermark is compared",
  );

  const commits = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit");
  assert.equal(commits.length, 2);
  const side = commits.find((a) => (a.details as any).sha === "feedfacecafe")!;
  assert.deepEqual(side.details, {
    sha: "feedfacecafe",
    message: "On a side branch",
    branch: "feature-x",
    ref: "refs/heads/feature-x",
    default_branch: "main",
  });
  const main = commits.find((a) => (a.details as any).sha === "cafebabefeed")!;
  assert.deepEqual(main.details, {
    sha: "cafebabefeed",
    message: "On main",
    branch: "main",
    ref: "refs/heads/main",
    default_branch: "main",
  });
});

test("GitLab asks the commit list for stats and resolves compare-only commits by sha", async () => {
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  // The list feed inlines `stats` once asked; the compare feed never does, so
  // its commits cost one single-commit GET each.
  const listed = {
    id: "cafebabefeed",
    title: "On main",
    message: "On main",
    web_url: "https://gitlab.com/g/p/-/commit/cafebabefeed",
    committed_date: "2026-06-09T10:00:00Z",
    author_name: "GitLab Dev",
    author_email: "gitlab@example.com",
    parent_ids: ["0000001"],
    stats: { additions: 9, deletions: 1, total: 10 },
  };
  const compared = {
    id: "feedfacecafe",
    title: "On a side branch",
    message: "On a side branch",
    web_url: "https://gitlab.com/g/p/-/commit/feedfacecafe",
    committed_date: "2026-06-09T11:30:00Z",
    author_name: "GitLab Dev",
    author_email: "gitlab@example.com",
    parent_ids: ["0000001"],
  };
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/repository/commits") return (params?.page === 1 ? [listed] : []) as T;
    if (path === "projects/g%2Fp/events") {
      return (params?.page === 1
        ? [{
            id: 10,
            action_name: "pushed to",
            created_at: "2026-06-09T11:31:00Z",
            author_username: "gitlab-user",
            push_data: { ref: "feature-x", ref_type: "branch", action: "pushed", commit_from: "aaaaaaaa", commit_to: "bbbbbbbb" },
          }]
        : []) as T;
    }
    if (path === "projects/g%2Fp/repository/compare") return { commits: [compared] } as T;
    if (path === "projects/g%2Fp/repository/commits/feedfacecafe") return { ...compared, stats: { additions: 3, deletions: 7, total: 10 } } as T;
    if (path === "projects/g%2Fp/merge_requests") return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);

  const list = calls.find((c) => c.path === "projects/g%2Fp/repository/commits")!;
  assert.equal(list.params?.with_stats, true, "the list feed is asked for stats, which costs no extra request");
  const perSha = calls.filter((c) => c.path.startsWith("projects/g%2Fp/repository/commits/"));
  assert.deepEqual(perSha.map((c) => c.path), ["projects/g%2Fp/repository/commits/feedfacecafe"], "only the compare-derived commit needs its own call");

  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  assert.deepEqual(
    details.find((d) => d.sha === "cafebabefeed"),
    { sha: "cafebabefeed", message: "On main", branch: "main", ref: "refs/heads/main", default_branch: "main", additions: 9, deletions: 1 },
  );
  assert.deepEqual(
    details.find((d) => d.sha === "feedfacecafe"),
    { sha: "feedfacecafe", message: "On a side branch", branch: "feature-x", ref: "refs/heads/feature-x", default_branch: "main", additions: 3, deletions: 7 },
  );
});

test("GitLab links landing commits to their merge request from one bounded listing", async () => {
  // GitLab has no batch that resolves a commit to its merge request, and one
  // request per commit is a different cost class. The merged merge-request list
  // names the three commits a merge request LANDS as (merge, squash, head), so
  // one listing per project, bounded by the age of the commits being stored,
  // links those and leaves every other commit unknown.
  const calls: Array<{ path: string; params: Record<string, unknown> | undefined }> = [];
  const commit = (id: string, date: string, parents = 1) => ({
    id,
    title: `Commit ${id}`,
    message: `Commit ${id}`,
    web_url: `https://gitlab.com/g/p/-/commit/${id}`,
    committed_date: date,
    author_name: "GitLab Dev",
    author_email: "gitlab@example.com",
    parent_ids: Array.from({ length: parents }, (_, i) => `000000${i}`),
    stats: { additions: 1, deletions: 1, total: 2 },
  });
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    calls.push({ path, params });
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/events") return [] as T;
    if (path === "projects/g%2Fp/repository/commits") {
      return (params?.page === 1
        ? [
            commit("aaaa0001", "2026-06-09T12:00:00Z", 2),
            commit("aaaa0002", "2026-06-08T09:00:00Z"),
            commit("aaaa0003", "2026-06-07T08:30:00Z"),
            commit("aaaa0004", "2026-06-05T10:00:00Z"),
          ]
        : []) as T;
    }
    if (path === "projects/g%2Fp/merge_requests") {
      return (params?.page === 1
        ? [
            { id: 501, iid: 12, merge_commit_sha: "aaaa0001", squash_commit_sha: null, sha: "ffff0001" },
            { id: 502, iid: 13, merge_commit_sha: null, squash_commit_sha: "aaaa0002", sha: "ffff0002" },
            { id: 503, iid: 14, merge_commit_sha: null, squash_commit_sha: null, sha: "aaaa0003" },
          ]
        : []) as T;
    }
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);

  const listings = calls.filter((c) => c.path === "projects/g%2Fp/merge_requests");
  assert.equal(listings.length, 1, "one listing for the project, not one request per commit");
  assert.equal(listings[0]!.params?.state, "merged");
  // A day before the OLDEST commit being stored: a merge request is updated no
  // earlier than its landing commit, so this bound cannot miss one.
  assert.equal(listings[0]!.params?.updated_after, "2026-06-04T10:00:00.000Z");

  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  const bySha = (sha: string) => details.find((d) => d.sha === sha)!;
  assert.deepEqual(bySha("aaaa0001").change_request, { ref: "gitlab:gitlab.com|gid://gitlab/MergeRequest/501", iid: 12 }, "the merge commit");
  assert.deepEqual(bySha("aaaa0002").change_request, { ref: "gitlab:gitlab.com|gid://gitlab/MergeRequest/502", iid: 13 }, "the squash commit");
  assert.deepEqual(bySha("aaaa0003").change_request, { ref: "gitlab:gitlab.com|gid://gitlab/MergeRequest/503", iid: 14 }, "the head commit of a fast-forward merge");
  // Not one of the three landing commits: unknown, never `null`. It may well
  // belong to a merge request; this listing cannot say.
  assert.ok(!("change_request" in bySha("aaaa0004")));
});

test("the GitLab merged merge-request listing pages, newest-updated first, and the first writer keeps a sha", async () => {
  const calls: Array<Record<string, unknown> | undefined> = [];
  const commit = (id: string, date: string) => ({
    id, title: id, message: id, committed_date: date, author_name: "D", author_email: "d@example.com", parent_ids: ["0"], stats: { additions: 1, deletions: 0, total: 1 },
  });
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/events") return [] as T;
    if (path === "projects/g%2Fp/repository/commits") {
      return (params?.page === 1 ? [commit("aaaa0001", "2026-06-09T12:00:00Z"), commit("aaaa0002", "2026-06-08T12:00:00Z")] : []) as T;
    }
    if (path === "projects/g%2Fp/merge_requests") {
      calls.push(params);
      if (params?.page === 1) {
        // A full page: the listing goes on. The first row and the last both
        // name aaaa0001; the listing is newest-updated first, so the first is
        // the merge request the commit most recently landed as.
        return [
          { id: 600, iid: 60, merge_commit_sha: "aaaa0001", squash_commit_sha: null, sha: "ffff0600" },
          ...Array.from({ length: 98 }, (_, i) => ({ id: 700 + i, iid: 70 + i, merge_commit_sha: `ffff${String(i).padStart(4, "0")}`, squash_commit_sha: null, sha: `eeee${String(i).padStart(4, "0")}` })),
          { id: 601, iid: 61, merge_commit_sha: null, squash_commit_sha: null, sha: "aaaa0001" },
        ] as T;
      }
      if (params?.page === 2) return [{ id: 602, iid: 62, merge_commit_sha: null, squash_commit_sha: "aaaa0002", sha: "ffff0602" }] as T;
      return [] as T;
    }
    throw new Error(`unexpected REST path ${path}`);
  };
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);
  assert.deepEqual(calls.map((c) => c?.page), [1, 2], "a full page asks for the next; a short page ends the listing");
  assert.ok(calls.every((c) => c?.order_by === "updated_at" && c?.sort === "desc" && c?.per_page === 100));

  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  const bySha = (sha: string) => details.find((d) => d.sha === sha)!;
  assert.deepEqual(bySha("aaaa0001").change_request, { ref: "gitlab:gitlab.com|gid://gitlab/MergeRequest/600", iid: 60 }, "the first row to name a sha keeps it");
  assert.deepEqual(bySha("aaaa0002").change_request, { ref: "gitlab:gitlab.com|gid://gitlab/MergeRequest/602", iid: 62 }, "a link found on the second page");
});

test("the GitLab listing is bounded by default-branch commits, not by an old side-branch commit", async () => {
  const calls: Array<Record<string, unknown> | undefined> = [];
  const commit = (id: string, date: string) => ({
    id, title: id, message: id, committed_date: date, author_name: "D", author_email: "d@example.com", parent_ids: ["0"], stats: { additions: 1, deletions: 0, total: 1 },
  });
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/events") {
      return (params?.page === 1
        ? [{ id: 10, action_name: "pushed to", created_at: "2026-06-09T11:31:00Z", author_username: "u", push_data: { ref: "feature-x", ref_type: "branch", action: "pushed", commit_from: "a", commit_to: "b" } }]
        : []) as T;
    }
    if (path === "projects/g%2Fp/repository/commits") return (params?.page === 1 ? [commit("aaaa0001", "2026-06-09T12:00:00Z")] : []) as T;
    // A long-lived side branch whose first unique commit is years old.
    if (path === "projects/g%2Fp/repository/compare") return { commits: [commit("bbbb0001", "2023-01-01T00:00:00Z")] } as T;
    if (path === "projects/g%2Fp/merge_requests") {
      calls.push(params);
      return [] as T;
    }
    throw new Error(`unexpected REST path ${path}`);
  };
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.updated_after, "2026-06-08T12:00:00.000Z", "a day before the oldest DEFAULT-BRANCH commit");
});

test("a failed GitLab merge-request listing leaves commits unlinked, not the sweep partial", async () => {
  const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/events") return [] as T;
    if (path === "projects/g%2Fp/repository/commits") {
      return (params?.page === 1
        ? [{ id: "aaaa0001", title: "T", message: "T", committed_date: "2026-06-09T12:00:00Z", author_name: "D", author_email: "d@example.com", parent_ids: ["0"], stats: { additions: 1, deletions: 0, total: 1 } }]
        : []) as T;
    }
    if (path === "projects/g%2Fp/merge_requests") throw new Error("REST HTTP 502");
    throw new Error(`unexpected REST path ${path}`);
  };
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true, "the link is a decoration; failing to read it must not block the soft-delete pass");
  const details = res.records
    .filter((r) => r.entityKind === "activity")
    .map((r) => src.normalize(r)!.activities[0]!)
    .filter((a) => a.kind === "commit")
    .map((a) => a.details as any);
  assert.equal(details.length, 1);
  assert.ok(!("change_request" in details[0]!));
});

test("GitLab asks for no merge-request listing when the sweep stored no commits", async () => {
  const calls: string[] = [];
  const rest: RestClient = async <T = any>(path: string): Promise<T> => {
    calls.push(path);
    if (path === "projects/g%2Fp") return { default_branch: "main" } as T;
    if (path === "projects/g%2Fp/events") return [] as T;
    if (path === "projects/g%2Fp/repository/commits") return [] as T;
    if (path === "projects/g%2Fp/merge_requests") return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, true);
  assert.ok(!calls.includes("projects/g%2Fp/merge_requests"), "nothing to link, so nothing is asked");
});

test("a stored GitLab merge commit drops the stats its payload carries", () => {
  // `with_stats` returns counts for merges unasked, and stored raw is replayed
  // as-is — so the merge rule has to hold on the normalize side too.
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "activity",
    externalId: "commit:g%2Fp:merge01",
    apiVersion: "gitlab.graphql.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "gitlab_commit",
      project: "g/p",
      defaultBranch: "main",
      commit: {
        id: "merge01",
        title: "Merge branch 'feature-x'",
        message: "Merge branch 'feature-x'",
        web_url: "https://gitlab.com/g/p/-/commit/merge01",
        committed_date: "2026-06-09T10:00:00Z",
        author_name: "GitLab Dev",
        author_email: "gitlab@example.com",
        parent_ids: ["0000001", "0000002"],
        stats: { additions: 400, deletions: 120, total: 520 },
      },
    },
  };
  assert.deepEqual(src.normalize(raw)!.activities[0]!.details, {
    sha: "merge01",
    message: "Merge branch 'feature-x'",
    branch: "main",
    ref: "refs/heads/main",
    default_branch: "main",
    merge: true,
  });
});

test("a GitLab commit row says when it is a merge and names the default branch", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const commitRaw = (sha: string, parents: number, extra: Record<string, unknown>): RawRecord => ({
    entityKind: "activity",
    externalId: `commit:g%2Fp:${sha}`,
    apiVersion: "gitlab.graphql.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "gitlab_commit",
      project: "g/p",
      ...extra,
      commit: {
        id: sha,
        title: "Subject",
        message: "Subject",
        web_url: `https://gitlab.com/g/p/-/commit/${sha}`,
        committed_date: "2026-06-09T10:00:00Z",
        author_name: "GitLab Dev",
        author_email: "gitlab@example.com",
        parent_ids: Array.from({ length: parents }, (_, i) => `000000${i}`),
      },
    },
  });
  const details = (raw: RawRecord) => src.normalize(raw)!.activities[0]!.details as Record<string, unknown>;

  const merge = details(commitRaw("bbb0001", 2, { defaultBranch: "main", branches: ["main"] }));
  assert.equal(merge.merge, true);
  assert.equal(merge.default_branch, "main");

  const plain = details(commitRaw("bbb0002", 1, { defaultBranch: "main", branches: ["main"] }));
  assert.ok(!("merge" in plain), "absent, not false: only a merge carries the key");

  const side = details(commitRaw("bbb0003", 1, { defaultBranch: "main", branches: ["feature-x"] }));
  assert.equal(side.branch, "feature-x");
  assert.equal(side.default_branch, "main");

  const unknown = details(commitRaw("bbb0004", 1, {}));
  assert.ok(!("default_branch" in unknown));
});

test("a pre-expansion GitLab commit payload (defaultBranch, no branches) replays unchanged", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "activity",
    externalId: "commit:g%2Fp:0ddba11",
    apiVersion: "gitlab.graphql.rest",
    fetchedAt: "2026-06-09T00:00:00Z",
    contentHash: "h",
    payload: {
      __activityKind: "gitlab_commit",
      project: "g/p",
      defaultBranch: "main",
      commit: {
        id: "0ddba11",
        title: "Old shape",
        message: "Old shape",
        web_url: "https://gitlab.com/g/p/-/commit/0ddba11",
        committed_date: "2026-06-09T10:00:00Z",
        author_name: "GitLab Dev",
        author_email: "gitlab@example.com",
      },
    },
  };
  assert.deepEqual(src.normalize(raw)!.activities[0]!.details, {
    sha: "0ddba11",
    message: "Old shape",
    branch: "main",
    ref: "refs/heads/main",
    default_branch: "main",
  });
});

// --- GitLab: system-note cross-references -----------------------------------

const GL_DESC: SourceDescriptor = { sourceId: "gitlab:gitlab.com", kind: "gitlab", host: "gitlab.com", displayName: null };

function glNode(id: string, iid: string, extra: Record<string, unknown> = {}) {
  return {
    id, iid, title: id, description: `${id} description`, webUrl: `https://gl/${iid}`, state: "opened",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z", closedAt: null,
    author: { username: "a" }, labels: { nodes: [] }, userNotesCount: 0, upvotes: 0, ...extra,
  };
}

// A fake GitLab gql: one project, one MR (MR1 closes I5), two issues. The
// per-item resolve serves relatedMergeRequests + the system notes that drive the
// note-parsing path (mentions, relates, dedup-vs-closes, commit skip).
const glGql: GqlClient = (async (query: string, vars: any) => {
  if (query.includes("mergeRequest(iid")) {
    const notes: Record<string, any[]> = { "1": [{ system: true, body: "mentioned in issue #6" }] };
    return { project: { mergeRequest: { notes: { nodes: notes[vars.iid] ?? [] } } } };
  }
  if (query.includes("issue(iid")) {
    const relMr: Record<string, any[]> = { "5": [{ id: "gid:MR1", iid: "1", state: "opened" }], "6": [] };
    const notes: Record<string, any[]> = {
      "5": [
        { system: true, body: "mentioned in merge request !1" }, // MR1 already closes I5 -> deduped
        { system: true, body: "marked as related to #6" }, // relates I5 <-> I6
        { system: true, body: "mentioned in commit 0af3c1d9" }, // commit -> skipped
      ],
      "6": [
        { system: true, body: "mentioned in issue #5" }, // I5 mentions I6
        { system: false, body: "thanks, see #5" }, // human note -> ignored
      ],
    };
    return { project: { issue: { relatedMergeRequests: { nodes: relMr[vars.iid] ?? [] }, notes: { nodes: notes[vars.iid] ?? [] } } } };
  }
  if (query.includes("mergeRequests(")) {
    return { project: { mergeRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [glNode("gid:MR1", "1", { mergedAt: null, draft: false, approved: false, approvalsRequired: 0, headPipeline: null, detailedMergeStatus: "MERGEABLE" })] } } };
  }
  if (query.includes("issues(")) {
    return { project: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [glNode("gid:I5", "5"), glNode("gid:I6", "6")] } } };
  }
  return {};
}) as GqlClient;

test("GitLab fetch resolves system notes into mentions/relates edges (with closes dedup)", async () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, true);
  const byId = new Map(res.records.map((r) => [r.externalId, r]));
  const edgesOf = (id: string) => src.normalize(byId.get(id)!)!.edges;
  assert.equal(src.normalize(byId.get("gid:I5")!)!.item?.body, "gid:I5 description");
  assert.equal(src.normalize(byId.get("gid:MR1")!)!.item?.body, "gid:MR1 description");

  // I5: MR1 closes it; relates to I6; the "!1" mention is the closing MR (deduped)
  // and the commit ref is skipped -> 0 mentions.
  const i5 = edgesOf("gid:I5");
  const i5closes = i5.filter((e) => e.type === "closes");
  const i5rel = i5.filter((e) => e.type === "relates");
  const i5men = i5.filter((e) => e.type === "mentions");
  assert.equal(i5closes.length, 1, "I5 has the closes edge from MR1");
  assert.equal(i5closes[0]!.from.externalId, "gid:MR1");
  assert.equal(i5men.length, 0, "the closing MR mention is deduped; the commit ref is skipped");
  assert.equal(i5rel.length, 1, "I5 relates to I6");
  // relates endpoints are canonicalized (lexicographic): gid:I5 < gid:I6.
  assert.equal(i5rel[0]!.from.externalId, "gid:I5");
  assert.equal(i5rel[0]!.to.externalId, "gid:I6");

  // I6: mentioned by I5 (issue->issue, non-closing) -> one mention, source -> self.
  const i6men = edgesOf("gid:I6").filter((e) => e.type === "mentions");
  assert.equal(i6men.length, 1);
  assert.equal(i6men[0]!.from.externalId, "gid:I5", "mention points referencer -> self");
  assert.equal(i6men[0]!.to.externalId, "gid:I6");

  // MR1: mentioned by I6 (its own note) -> one mention; no closes on the MR side.
  const mr1 = edgesOf("gid:MR1");
  assert.equal(mr1.filter((e) => e.type === "closes").length, 0);
  const mr1men = mr1.filter((e) => e.type === "mentions");
  assert.equal(mr1men.length, 1);
  assert.equal(mr1men[0]!.from.externalId, "gid:I6");
  assert.equal(mr1men[0]!.to.externalId, "gid:MR1");
});

test("GitLab item queries request provider descriptions", async () => {
  const queries: string[] = [];
  const gql: GqlClient = (async (query: string) => {
    queries.push(query);
    if (query.includes("mergeRequests(")) {
      return { project: { mergeRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    }
    if (query.includes("issues(")) {
      return { project: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
    }
    return {};
  }) as GqlClient;
  const src = new GitLabSource(GL_DESC, gql, ["g/p"]);
  await src.fetch({ since: null, full: true });
  assert.match(queries.find((q) => q.includes("issues(")) ?? "", /\bdescription\b/, "issue query selects description");
  assert.match(queries.find((q) => q.includes("mergeRequests(")) ?? "", /\bdescription\b/, "MR query selects description");
});

test("GitLab resolve pass overlaps per-item round-trips up to the concurrency bound", async () => {
  await withResolveConcurrency("2", async () => {
    const N = 6;
    let inFlight = 0;
    let peak = 0;
    const issues = Array.from({ length: N }, (_, i) => glNode(`gid:I${i}`, String(i)));
    const trackingGql: GqlClient = (async (query: string) => {
      if (query.includes("mergeRequests(")) {
        return { project: { mergeRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
      }
      if (query.includes("issues(")) {
        return { project: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } } };
      }
      if (query.includes("issue(iid")) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        inFlight--;
        return { project: { issue: { relatedMergeRequests: { nodes: [] }, notes: { nodes: [] } } } };
      }
      return {};
    }) as GqlClient;
    const src = new GitLabSource(GL_DESC, trackingGql, ["g/p"]);
    const res = await src.fetch({ since: null, full: true });
    assert.equal(res.complete, true);
    assert.equal(res.records.length, N, "every collected item still produces exactly one record");
    assert.deepEqual(res.records.map((r) => r.externalId), issues.map((n) => n.id), "records stay in collected (input) order");
    assert.ok(peak > 1, `expected real overlap, peak in-flight was ${peak}`);
    assert.ok(peak <= 2, `peak in-flight ${peak} exceeded the configured bound 2`);
  });
});

test("GitLab resolve folds per-item errors in input order and still records every item", async () => {
  await withResolveConcurrency("2", async () => {
    const N = 4;
    const issues = Array.from({ length: N }, (_, i) => glNode(`gid:I${i}`, String(i)));
    // #0 (early) rejects slowly, #2 (later) rejects fast — so completion order
    // is #2 then #0, but firstError must reflect INPUT order (#0).
    const failDelayMs: Record<string, number> = { "0": 20, "2": 0 };
    let inFlight = 0;
    let peak = 0;
    const mixedGql: GqlClient = (async (query: string, vars: any) => {
      if (query.includes("mergeRequests(")) {
        return { project: { mergeRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } };
      }
      if (query.includes("issues(")) {
        return { project: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: issues } } };
      }
      if (query.includes("issue(iid")) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        try {
          if (vars.iid in failDelayMs) {
            await new Promise((r) => setTimeout(r, failDelayMs[vars.iid]));
            throw new Error(`boom#${vars.iid}`);
          }
          return { project: { issue: { relatedMergeRequests: { nodes: [] }, notes: { nodes: [] } } } };
        } finally {
          inFlight--;
        }
      }
      return {};
    }) as GqlClient;
    const src = new GitLabSource(GL_DESC, mixedGql, ["g/p"]);
    const res = await src.fetch({ since: null, full: true });
    assert.equal(res.complete, false, "a per-item resolve failure degrades the sweep to partial");
    assert.match(res.error ?? "", /issue#0 resolve:/, "firstError is the earliest-input failure (#0), not the first to reject (#2)");
    assert.equal(res.records.length, N, "GitLab pass-2 still emits a record per item, even failed ones");
    assert.deepEqual(res.records.map((r) => r.externalId), issues.map((n) => n.id), "records stay in collected (input) order");
    assert.ok(peak > 1 && peak <= 2, `peak in-flight ${peak} should be bounded by 2`);
  });
});

for (const { sweep, failingFetch } of [
  { sweep: "full", failingFetch: "issue" },
  { sweep: "incremental", failingFetch: "change_request" },
  { sweep: "incremental", failingFetch: "activity" },
] as const) {
  test(`a project whose ${failingFetch} fetch fails in a GitLab ${sweep} sweep is caught up by the next incremental`, async () => {
    // Each change time stands for one issue, one merge request and one commit, newest first.
    const changes: Record<string, string[]> = {
      "g/ok": ["2026-06-01T00:00:00Z"],
      "g/flaky": ["2026-06-01T00:00:00Z"],
    };
    let failing = false;
    const failIf = (project: string, fetchKind: string): void => {
      if (failing && project === "g/flaky" && fetchKind === failingFetch) throw new Error("temporary failure");
    };
    const twoProjects: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
      if (query.includes("(iid")) return {}; // per-item resolve: nothing linked
      const project = String(vars?.path);
      const kind = query.includes("mergeRequests(") ? "change_request" : "issue";
      failIf(project, kind);
      const nodes = changes[project]!.map((updatedAt) => glNode(`${project} ${kind} ${updatedAt}`, updatedAt, { updatedAt }));
      const conn = { pageInfo: { hasNextPage: false, endCursor: null }, nodes };
      return { project: kind === "issue" ? { issues: conn } : { mergeRequests: conn } };
    }) as GqlClient;
    const rest: RestClient = async <T = any>(path: string, params?: Record<string, string | number | boolean | null | undefined>): Promise<T> => {
      const [, encoded, surface] = /^projects\/([^/]+)\/?(.*)$/.exec(path)!;
      const project = decodeURIComponent(encoded!);
      if (surface === "") return { default_branch: "main" } as T;
      if (surface !== "repository/commits") return [] as T;
      failIf(project, "activity");
      return changes[project]!
        .filter((at) => !params?.since || at >= String(params.since))
        .map((at) => ({ id: `${project} ${at}`, title: `${project} activity ${at}`, committed_date: at, stats: { additions: 1, deletions: 0 } })) as T;
    };

    const db = await openSqliteStore(":memory:");
    const src = new GitLabSource(GL_DESC, twoProjects, ["g/ok", "g/flaky"], rest);
    const run = async (full: boolean) =>
      syncSource(db, src, full ? null : await db.getWatermark(GL_DESC.sourceId), { full, dryRun: false });

    assert.equal((await run(true)).status, "ok");
    assert.equal(await db.getWatermark(GL_DESC.sourceId), "2026-06-01T00:00:00Z");

    // Both projects change before the partial sweep; the covered one is newer.
    changes["g/ok"]!.unshift("2026-06-10T00:00:00Z");
    changes["g/flaky"]!.unshift("2026-06-08T00:00:00Z");
    failing = true;
    assert.equal((await run(sweep === "full")).status, "partial");

    failing = false;
    assert.equal((await run(false)).status, "ok");
    const stored = [
      ...(await db.listLiveItems()).map((row) => row.external_id),
      ...(await db.listActivities()).filter((row) => row.kind === "commit").map((row) => row.title),
    ];
    const expected = Object.entries(changes).flatMap(([project, times]) =>
      times.flatMap((at) => ["issue", "change_request", "activity"].map((kind) => `${project} ${kind} ${at}`)));
    assert.deepEqual(stored.sort(), expected.sort(), "the incremental reads the failed project's change from before the partial sweep");
    assert.equal(await db.getWatermark(GL_DESC.sourceId), "2026-06-10T00:00:00Z", "a complete sweep advances the watermark");
    await db.close();
  });
}

// `count` changed items of one kind, newest first and one second apart, served
// 50 per page with an offset cursor; the other kind is empty.
function glPagedSource(kind: "issue" | "change_request", count: number): { src: GitLabSource; newest: string; resolves: () => number } {
  const at = (index: number) => new Date(Date.parse("2026-06-10T00:00:00Z") - index * 1000).toISOString();
  const nodes = Array.from({ length: count }, (_, i) => glNode(`gid:${kind}_${i}`, String(i + 1), { updatedAt: at(i) }));
  let resolves = 0;
  const paged: GqlClient = (async (query: string, vars?: Record<string, unknown>) => {
    if (query.includes("(iid")) {
      resolves++;
      return {};
    }
    const queried = query.includes("mergeRequests(") ? "change_request" : "issue";
    const start = Number(vars?.cursor ?? 0);
    const end = start + 50;
    const conn = queried === kind
      ? { pageInfo: { hasNextPage: end < nodes.length, endCursor: String(end) }, nodes: nodes.slice(start, end) }
      : { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
    return { project: queried === "issue" ? { issues: conn } : { mergeRequests: conn } };
  }) as GqlClient;
  return { src: new GitLabSource(GL_DESC, paged, ["g/p"]), newest: at(0), resolves: () => resolves };
}

for (const kind of ["change_request", "issue"] as const) {
  test(`a GitLab incremental sweep that stops at the ${kind} page cap is partial and holds the watermark`, async () => {
    const { src, newest, resolves } = glPagedSource(kind, 2101);
    const capped = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
    assert.equal(capped.complete, false, "101 changed items were not read");
    assert.match(capped.error ?? "", new RegExp(`g/p ${kind}: stopped after 2000 records with more pages left`));
    assert.equal(capped.watermark, null, "the unread items are newer than the stored watermark, so it is held");
    assert.equal(resolves(), 0, "a sweep that will stop here again spends no per-item lookups");

    const full = await src.fetch({ since: "2026-06-01T00:00:00Z", full: true });
    assert.equal(full.records.length, 2101, "the next full sweep reads the items past the incremental cap");
    assert.equal(full.complete, true);
    assert.equal(full.watermark, newest);
  });
}

test("a GitLab full sweep that stops at the page cap is partial, so the unread items are not tombstoned", async () => {
  const { src, newest } = glPagedSource("change_request", 4001);
  const res = await src.fetch({ since: null, full: true });
  assert.equal(res.complete, false, "one merge request was not read");
  assert.match(res.error ?? "", /g\/p change_request: stopped after 4000 records with more pages left/);
  assert.equal(res.records.length, 4000, "what was read is kept");
  assert.equal(res.watermark, newest, "only older items are missing, so the watermark still advances");
});

test("a failed GitLab default-branch lookup holds the watermark, and the next incremental reads the side branch", async () => {
  let failing = true;
  const commit = (id: string) => ({ id, title: id, committed_date: "2026-06-09T11:30:00Z", stats: { additions: 1, deletions: 0 } });
  const push = { id: 10, action_name: "pushed to", created_at: "2026-06-09T11:31:00Z", push_data: { ref: "feature-x", ref_type: "branch", action: "pushed" } };
  const rest: RestClient = async <T = any>(path: string): Promise<T> => {
    if (path === "projects/g%2Fp") {
      if (failing) throw new Error("REST HTTP 500: Server Error");
      return { default_branch: "main" } as T;
    }
    if (path === "projects/g%2Fp/repository/commits") return [commit("aaa111")] as T;
    if (path === "projects/g%2Fp/events") return [push] as T;
    if (path === "projects/g%2Fp/repository/compare") return { commits: [commit("bbb222")] } as T;
    if (path === "projects/g%2Fp/merge_requests") return [] as T;
    throw new Error(`unexpected REST path ${path}`);
  };

  const src = new GitLabSource(GL_DESC, glGql, ["g/p"], rest);
  const res = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  assert.equal(res.complete, false, "side branches cannot be compared without the default branch");
  assert.match(res.error ?? "", /g\/p activity: REST HTTP 500/);
  assert.equal(res.watermark, null);

  failing = false;
  const retry = await src.fetch({ since: "2026-06-01T00:00:00Z", full: false });
  const commits = retry.records.filter((r) => r.entityKind === "activity").map((r) => src.normalize(r)!.activities[0]!).filter((a) => a.kind === "commit");
  assert.deepEqual(commits.map((a) => (a.details as any).sha).sort(), ["aaa111", "bbb222"]);
  assert.equal(retry.complete, true);
  assert.ok(retry.watermark, "a complete sweep advances the watermark");
});

test("GitLab CI refresh folds per-candidate errors in input order, dropping failed records", async () => {
  await withResolveConcurrency("2", async () => {
    const okNode = (iid: string) => glNode(`gid:MR_${iid}`, iid, {
      state: "merged", mergedAt: "2026-06-01T00:00:00Z", draft: false,
      approved: false, approvalsRequired: 0, headPipeline: { status: "SUCCESS" }, detailedMergeStatus: "NOT_OPEN",
    });
    const failDelayMs: Record<string, number> = { "1": 20, "3": 0 }; // #1 slow, #3 fast
    const mixedGql: GqlClient = (async (_query: string, vars?: Record<string, unknown>) => {
      const iid = String(vars?.iid);
      if (iid in failDelayMs) {
        await new Promise((r) => setTimeout(r, failDelayMs[iid]));
        throw new Error(`boom!${iid}`);
      }
      return { project: { mergeRequest: okNode(iid) } };
    }) as GqlClient;
    const src = new GitLabSource(GL_DESC, mixedGql, ["g/p"]);
    const res = await src.fetchRefresh(
      [1, 2, 3, 4].map((iid) => ({ externalId: `gid:MR_${iid}`, projectPath: "g/p", iid, reason: "ci_unresolved" as const })),
      { since: null, full: false },
    );
    assert.equal(res.complete, false, "a failed candidate degrades the sweep");
    assert.match(res.error ?? "", /!1 ci refresh:/, "firstError is the earliest-input failure (!1), not the first to reject (!3)");
    assert.deepEqual(res.records.map((r) => r.externalId), ["gid:MR_2", "gid:MR_4"], "only survivors record, in input order");
    assert.equal(res.watermark, null);
  });
});

test("GitLab: MR approvers normalize into approved review activities", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "gid:MR_appr", apiVersion: "gitlab.graphql",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: glNode("gid:MR_appr", "9", {
      state: "merged", mergedAt: "2026-06-05T00:00:00Z", updatedAt: "2026-06-06T00:00:00Z", draft: false,
      approved: true, approvalsRequired: 1,
      approvedBy: { nodes: [{ username: "alice" }, { username: "bob" }] },
      headPipeline: { status: "SUCCESS" }, detailedMergeStatus: "NOT_OPEN",
    }),
  };
  const reviews = src.normalize(raw)!.activities.filter((a) => a.kind === "review");
  assert.equal(reviews.length, 2, "one review activity per current approver");
  assert.ok(reviews.every((a) => a.action === "approved"), "GitLab review activity is always an approval");
  assert.deepEqual(reviews.map((a) => a.actor).sort(), ["alice", "bob"]);
  assert.equal(reviews[0]!.occurredAt, "2026-06-05T00:00:00Z", "dated by merged_at when merged");
  assert.equal(reviews[0]!.target?.externalId, "gid:MR_appr");
});

test("GitLab: resolvable discussions normalize into review-thread detail", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "gid:MR_threads", apiVersion: "gitlab.graphql",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: glNode("gid:MR_threads", "9", {
      state: "opened", mergedAt: null, draft: false,
      approved: false, approvalsRequired: 0,
      resolvableDiscussionsCount: 1,
      resolvedDiscussionsCount: 0,
      headPipeline: { status: "SUCCESS" },
      detailedMergeStatus: "DISCUSSIONS_NOT_RESOLVED",
      discussions: [
        {
          id: "discussion-1",
          notes: [
            {
              id: 101,
              resolvable: true,
              resolved: false,
              body: "Please cover this branch.",
              web_url: "https://gitlab.com/g/p/-/merge_requests/9#note_101",
              created_at: "2026-06-01T01:00:00Z",
              updated_at: "2026-06-01T01:05:00Z",
              author: { username: "reviewer", avatar_url: "/uploads/-/system/user/avatar/1/avatar.png" },
              position: { new_path: "src/app.ts", new_line: 12, line_range: { start: { new_line: 10 } } },
            },
            {
              id: 102,
              resolvable: true,
              resolved: false,
              body: "Follow-up two days later.",
              web_url: "https://gitlab.com/g/p/-/merge_requests/9#note_102",
              created_at: "2026-06-03T08:00:00Z",
              updated_at: "2026-06-03T08:00:00Z",
              author: { username: "author", avatar_url: null },
            },
          ],
        },
      ],
    }),
  };
  const bundle = src.normalize(raw)!;
  assert.equal(bundle.item?.openReviewThreads, 1);
  const thread = bundle.reviewThreads![0]!;
  assert.equal(thread.externalId, "discussion-1");
  assert.equal(thread.isResolved, false);
  assert.equal(thread.path, "src/app.ts");
  assert.equal(thread.startLine, 10);
  assert.equal(thread.line, 12);
  assert.equal(thread.comments[0]!.author, "reviewer");
  assert.equal(thread.comments[0]!.body, "Please cover this branch.");
  // A host-relative GitLab avatar resolves to an absolute URL against the source host.
  assert.equal(thread.comments[0]!.avatarUrl, "https://gitlab.com/uploads/-/system/user/avatar/1/avatar.png");
  // lastCommentAt is the newest note activity across the whole discussion.
  assert.equal(thread.lastCommentAt, "2026-06-03T08:00:00Z");
});

test("GitLab: review-thread comments deep-link to the note permalink when the REST note has no web_url", () => {
  // GitLab's REST /merge_requests/:iid/discussions notes carry NO web_url, so
  // without building the permalink a review comment falls back to the bare MR url
  // (no #note anchor) — unlike GitHub, whose review comments deep-link to
  // #discussion_r<id>. Build <mr_url>#note_<id> from the note id instead.
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "gid:MR_note", apiVersion: "gitlab.graphql",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: glNode("gid:MR_note", "9", {
      state: "opened", mergedAt: null, draft: false, approved: false, approvalsRequired: 0,
      resolvableDiscussionsCount: 1, resolvedDiscussionsCount: 0,
      headPipeline: { status: "SUCCESS" }, detailedMergeStatus: "DISCUSSIONS_NOT_RESOLVED",
      discussions: [
        {
          id: "disc-no-weburl",
          notes: [
            // realistic REST shape: no web_url field on the note
            { id: 555, resolvable: true, resolved: false, body: "first", created_at: "2026-06-01T01:00:00Z", updated_at: "2026-06-01T01:00:00Z", author: { username: "a" }, position: { new_path: "x.ts", new_line: 1 } },
            { id: 556, resolvable: true, resolved: false, body: "reply", created_at: "2026-06-01T02:00:00Z", updated_at: "2026-06-01T02:00:00Z", author: { username: "b" } },
          ],
        },
      ],
    }),
  };
  const thread = src.normalize(raw)!.reviewThreads![0]!;
  // glNode sets webUrl https://gl/9, so the MR url is https://gl/9.
  assert.equal(thread.comments[0]!.url, "https://gl/9#note_555", "comment url is the note permalink built from the MR url + note id");
  assert.equal(thread.comments[1]!.url, "https://gl/9#note_556");
  assert.equal(thread.url, "https://gl/9#note_555", "the thread url inherits its first comment's note permalink");
});

test("GitLab: a review note's own web_url is preferred over a constructed permalink", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "change_request", externalId: "gid:MR_weburl", apiVersion: "gitlab.graphql",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: glNode("gid:MR_weburl", "9", {
      state: "opened", mergedAt: null, draft: false, approved: false, approvalsRequired: 0,
      resolvableDiscussionsCount: 1, resolvedDiscussionsCount: 0,
      headPipeline: { status: "SUCCESS" }, detailedMergeStatus: "DISCUSSIONS_NOT_RESOLVED",
      discussions: [
        { id: "d", notes: [{ id: 7, resolvable: true, resolved: false, body: "x", web_url: "https://gitlab.com/g/p/-/merge_requests/9#note_7", created_at: "2026-06-01T01:00:00Z", updated_at: "2026-06-01T01:00:00Z", author: { username: "a" }, position: { new_path: "x.ts", new_line: 1 } }] },
      ],
    }),
  };
  const thread = src.normalize(raw)!.reviewThreads![0]!;
  assert.equal(thread.comments[0]!.url, "https://gitlab.com/g/p/-/merge_requests/9#note_7");
});

test("GitLab: a null diff line position falls back to the other side instead of line 0", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const threadFor = (position: unknown) => {
    const raw: RawRecord = {
      entityKind: "change_request", externalId: "gid:MR_pos", apiVersion: "gitlab.graphql",
      fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
      payload: glNode("gid:MR_pos", "9", {
        state: "opened", mergedAt: null, draft: false, approved: false, approvalsRequired: 0,
        resolvableDiscussionsCount: 1, resolvedDiscussionsCount: 0,
        headPipeline: { status: "SUCCESS" }, detailedMergeStatus: "DISCUSSIONS_NOT_RESOLVED",
        discussions: [
          {
            id: "d1",
            notes: [
              {
                id: 1, resolvable: true, resolved: false, body: "x",
                web_url: "https://gitlab.com/g/p/-/merge_requests/9#note_1",
                created_at: "2026-06-01T01:00:00Z", updated_at: "2026-06-01T01:00:00Z",
                author: { username: "r" }, position,
              },
            ],
          },
        ],
      }),
    };
    return src.normalize(raw)!.reviewThreads![0]!;
  };

  // new_line is null on the deleted side; the real line is old_line. Number(null)
  // is 0, so the `??` chain used to stop at 0 and emit `file:0`.
  assert.equal(
    threadFor({ new_path: "a.ts", old_path: "a.ts", new_line: null, old_line: 7 }).line,
    7,
    "a null new_line must fall back to old_line, not coerce to 0",
  );
  // Both sides absent: the line is genuinely missing, never 0.
  assert.equal(
    threadFor({ new_path: "a.ts", new_line: null, old_line: null }).line,
    null,
    "missing line positions stay null",
  );
  // The start-of-range fields are guarded the same way.
  assert.equal(
    threadFor({ new_path: "a.ts", new_line: 5, line_range: { start: { new_line: null, old_line: 3 } } }).startLine,
    3,
    "a null start.new_line must fall back to start.old_line, not 0",
  );
});

test("source normalizer versions are bumped for canonical output changes", () => {
  // Changing canonical item/review-thread/activity output needs fresh
  // normalizerVersions so replay sweeps can target stale rows.
  assert.equal(new GitHubSource(DESC, gql, ["o/r"]).normalizerVersion, "github/13");
  assert.equal(new GitLabSource(GL_DESC, glGql, ["g/p"]).normalizerVersion, "gitlab/13");
});

test("GitLab: an events-feed approval is dropped to avoid double-counting approvedBy", () => {
  const src = new GitLabSource(GL_DESC, glGql, ["g/p"]);
  const raw: RawRecord = {
    entityKind: "activity", externalId: "event:appr", apiVersion: "gitlab.graphql.rest",
    fetchedAt: "2026-06-01T00:00:00Z", contentHash: "h",
    payload: {
      __activityKind: "gitlab_project_event",
      project: "g/p",
      event: { id: 7, action_name: "approved", target_type: "MergeRequest", target_iid: 9, created_at: "2026-06-05T00:00:00Z", author_username: "alice" },
    },
  };
  assert.equal(src.normalize(raw), null, "events-feed approval is skipped; approvedBy is the canonical source");
});
