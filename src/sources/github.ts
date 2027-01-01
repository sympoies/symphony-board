// GitHub source. Reads issues and pull requests from configured repos via the
// GraphQL v4 API and normalizes them into the canonical model. The issue<->PR
// `closes` edge is read from BOTH endpoints (issue.closedByPullRequestsReferences
// and pr.closingIssuesReferences) so reconcileEdges converges them. A program
// tracker issue additionally reports `parent` / `blocks` from its phase table.

import { createHash } from "node:crypto";
import type { Source, SourceDescriptor, SourceOptions, FetchOptions, FetchResult, RawRecord, RefreshCandidate, ResolveOutcome, CommitFilesCandidate, CommitFilesFetchResult } from "./types.ts";
import type {
  NormalizedBundle,
  CanonicalItem,
  CanonicalEdge,
  CanonicalActivity,
  CanonicalReviewThread,
  ItemState,
  ReviewState,
  CiState,
  MergeState,
} from "../model/types.ts";
import { toLabel } from "../model/labels.ts";
import { cleanProviderBody } from "../model/text.ts";
import { commitDetails, commitLineStats, itemActivities, stableActivityId, type CommitChangeRequest, type CommitLineStats } from "../model/activity.ts";
import { refOf } from "../model/ref.ts";
import { COMMIT_FILES_ENTITY, commitFilesBundle, fetchCommitFileRecords, githubCommitFiles } from "./commit-files.ts";
import { deriveActorKey } from "../model/actor.ts";
import { parseTrackerRows, trackerEdges, trackerRefKey } from "../model/tracker.ts";
import { providerObservedProfileUrl, providerPushUrl, type ProviderLinkSource } from "../provider-links.ts";
import { GqlResponseError, isGithubHeavyQueryFailure, type GqlClient } from "./graphql.ts";
import { SecondaryRateLimitWaits, isGithubSecondaryRateLimit } from "./http.ts";
import type { RestClient } from "./rest.ts";
import { mapWithConcurrency, resolveConcurrency } from "../lib/concurrency.ts";
import { log } from "../log.ts";

const API_VERSION = "github.graphql.v4";
const PAGE_SIZE = 50;
const MAX_PAGES = 40; // safety cap (~2000 items/connection)
// The full sweep bounds coverage by records, so a page-size drop keeps its reach.
// A sweep stopped here with pages left is partial, so keep it above the largest
// tracked repository (one is near 2000 pull requests).
const MAX_ITEMS = 4000;
const MAX_REVIEW_THREAD_PAGES = 40; // safety cap (~4000 threads/PR)
// Safety cap for paginated REST activity surfaces (per_page=100 -> 2000 records
// per surface per project). Sized so a fresh-DB full sweep can cover a year of
// an active repo: nils-cli runs ~1006 commits / ~1600 push events per 365d,
// which a 10-page (1000) cap truncated to ~7-8 months.
const MAX_REST_PAGES = 20;
// GitHub's compare API serves at most 250 commits for a base...head range, so
// three 100-commit pages always cover everything the provider will return.
const MAX_COMPARE_PAGES = 3;
// Commits per GraphQL round trip for the facts a commit feed does not carry:
// line counts and the pull request a commit belongs to. Neither REST feed has
// them (`stats` exists only on the single-commit response, and the association
// has its own endpoint), so a REST enrichment would be one or two extra calls
// per sha. Aliasing N `object(oid:)` lookups into one GraphQL document costs
// ONE rate-limit point instead — measured against the live API at this width,
// with and without the pull request selection — which is what makes a full
// sweep of every tracked repo affordable.
const COMMIT_FACTS_BATCH = 100;
// Pull requests read per commit in that batch. One is the usual answer; three
// leaves room to prefer the pull request a commit LANDED as over one it was
// merely cherry-picked into, without paging a connection per commit.
const COMMIT_PULLS_PER_COMMIT = 3;

function mapState(s: string | null | undefined): ItemState {
  if (s === "OPEN") return "open";
  if (s === "MERGED") return "merged";
  return "closed";
}

const REF_NODE = `id number url state repository { nameWithOwner }`;
// Submitted pull request reviews — the trustworthy review-event surface.
// `state` is PENDING|COMMENTED|APPROVED|CHANGES_REQUESTED|DISMISSED;
// PENDING reviews have a null `submittedAt` and are skipped in normalize.
const REVIEWS = `reviews(first:50){ nodes { id author { login url __typename } state submittedAt url } }`;
// Review threads with their resolution state — the "is this review resolved?"
// signal (a PR-level, point-in-time count, NOT per review event). GitHub has no
// unresolved-count aggregate, so `open` is counted from the nodes. The nested
// first page is completed through REVIEW_THREADS_PAGE_Q when needed.
const REVIEW_THREAD_FIELDS = `
  id isResolved isOutdated path line startLine resolvedBy { login }
  comments(first:10){ totalCount nodes { id author { login avatarUrl } body url createdAt updatedAt } }
  latestComment: comments(last:1){ nodes { createdAt updatedAt } }
`;
const REVIEW_THREADS = `reviewThreads(first:100){ totalCount pageInfo { hasNextPage endCursor } nodes { ${REVIEW_THREAD_FIELDS} } }`;
// Incoming cross-references — "X mentioned this item". `source` is always an
// Issue or PR (never a commit), and `willCloseTarget` flags the ones that are
// really a `closes` link, which we skip (closingIssuesReferences covers those).
const MENTIONS = `timelineItems(itemTypes:[CROSS_REFERENCED_EVENT], first:30){
    nodes { ... on CrossReferencedEvent {
      willCloseTarget
      source { __typename ... on Issue { id state } ... on PullRequest { id state } }
    } }
  }`;
const COMMON = `__typename id number title body url createdAt updatedAt closedAt state
  author { login } repository { nameWithOwner }
  labels(first:50){ nodes { name color } }
  comments { totalCount } reactions { totalCount }
  ${MENTIONS}`;

const ISSUE_Q = `query($owner:String!, $name:String!, $cursor:String, $first:Int!) {
  rateLimit { cost remaining used resetAt }
  repository(owner:$owner, name:$name) {
    issues(first:$first, after:$cursor, orderBy:{field:UPDATED_AT, direction:DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${COMMON} stateReason
        closedByPullRequestsReferences(first:20, includeClosedPrs:true){ nodes { ${REF_NODE} } }
      }
    }
  }
}`;

const PR_Q = `query($owner:String!, $name:String!, $cursor:String, $first:Int!) {
  rateLimit { cost remaining used resetAt }
  repository(owner:$owner, name:$name) {
    pullRequests(first:$first, after:$cursor, orderBy:{field:UPDATED_AT, direction:DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${COMMON} totalCommentsCount mergedAt isDraft reviewDecision mergeable
        commits(last:1){ nodes { commit { statusCheckRollup { state } } } }
        ${REVIEWS}
        ${REVIEW_THREADS}
        closingIssuesReferences(first:20){ nodes { ${REF_NODE} } }
      }
    }
  }
}`;

// Incremental discovery must stay cheap even when a repository has many PRs.
// Expanding the rich PR payload for the first 50 rows costs roughly 100 GitHub
// GraphQL points per configured repository, even when the first row is older
// than the watermark and no PR changed. Probe only immutable identity + update
// metadata here, then resolve the few fresh rows through PR_BY_NUMBER_Q below.
const PR_INCREMENTAL_Q = `query IncrementalPullRequests($owner:String!, $name:String!, $cursor:String) {
  rateLimit { cost remaining used resetAt }
  repository(owner:$owner, name:$name) {
    pullRequests(first:${PAGE_SIZE}, after:$cursor, orderBy:{field:UPDATED_AT, direction:DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { id number updatedAt }
    }
  }
}`;

const PR_BY_NUMBER_Q = `query($owner:String!, $name:String!, $number:Int!) {
  rateLimit { cost remaining used resetAt }
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) { ${COMMON} totalCommentsCount mergedAt isDraft reviewDecision mergeable
      commits(last:1){ nodes { commit { statusCheckRollup { state } } } }
      ${REVIEWS}
      ${REVIEW_THREADS}
      closingIssuesReferences(first:20){ nodes { ${REF_NODE} } }
    }
  }
}`;

const REVIEW_THREADS_PAGE_Q = `query ReviewThreadsPage($owner:String!, $name:String!, $number:Int!, $cursor:String!) {
  rateLimit { cost remaining used resetAt }
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      reviewThreads(first:100, after:$cursor) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { ${REVIEW_THREAD_FIELDS} }
      }
    }
  }
}`;

// One GraphQL document that reads the line counts and the pull requests of up
// to COMMIT_FACTS_BATCH commits. `object(oid:)` has no list form, so the shas
// are interpolated as field ALIASES (`c0`, `c1`, …) rather than passed as a
// variable — hence the shape guard below: only plain hex reaches the document,
// so nothing a provider response carries can alter the query. Every alias is
// optional on the response: an oid GitHub cannot resolve comes back null and
// yields no facts at all, which leaves that commit's row saying nothing.
const COMMIT_FACTS_OID = /^[0-9a-f]{4,64}$/;

// `totalCount` rides along so a commit with more pull requests than were read
// can be told from one whose list is complete.
const COMMIT_PULLS = `associatedPullRequests(first:${COMMIT_PULLS_PER_COMMIT}){ totalCount nodes { id number state mergeCommit { oid } repository { nameWithOwner } } }`;

// A merge commit is in the document for its pull request only. Its line counts
// are never selected: they are the diff against the first parent, which
// double-counts the branch being merged (see commitLineStats), so the reason
// travels with the field that is NOT asked for.
function commitFactsQuery(commits: readonly { sha: string; merge: boolean }[]): string {
  const lookups = commits
    .map(({ sha, merge }, i) => `    c${i}: object(oid:"${sha}") { ... on Commit { oid ${merge ? "" : "additions deletions "}${COMMIT_PULLS} } }`)
    .join("\n");
  return `query CommitFacts($owner:String!, $name:String!) {
  rateLimit { cost remaining used resetAt }
  repository(owner:$owner, name:$name) {
${lookups}
  }
}`;
}

// A program tracker names its rows' issues as text (`owner/repo#N`), so their
// node ids and states take one more lookup. Like the commit stats above, the
// targets are aliased into one document (`t0`, `t1`, …) and interpolated rather
// than passed as variables — hence the shape guard: it is the row grammar's own
// ref alphabet, so nothing an issue body carries can alter the query. The
// number is capped at GraphQL's 32-bit Int; a larger one names no issue and
// would fail the whole document's validation.
//
// A body is text any writer of a tracked repository controls, so what one issue
// can make the sync token do is bounded twice:
//   - only refs into THIS SOURCE'S CONFIGURED REPOSITORIES are looked up. The
//     token usually reads more than the board tracks; resolving whatever a row
//     names would let that writer probe other repositories through it (does #N
//     exist, is it open) and publish the answer as an edge.
//   - at most TRACKER_REF_MAX distinct refs per issue, the first in table order,
//     so one body cannot buy an unbounded number of round trips on every sweep.
// A ref outside either bound is simply unresolved: no lookup, no edge.
const TRACKER_REF_MAX = 200;
const TRACKER_REF_BATCH = 50;
const TRACKER_REF_KEY = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#([1-9][0-9]*)$/;
const GRAPHQL_INT_MAX = 2_147_483_647;

interface TrackerRefTarget {
  key: string; // canonical ref text, `owner/repo#N`
  owner: string;
  name: string;
  number: number;
}

// What `fetch` stores on a tracker issue's raw payload as `__trackerRefs`:
// canonical ref text -> the target's node id and provider state.
type TrackerRefs = Record<string, { id: string; state: string | null }>;

function trackerRefsQuery(targets: readonly TrackerRefTarget[]): string {
  const lookups = targets
    .map(
      (t, i) =>
        `  t${i}: repository(owner:"${t.owner}", name:"${t.name}") { issueOrPullRequest(number:${t.number}) { __typename ... on Issue { id state } ... on PullRequest { id state } } }`,
    )
    .join("\n");
  return `query TrackerRefs {
  rateLimit { cost remaining used resetAt }
${lookups}
}`;
}

// The distinct row refs of an issue body that may be looked up, in table order:
// those into a configured repository (`tracked` holds the lower-cased project
// paths; GitHub names are case-insensitive), up to TRACKER_REF_MAX. Empty for an
// issue that is not a tracker. `#N` resolves against the issue's own
// repository, which is tracked by definition — it is the one being swept — even
// when the provider reports it under another spelling than the config.
function trackerRefTargets(node: any, tracked: ReadonlySet<string>): TrackerRefTarget[] {
  const ownProject = cleanText(node?.repository?.nameWithOwner);
  const own = ownProject?.toLowerCase();
  const targets = new Map<string, TrackerRefTarget>();
  for (const row of parseTrackerRows(node?.body)) {
    if (targets.size >= TRACKER_REF_MAX) break;
    const key = row.ref ? trackerRefKey(row.ref, ownProject) : null;
    const m = key ? TRACKER_REF_KEY.exec(key) : null;
    if (!key || !m || Number(m[3]) > GRAPHQL_INT_MAX) continue;
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    if (repo !== own && !tracked.has(repo)) continue;
    targets.set(key, { key, owner: m[1]!, name: m[2]!, number: Number(m[3]) });
  }
  return [...targets.values()];
}

// GitHub answers a lookup of a target that does not exist (NOT_FOUND), or that
// the token may not read (FORBIDDEN), with a null field plus an error entry —
// and the client fails any response that carries error entries. When EVERY
// entry is one of those two, the partial data IS the answer: those targets are
// simply unresolved. Anything else (transport, rate limit, an error type we do
// not know) stays a failure.
const UNRESOLVABLE_TARGET = new Set(["NOT_FOUND", "FORBIDDEN"]);

async function gqlAllowingUnresolvable(gql: GqlClient, query: string): Promise<any> {
  try {
    return await gql(query);
  } catch (err) {
    if (err instanceof GqlResponseError && err.errors.length > 0 && err.errors.every((e) => UNRESOLVABLE_TARGET.has(String(e?.type)))) {
      return err.data;
    }
    throw err;
  }
}

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");

export class GitHubSource implements Source {
  readonly descriptor: SourceDescriptor;
  // github/4: review-thread comments now carry avatarUrl in the canonical output.
  // github/5: review/comment activity details carry provider actor profile URLs.
  // github/6: items carry provider body text for detail views.
  // github/7: items carry provider-native comment/conversation totals.
  // github/8: legacy PR raw without totalCommentsCount replays comment_total as unknown.
  // github/9: commit activity details carry additions/deletions (never for merges).
  // github/10: provider actor photos are retained in activity details.
  // github/11: tracker issues emit parent/blocks edges from their phase table.
  // github/12: commit activity details carry merge and default_branch.
  // github/13: commit activity details carry change_request.
  readonly normalizerVersion = "github/13";
  private gql: GqlClient;
  private projects: string[];
  // Lower-cased `projects`: the repositories a tracker row may be resolved into.
  private trackedProjects: ReadonlySet<string>;
  private rest: RestClient | null;
  private commitBranches: "all" | "default";
  private projectClients: ReadonlyMap<string, { gql: GqlClient; rest: RestClient | null }>;
  private partialReason: string | null;

  constructor(descriptor: SourceDescriptor, gql: GqlClient, projects: string[], rest: RestClient | null = null, opts: SourceOptions = {}) {
    this.descriptor = descriptor;
    this.gql = gql;
    this.projects = projects;
    this.trackedProjects = new Set(projects.map((project) => project.toLowerCase()));
    this.rest = rest;
    this.commitBranches = opts.commitBranches ?? "all";
    this.projectClients = opts.projectClients ?? new Map();
    this.partialReason = opts.partialReason ?? null;
  }

  private clientsFor(project: string): { gql: GqlClient; rest: RestClient | null } {
    return this.projectClients.get(project) ?? { gql: this.gql, rest: this.rest };
  }

  async fetch(opts: FetchOptions): Promise<FetchResult> {
    const since = opts.full ? null : opts.since;
    const records: RawRecord[] = [];
    const now = new Date().toISOString();
    let latest: string | null = null;
    const projects = opts.project ? [opts.project.path] : this.projects;
    if (opts.project && !this.projects.includes(opts.project.path)) throw Error(`missing token for project: ${opts.project.path}`);
    const partialReason = opts.project ? null : this.partialReason;
    let complete = partialReason === null;
    let firstError: string | null = partialReason;
    let holdWatermark = partialReason !== null;
    // Only a full sweep waits out a secondary rate limit. An incremental sync
    // ends partial instead, and the next one reads the same changes.
    const limitWaits = opts.full ? new SecondaryRateLimitWaits(opts.project?.retries) : null;
    if (partialReason) {
      log.warn(`[${this.descriptor.sourceId}] ${this.partialReason}; marking sweep partial so unseen projects are not tombstoned`);
    }

    for (const project of projects) {
      log.info(`[${this.descriptor.sourceId}] project ${project}: GraphQL fetch start`);
      const [owner, name] = project.split("/");
      const { gql } = this.clientsFor(project);
      const kinds: Array<"issue" | "change_request"> = ["issue", "change_request"];
      for (let kind = kinds.shift(); kind; kind = kinds.shift()) {
        const before = records.length;
        let failed = false;
        let refsError: string | null = null;
        let cappedWithoutSince = false;
        try {
          if (kind === "change_request" && since) {
            const incremental = await this.fetchIncrementalPullRequests(gql, owner, name, project, since, now);
            records.push(...incremental.records);
            if (incremental.watermark && (!latest || incremental.watermark > latest)) latest = incremental.watermark;
            if (!incremental.complete) {
              holdWatermark = true;
              complete = false;
              firstError ??= incremental.error;
            }
            continue;
          }
          let cursor: string | null = null;
          let pageSize = PAGE_SIZE;
          let fetched = 0;
          for (;;) {
            let data: any;
            try {
              data = await gql(kind === "issue" ? ISSUE_Q : PR_Q, { owner, name, cursor, first: pageSize });
            } catch (err) {
              // A page that keeps timing out server-side is retried once at half
              // size from the same cursor; the rest of this repo stays at that size.
              if (pageSize !== PAGE_SIZE || !isGithubHeavyQueryFailure(err)) throw err;
              pageSize = Math.floor(PAGE_SIZE / 2);
              log.warn(
                `[${this.descriptor.sourceId}] project ${project}: ${kind} page failed (${(err as Error).message}); ` +
                `retrying at page size ${pageSize}`,
              );
              data = await gql(kind === "issue" ? ISSUE_Q : PR_Q, { owner, name, cursor, first: pageSize });
            }
            const conn = data?.repository?.[kind === "issue" ? "issues" : "pullRequests"];
            if (!conn && opts.project) throw Error("missing project connection");
            if (!conn) break;
            let stop = false;
            for (const node of conn.nodes) {
              if (since && node.updatedAt < since) {
                stop = true;
                break;
              }
              if (!latest || node.updatedAt > latest) latest = node.updatedAt;
              if (kind === "change_request") await this.completeReviewThreads(gql, owner, name, node);
              // This loop is the only path that writes an issue's raw (full and
              // incremental alike; the by-number detail and CI refresh paths are
              // PR-only), so resolving here covers every tracker payload stored.
              if (kind === "issue") refsError = (await this.resolveTrackerRefs(gql, project, node, opts)) ?? refsError;
              const payload = JSON.stringify(node);
              records.push({
                entityKind: kind,
                externalId: node.id,
                apiVersion: API_VERSION,
                fetchedAt: now,
                payload: node,
                contentHash: hash(payload),
              });
            }
            fetched += conn.nodes.length;
            if (stop || !conn.pageInfo.hasNextPage) break;
            // Stopping at the cap with pages left must leave the sweep partial,
            // so the unseen older items are not tombstoned.
            if (fetched >= MAX_ITEMS || conn.nodes.length === 0) {
              cappedWithoutSince = fetched >= MAX_ITEMS && !since;
              throw new Error(`stopped after ${fetched} records with more pages left (cap ${MAX_ITEMS})`);
            }
            cursor = conn.pageInfo.endCursor;
          }
        } catch (err) {
          failed = true;
          // Read again from the first page, not from the cursor: pages are ordered
          // by update time, so an item updated during the wait would move ahead of
          // the cursor, stay unseen and be removed by the complete sweep.
          if (await limitWaits?.beforeRetry(err, this.descriptor.sourceId, `project ${project}: ${kind}`)) {
            records.length = before;
            refsError = null;
            kinds.unshift(kind);
            continue;
          }
          if (!cappedWithoutSince) holdWatermark = true;
          log.warn(`[${this.descriptor.sourceId}] project ${project}: ${kind} fetch failed: ${(err as Error).message}`);
          complete = false;
          firstError ??= refsError ?? `${project} ${kind}: ${(err as Error).message}`;
        } finally {
          const suffix = failed ? " before failure" : "";
          log.info(`[${this.descriptor.sourceId}] project ${project}: ${kind} fetched ${records.length - before} records${suffix}`);
        }
        if (refsError) {
          holdWatermark = true;
          complete = false;
          firstError ??= refsError;
        }
      }
    }
    const activityProjects = [...projects];
    for (let project = activityProjects.shift(); project; project = activityProjects.shift()) {
      const { gql, rest } = this.clientsFor(project);
      if (!rest) continue;
      log.info(`[${this.descriptor.sourceId}] project ${project}: activity fetch start`);
      try {
        const activity = await this.fetchRepoActivity(project, since, now, rest, gql, limitWaits);
        records.push(...activity.records);
        if (activity.latest && (!latest || activity.latest > latest)) latest = activity.latest;
        log.info(`[${this.descriptor.sourceId}] project ${project}: activity fetched ${activity.records.length} records`);
      } catch (err) {
        if (await limitWaits?.beforeRetry(err, this.descriptor.sourceId, `project ${project}: activity`)) {
          activityProjects.unshift(project);
          continue;
        }
        log.warn(`[${this.descriptor.sourceId}] project ${project}: activity fetch failed: ${(err as Error).message}`);
        holdWatermark = true;
        complete = false;
        firstError ??= `${project} activity: ${(err as Error).message}`;
      }
    }
    // The watermark is strictly per-source, so advancing it to the max updatedAt
    // of what was read would make the next incremental start past anything older
    // that was not: a project omitted for a missing token (partialReason), a
    // project whose issue, PR or activity fetch failed, or a tracker stored
    // without its refs. Return null so updateSyncState's COALESCE/GREATEST keeps
    // the prior watermark and the next incremental re-reads from where it was.
    // The one partial sweep that still advances stopped at the record cap with
    // no `since`: rows come newest first, so only older items are missing, and
    // holding would leave a fresh store with no watermark on every sweep.
    const watermark = holdWatermark ? null : latest;
    return { records, watermark, complete, error: firstError };
  }

  // Resolve a tracker issue's row refs to node ids + states and store them on
  // the raw payload as `__trackerRefs` — the only thing besides the body that
  // `normalize` reads for tracker edges, so it stays pure and replays from
  // stored raw. An issue without row refs into a configured repository is left
  // untouched. A target that does not exist or that this token cannot see, and a
  // ref beyond the per-issue bound, is absent from the map.
  //
  // Returns the error when the lookup itself failed (the payload then carries
  // no map). The caller must mark the sweep incomplete: such a tracker re-emits
  // none of its edges, and a full + complete sweep tombstones every intra-source
  // edge it did not see. In a full sweep a secondary rate limit is thrown, so
  // the project's issues are read again after the wait.
  private async resolveTrackerRefs(gql: GqlClient, project: string, node: any, opts: FetchOptions): Promise<string | null> {
    const targets = trackerRefTargets(node, opts.project?.trackerProjects ?? this.trackedProjects);
    if (targets.length === 0) return null;
    const resolved: TrackerRefs = {};
    try {
      for (let i = 0; i < targets.length; i += TRACKER_REF_BATCH) {
        const batch = targets.slice(i, i + TRACKER_REF_BATCH);
        const data = await gqlAllowingUnresolvable(gql, trackerRefsQuery(batch));
        for (let j = 0; j < batch.length; j++) {
          const hit = data?.[`t${j}`]?.issueOrPullRequest;
          if (typeof hit?.id !== "string" || !hit.id) continue;
          resolved[batch[j]!.key] = { id: hit.id, state: typeof hit.state === "string" ? hit.state : null };
        }
      }
    } catch (err) {
      if (opts.full && isGithubSecondaryRateLimit(err)) throw err;
      log.warn(`[${this.descriptor.sourceId}] project ${project}: issue #${node?.number} tracker refs failed: ${(err as Error).message}`);
      return `${project} #${node?.number} tracker refs: ${(err as Error).message}`;
    }
    node.__trackerRefs = resolved;
    return null;
  }

  private async fetchIncrementalPullRequests(
    gql: GqlClient,
    owner: string | undefined,
    name: string | undefined,
    project: string,
    since: string,
    now: string,
  ): Promise<FetchResult> {
    if (!owner || !name) return { records: [], watermark: null, complete: false, error: `${project}: invalid repository path` };

    const candidates: Array<{ number: number; updatedAt: string }> = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: any = await gql(PR_INCREMENTAL_Q, { owner, name, cursor });
      const conn = data?.repository?.pullRequests;
      if (!conn) break;
      let stop = false;
      for (const node of conn.nodes ?? []) {
        if (typeof node?.updatedAt !== "string") {
          throw new Error(`${project}: incremental PR probe returned a row without updatedAt`);
        }
        if (node.updatedAt < since) {
          stop = true;
          break;
        }
        if (typeof node?.number !== "number") {
          return {
            records: [],
            watermark: null,
            complete: false,
            error: `${project}: incremental PR probe returned a row without a number`,
          };
        }
        candidates.push({ number: node.number, updatedAt: node.updatedAt });
      }
      if (stop || !conn.pageInfo?.hasNextPage) break;
      cursor = conn.pageInfo.endCursor;
      if (!cursor) throw new Error(`${project}: incremental PR page is missing an end cursor`);
      // Fail before the detail lookups: the watermark is held, so every
      // incremental until the next full sweep stops here again and would repeat
      // one request per candidate.
      if (page === MAX_PAGES - 1) {
        throw new Error(`stopped after ${candidates.length} records with more pages left (cap ${MAX_PAGES * PAGE_SIZE})`);
      }
    }

    const results = await mapWithConcurrency(candidates, resolveConcurrency(), async (candidate): Promise<ResolveOutcome> => {
      try {
        const data: any = await gql(PR_BY_NUMBER_Q, { owner, name, number: candidate.number });
        const node = data?.repository?.pullRequest;
        if (!node) {
          return { record: null, error: `${project} #${candidate.number}: detail missing after incremental probe` };
        }
        await this.completeReviewThreads(gql, owner, name, node);
        const payload = JSON.stringify(node);
        return {
          record: {
            entityKind: "change_request",
            externalId: node.id,
            apiVersion: API_VERSION,
            fetchedAt: now,
            payload: node,
            contentHash: hash(payload),
          },
          error: null,
        };
      } catch (err) {
        return { record: null, error: `${project} #${candidate.number} incremental detail: ${(err as Error).message}` };
      }
    });

    const records: RawRecord[] = [];
    let complete = true;
    let firstError: string | null = null;
    let latest: string | null = null;
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.error) {
        complete = false;
        firstError ??= result.error;
      }
      if (!result.record) continue;
      records.push(result.record);
      const updatedAt = String((result.record.payload as any)?.updatedAt ?? candidates[i]?.updatedAt ?? "");
      if (updatedAt && (!latest || updatedAt > latest)) latest = updatedAt;
    }
    return { records, watermark: latest, complete, error: firstError };
  }

  async fetchRefresh(candidates: RefreshCandidate[], _opts: FetchOptions): Promise<FetchResult> {
    const now = new Date().toISOString();
    const configuredProjects = new Set(this.projects);
    // Filter + dedupe first (cheap, pure), then resolve the survivors at a
    // bounded concurrency — each is an independent per-PR round-trip.
    const seen = new Set<string>();
    const targets = candidates.filter((candidate) => {
      if (!configuredProjects.has(candidate.projectPath)) return false;
      const key = `${candidate.projectPath}#${candidate.iid}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const results = await mapWithConcurrency<RefreshCandidate, ResolveOutcome>(targets, resolveConcurrency(), async (candidate) => {
      // Parse the path once, here, so the validate-and-use pair can't drift; a
      // malformed path yields nothing rather than erroring the sweep.
      const [owner, name] = candidate.projectPath.split("/");
      if (!owner || !name) return { record: null, error: null };
      const { gql } = this.clientsFor(candidate.projectPath);
      try {
        const data: any = await gql(PR_BY_NUMBER_Q, { owner, name, number: candidate.iid });
        const node = data?.repository?.pullRequest;
        if (!node) return { record: null, error: null };
        await this.completeReviewThreads(gql, owner, name, node);
        const payload = JSON.stringify(node);
        const record: RawRecord = {
          entityKind: "change_request",
          externalId: node.id,
          apiVersion: API_VERSION,
          fetchedAt: now,
          payload: node,
          contentHash: hash(payload),
        };
        return { record, error: null };
      } catch (err) {
        return { record: null, error: `${candidate.projectPath} #${candidate.iid} ci refresh: ${(err as Error).message}` };
      }
    });

    const records: RawRecord[] = [];
    let complete = true;
    let firstError: string | null = null;
    for (const r of results) {
      if (r.error) {
        complete = false;
        firstError ??= r.error;
      }
      if (r.record) records.push(r.record);
    }
    return { records, watermark: null, complete, error: firstError };
  }

  private async completeReviewThreads(gql: GqlClient, owner: string | undefined, name: string | undefined, node: any): Promise<void> {
    const connection = node?.reviewThreads;
    if (!connection?.pageInfo?.hasNextPage) return;
    if (!owner || !name || typeof node?.number !== "number") {
      throw new Error("cannot paginate review threads without a repository and PR number");
    }

    const nodes = [...(connection.nodes ?? [])];
    let pageInfo = connection.pageInfo;
    for (let page = 1; page < MAX_REVIEW_THREAD_PAGES; page++) {
      const cursor = pageInfo?.endCursor;
      if (!cursor) throw new Error(`${owner}/${name} PR #${node.number}: review thread page is missing an end cursor`);
      const data: any = await gql(REVIEW_THREADS_PAGE_Q, { owner, name, number: node.number, cursor });
      const next = data?.repository?.pullRequest?.reviewThreads;
      if (!next?.pageInfo || !Array.isArray(next.nodes)) {
        throw new Error(`${owner}/${name} PR #${node.number}: review thread page is missing from the response`);
      }
      nodes.push(...next.nodes);
      pageInfo = next.pageInfo;
      if (!pageInfo.hasNextPage) {
        connection.nodes = nodes;
        connection.totalCount = next.totalCount ?? connection.totalCount;
        connection.pageInfo = pageInfo;
        log.info(`[${this.descriptor.sourceId}] ${owner}/${name} PR #${node.number}: review threads fetched ${nodes.length} across ${page + 1} pages`);
        return;
      }
    }
    throw new Error(`${owner}/${name} PR #${node.number}: review threads exceeded ${MAX_REVIEW_THREAD_PAGES} pages`);
  }

  // The changed files of commits the engine has no answer for. One REST call
  // per commit (the GraphQL commit has no file list), through the same
  // per-project client routing as the sweep.
  async fetchCommitFiles(candidates: CommitFilesCandidate[]): Promise<CommitFilesFetchResult> {
    return fetchCommitFileRecords({
      candidates,
      allowed: (projectPath) => this.trackedProjects.has(projectPath.toLowerCase()),
      read: (candidate) => {
        const { rest } = this.clientsFor(candidate.projectPath);
        if (!rest) throw new Error("commit files need a REST client");
        return githubCommitFiles(rest, candidate.projectPath, candidate.sha);
      },
      apiVersion: `${API_VERSION}.rest`,
      concurrency: resolveConcurrency(),
    });
  }

  normalize(raw: RawRecord): NormalizedBundle | null {
    if (raw.entityKind === "activity") return this.normalizeActivity(raw);
    if (raw.entityKind === COMMIT_FILES_ENTITY) return commitFilesBundle(this.descriptor.sourceId, raw);

    const p = raw.payload as any;
    const sourceId = this.descriptor.sourceId;
    const self = { sourceId, externalId: raw.externalId };
    const edges: CanonicalEdge[] = [];

    if (raw.entityKind === "issue") {
      const selfState = mapState(p.state);
      for (const pr of p.closedByPullRequestsReferences?.nodes ?? []) {
        edges.push({
          type: "closes",
          from: { sourceId, externalId: pr.id },
          to: self,
          fromState: mapState(pr.state),
          toState: selfState,
        });
      }
      edges.push(...this.mentionEdges(p, self, selfState));
      edges.push(...this.trackerEdges(p, self, selfState));
      const item: CanonicalItem = {
        ...this.commonItem(p, "issue"),
        stateReason: p.stateReason ? String(p.stateReason).toLowerCase() : null,
        isDraft: null,
        mergedAt: null,
        reviewState: null,
        ciState: null,
        mergeState: null,
        openReviewThreads: null,
        totalReviewThreads: null,
      };
      return { item, labels: this.labels(p), edges, activities: itemActivities(item) };
    }

    // change_request (pull request)
    const selfState = mapState(p.state);
    for (const iss of p.closingIssuesReferences?.nodes ?? []) {
      edges.push({
        type: "closes",
        from: self,
        to: { sourceId, externalId: iss.id },
        fromState: selfState,
        toState: mapState(iss.state),
      });
    }
    edges.push(...this.mentionEdges(p, self, selfState));
    const threads = reviewThreadCounts(p);
    const item: CanonicalItem = {
      ...this.commonItem(p, "change_request"),
      stateReason: null,
      isDraft: Boolean(p.isDraft),
      mergedAt: p.mergedAt ?? null,
      reviewState: mapReview(p.reviewDecision),
      ciState: mapCi(p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
      // Mergeability is only meaningful while the PR is open. GitHub stops
      // computing it after merge/close and returns `UNKNOWN`, which would
      // otherwise surface as a misleading `merge: unknown` badge next to the
      // `merged` lifecycle state. Drop it for non-open items.
      mergeState: selfState === "open" ? mapMerge(p.mergeable) : null,
      openReviewThreads: threads.open,
      totalReviewThreads: threads.total,
    };
    return {
      item,
      labels: this.labels(p),
      edges,
      activities: [...itemActivities(item), ...this.reviewActivities(p, item)],
      reviewThreads: this.reviewThreads(p, item),
    };
  }

  // Submitted PR reviews -> `review` activity rows. Each submission
  // is an event with a real `submittedAt`; PENDING (unsubmitted) reviews are
  // skipped. Pure: derived only from the PR payload, so it replays from raw.
  private reviewActivities(p: any, item: CanonicalItem): CanonicalActivity[] {
    const out: CanonicalActivity[] = [];
    const sourceId = this.descriptor.sourceId;
    for (const r of p.reviews?.nodes ?? []) {
      const occurredAt = r?.submittedAt;
      if (!occurredAt) continue; // PENDING / never submitted
      const action = mapReviewAction(String(r.state ?? ""));
      out.push({
        sourceId,
        externalId: stableActivityId(["review", p.id, r.id ?? occurredAt]),
        kind: "review",
        action,
        projectPath: item.projectPath,
        targetKind: "change_request",
        target: { sourceId, externalId: p.id },
        targetIid: item.iid,
        title: item.title,
        url: r.url ?? item.url ?? null,
        actor: r.author?.login ?? null,
        actorKey: deriveActorKey({ sourceId, username: r.author?.login ?? null }),
        occurredAt,
        summary: reviewSummary(action, item.iid),
        details: reviewDetails(this.descriptor, r),
      });
    }
    return out;
  }

  private reviewThreads(p: any, item: CanonicalItem): CanonicalReviewThread[] {
    const rt = p?.reviewThreads;
    if (!rt || rt.pageInfo?.hasNextPage) return [];
    const out: CanonicalReviewThread[] = [];
    for (const t of rt.nodes ?? []) {
      if (!t?.id) continue;
      const comments = (t.comments?.nodes ?? [])
        .filter((c: any) => c?.id)
        .map((c: any) => ({
          id: String(c.id),
          author: c.author?.login ?? null,
          avatarUrl: cleanText(c.author?.avatarUrl),
          body: cleanText(c.body),
          url: cleanText(c.url),
          createdAt: cleanText(c.createdAt),
          updatedAt: cleanText(c.updatedAt),
        }));
      // The preview is `comments(first:10)` (the OLDEST ten), so for a >10-comment
      // thread it omits the newest comment. `latestComment` is a `comments(last:1)`
      // alias on the same connection, fetched purely to recover the true newest
      // comment instant for recency sorting, independent of the preview size.
      const latestComment = (t.latestComment?.nodes ?? []).find((c: any) => c) ?? null;
      const lastCommentAt = latestComment
        ? (cleanText(latestComment.updatedAt) ?? cleanText(latestComment.createdAt))
        : null;
      out.push({
        sourceId: this.descriptor.sourceId,
        externalId: String(t.id),
        projectPath: item.projectPath,
        target: { sourceId: this.descriptor.sourceId, externalId: p.id },
        targetIid: item.iid,
        title: item.title,
        url: comments[0]?.url ?? item.url ?? null,
        isResolved: Boolean(t.isResolved),
        isOutdated: typeof t.isOutdated === "boolean" ? t.isOutdated : null,
        resolvedBy: t.resolvedBy?.login ?? null,
        path: cleanText(t.path),
        line: typeof t.line === "number" ? t.line : null,
        startLine: typeof t.startLine === "number" ? t.startLine : null,
        commentsTotal: typeof t.comments?.totalCount === "number" ? t.comments.totalCount : comments.length,
        comments,
        lastCommentAt,
      });
    }
    return out;
  }

  private async fetchRepoActivity(project: string, since: string | null, now: string, rest: RestClient, gql: GqlClient, limitWaits: SecondaryRateLimitWaits | null): Promise<{ records: RawRecord[]; latest: string | null }> {
    const [owner, name] = project.split("/");
    const defaultBranch = await this.fetchDefaultBranch(owner, name, rest);
    const records: RawRecord[] = [];
    let latest: string | null = null;

    // Push/branch events come first: besides being activity records themselves,
    // they are the discovery surface for the side-branch commit expansion below.
    //
    // The repository-activity endpoint is cursor-paginated through the Link
    // header and silently ignores `page` (and an id passed as `before`), so
    // without header access one sweep can only read the newest 100 events. The
    // incremental cadence keeps steady-state coverage complete; a fresh-DB full
    // sweep backfills at most this one page of push history. `year` is still
    // the widest window the API offers, so the full sweep asks for it.
    const pushEvents: any[] = [];
    const repoActivity = await rest<any[]>(`repos/${owner}/${name}/activity`, {
      per_page: 100,
      time_period: since ? "month" : "year",
    });
    for (const event of repoActivity ?? []) {
      // Real events carry `timestamp` / `activity_type` / `actor`; the
      // `pushed_at` / `push_type` fallbacks keep legacy fixtures replayable.
      const occurred = event?.timestamp ?? event?.pushed_at ?? null;
      if (!occurred) continue;
      pushEvents.push(event);
      if (!latest || occurred > latest) latest = occurred;
      const payload = { __activityKind: "github_repo_activity", project, event };
      const payloadJson = JSON.stringify(payload);
      records.push({
        entityKind: "activity",
        externalId: stableActivityId(["repo-activity", project, event.activity_type ?? event.push_type, event.ref, event.before, event.after, occurred]),
        apiVersion: `${API_VERSION}.rest`,
        fetchedAt: now,
        payload,
        contentHash: hash(payloadJson),
      });
    }

    const commentActivity = await this.fetchRepoCommentActivity(project, owner, name, since, now, rest);
    records.push(...commentActivity.records);
    if (commentActivity.latest && (!latest || commentActivity.latest > latest)) latest = commentActivity.latest;

    // One entry per sha; a commit seen on several branch feeds unions its
    // membership instead of emitting duplicate records.
    const bySha = new Map<string, { commit: any; branches: string[] }>();
    const addCommit = (commit: any, branch: string | null): void => {
      const sha = String(commit?.sha ?? "");
      const occurred = commit?.commit?.committer?.date ?? commit?.commit?.author?.date ?? null;
      if (!sha || !occurred) return;
      if (!latest || occurred > latest) latest = occurred;
      const entry = bySha.get(sha) ?? { commit, branches: [] };
      if (branch && !entry.branches.includes(branch)) entry.branches.push(branch);
      bySha.set(sha, entry);
    };

    for (let page = 1; page <= MAX_REST_PAGES; page++) {
      let commits: any[];
      try {
        commits = await rest<any[]>(`repos/${owner}/${name}/commits`, {
          per_page: 100,
          page,
          ...(since ? { since } : {}),
        });
      } catch (err) {
        // A repository created without an initial commit answers 409 until its
        // first push — it has no commits yet, not an incomplete sweep.
        if (!/^REST HTTP 409: Git Repository is empty\b/.test((err as Error).message)) throw err;
        log.info(`[${this.descriptor.sourceId}] project ${project}: repository is empty; no commits`);
        break;
      }
      for (const commit of commits ?? []) addCommit(commit, defaultBranch);
      if ((commits ?? []).length < 100) break;
    }

    // Side branches carry only their branch-unique commits (`base...head`),
    // never the shared default history a plain per-branch feed would re-serve —
    // that keeps both the labels meaningful and the cost at one or two calls
    // per live branch per sweep.
    for (const branch of this.sideBranches(pushEvents, defaultBranch, since)) {
      try {
        for (let page = 1; page <= MAX_COMPARE_PAGES; page++) {
          const cmp = await rest<any>(
            `repos/${owner}/${name}/compare/${encodeURIComponent(defaultBranch!)}...${encodeURIComponent(branch)}`,
            { per_page: 100, page },
          );
          const commits: any[] = cmp?.commits ?? [];
          for (const commit of commits) addCommit(commit, branch);
          if (commits.length < 100) break;
        }
      } catch (err) {
        // A 404 means the branch vanished between its push event and the
        // compare — branch lifecycle, not an incomplete sweep.
        if (!/^REST HTTP 404\b/.test((err as Error).message)) throw err;
        log.info(`[${this.descriptor.sourceId}] project ${project}: side branch ${branch} gone before compare; skipped`);
      }
    }

    const facts = await this.fetchCommitFacts(project, owner, name, [...bySha.values()].map((e) => e.commit), gql, limitWaits);

    for (const { commit, branches } of bySha.values()) {
      const fact = facts.get(String(commit.sha).toLowerCase());
      const payload = {
        __activityKind: "github_commit",
        project,
        defaultBranch,
        branches: orderedBranches(branches, defaultBranch),
        commit,
        // Absent (not null) when the lookup was skipped or failed, so a payload
        // written before this existed and one written by a sweep that could not
        // reach the batch hash identically. `pulls` may be an empty list: that
        // is an answer ("no pull request of this repository") unless
        // `pullsMore` says the list was not read to its end, where absent is
        // no answer at all.
        ...(fact?.stats ? { stats: fact.stats } : {}),
        ...(fact?.pulls ? { pulls: fact.pulls } : {}),
        ...(fact?.pullsMore ? { pullsMore: true } : {}),
      };
      const payloadJson = JSON.stringify(payload);
      records.push({
        entityKind: "activity",
        externalId: stableActivityId(["commit", project, commit.sha]),
        apiVersion: `${API_VERSION}.rest`,
        fetchedAt: now,
        payload,
        contentHash: hash(payloadJson),
      });
    }
    return { records, latest };
  }

  // What one GraphQL round trip per 100 commits can say about the commits of a
  // sweep, keyed by sha: their line counts and the pull requests they belong
  // to. Best effort by design: a commit whose facts could not be read is stored
  // without them and picked up by the next sweep that can, which is strictly
  // better than failing a sweep — and marking it incomplete over a decoration
  // would block the soft-delete pass that only a complete sweep may run.
  //
  // `stats` is absent for a merge (never asked for, see commitFactsQuery) and
  // for a commit whose counts were unusable. `pulls` is present whenever the
  // commit object resolved, and EMPTY when it belongs to no pull request of
  // this repository — which is the difference between "none" and "unknown" the
  // row reports. Pull requests of OTHER repositories are dropped here rather
  // than stored: GitHub resolves a commit across its fork network, and the
  // token may read repositories the board does not track.
  private async fetchCommitFacts(
    project: string,
    owner: string | undefined,
    name: string | undefined,
    commits: readonly any[],
    gql: GqlClient,
    limitWaits: SecondaryRateLimitWaits | null,
  ): Promise<Map<string, CommitFacts>> {
    const out = new Map<string, CommitFacts>();
    if (!owner || !name) return out;
    const lookups = commits
      .map((c) => ({ sha: String(c?.sha ?? "").toLowerCase(), merge: parentCount(c?.parents) > 1 }))
      .filter((c) => COMMIT_FACTS_OID.test(c.sha));
    for (let i = 0; i < lookups.length; i += COMMIT_FACTS_BATCH) {
      const batch = lookups.slice(i, i + COMMIT_FACTS_BATCH);
      try {
        const data: any = await gql(commitFactsQuery(batch), { owner, name });
        const repo = data?.repository ?? {};
        for (let j = 0; j < batch.length; j++) {
          const node = repo[`c${j}`];
          if (!node) continue;
          const facts: CommitFacts = {};
          // A merge's counts were never selected; for every other commit the
          // shared helper decides whether the pair is usable.
          const stats = batch[j]!.merge ? null : commitLineStats(node, 1);
          if (stats) facts.stats = stats;
          const pulls = node.associatedPullRequests?.nodes;
          if (Array.isArray(pulls)) {
            facts.pulls = pulls.map((pull) => storedPull(pull, project)).filter((pull): pull is StoredPull => pull !== null);
            // More were associated than were read, so an own-repository pull
            // request may be among the unread ones.
            if (isPositiveCount(node.associatedPullRequests?.totalCount) && node.associatedPullRequests.totalCount > pulls.length) facts.pullsMore = true;
          }
          out.set(batch[j]!.sha, facts);
        }
      } catch (err) {
        // A batch names its commits by sha, so it alone can be asked for again.
        if (await limitWaits?.beforeRetry(err, this.descriptor.sourceId, `project ${project}: commit facts`)) {
          i -= COMMIT_FACTS_BATCH;
          continue;
        }
        log.warn(`[${this.descriptor.sourceId}] project ${project}: commit facts batch failed: ${(err as Error).message}`);
        break;
      }
    }
    return out;
  }

  private async fetchRepoCommentActivity(project: string, owner: string | undefined, name: string | undefined, since: string | null, now: string, rest: RestClient): Promise<{ records: RawRecord[]; latest: string | null }> {
    if (!owner || !name) return { records: [], latest: null };
    const records: RawRecord[] = [];
    let latest: string | null = null;
    const surfaces = [
      { path: `repos/${owner}/${name}/issues/comments`, activityKind: "github_issue_comment", idPrefix: "issue-comment" },
      { path: `repos/${owner}/${name}/pulls/comments`, activityKind: "github_pr_review_comment", idPrefix: "pr-review-comment" },
    ];

    for (const surface of surfaces) {
      for (let page = 1; page <= MAX_REST_PAGES; page++) {
        const comments = await rest<any[]>(surface.path, {
          per_page: 100,
          page,
          sort: "updated",
          direction: "desc",
          ...(since ? { since } : {}),
        });
        for (const comment of comments ?? []) {
          const updated = cleanText(comment?.updated_at) ?? cleanText(comment?.created_at);
          if (!updated) continue;
          if (!latest || updated > latest) latest = updated;
          const payload = { __activityKind: surface.activityKind, project, comment };
          const payloadJson = JSON.stringify(payload);
          records.push({
            entityKind: "activity",
            externalId: stableActivityId([surface.idPrefix, project, comment?.node_id ?? comment?.id ?? comment?.html_url ?? updated]),
            apiVersion: `${API_VERSION}.rest`,
            fetchedAt: now,
            payload,
            contentHash: hash(payloadJson),
          });
        }
        if ((comments ?? []).length < 100) break;
      }
    }

    return { records, latest };
  }

  // Live side branches worth a compare. The latest push event per branch decides
  // liveness (a deletion wins), the default branch and tags never qualify, and an
  // incremental sweep only revisits branches pushed at/after the watermark —
  // older pushes were already expanded by the sweep that saw them.
  private sideBranches(pushEvents: any[], defaultBranch: string | null, since: string | null): string[] {
    if (this.commitBranches === "default" || !defaultBranch) return [];
    const latestPush = new Map<string, { at: string; deleted: boolean }>();
    for (const event of pushEvents) {
      const ref = String(event?.ref ?? "");
      if (!ref.startsWith("refs/heads/")) continue;
      const branch = ref.slice("refs/heads/".length);
      if (!branch || branch === defaultBranch) continue;
      const at = String(event?.timestamp ?? event?.pushed_at ?? "");
      const prev = latestPush.get(branch);
      if (!prev || at > prev.at) latestPush.set(branch, { at, deleted: String(event?.activity_type ?? event?.push_type ?? "") === "branch_deletion" });
    }
    return [...latestPush.entries()]
      .filter(([, v]) => !v.deleted && (!since || v.at >= since))
      .map(([branch]) => branch)
      .sort();
  }

  private async fetchDefaultBranch(owner: string | undefined, name: string | undefined, rest: RestClient): Promise<string | null> {
    if (!owner || !name) return null;
    // A failed lookup must fail the activity fetch: without the default branch
    // no side branch is compared, and a complete sweep would not retry them.
    const repo = await rest<any>(`repos/${owner}/${name}`);
    return cleanText(repo?.default_branch);
  }

  private normalizeActivity(raw: RawRecord): NormalizedBundle | null {
    const p = raw.payload as any;
    const kind = p?.__activityKind;
    if (kind === "github_commit") {
      const commit = p.commit ?? {};
      const sha = String(commit.sha ?? "");
      const occurredAt = commit.commit?.committer?.date ?? commit.commit?.author?.date;
      if (!sha || !occurredAt) return null;
      const title = firstLine(commit.commit?.message);
      const body = messageBody(commit.commit?.message);
      const actor = commit.author?.login ?? commit.commit?.author?.name ?? commit.commit?.committer?.name ?? null;
      const actorAvatarUrl = commit.author?.login ? cleanText(commit.author?.avatar_url) : null;
      // Prefer the linked account login (groups with this person's issues/PRs);
      // fall back to the commit email for account-less commits, then the name.
      const actorKey = deriveActorKey({
        sourceId: this.descriptor.sourceId,
        username: commit.author?.login ?? null,
        email: commit.commit?.author?.email ?? commit.commit?.committer?.email ?? null,
        name: commit.commit?.author?.name ?? commit.commit?.committer?.name ?? null,
      });
      const activity: CanonicalActivity = {
        sourceId: this.descriptor.sourceId,
        externalId: raw.externalId,
        kind: "commit",
        action: "committed",
        projectPath: p.project ?? commit.repository?.full_name ?? null,
        targetKind: "commit",
        target: null,
        targetIid: null,
        title,
        url: commit.html_url ?? null,
        actor,
        actorKey,
        occurredAt,
        summary: `Committed ${sha.slice(0, 7)}${p.project ? ` in ${p.project}` : ""}`,
        details: {
          ...commitDetails({
            sha,
            message: title,
            body,
            branches: payloadBranches(p),
            defaultBranch: cleanText(p.defaultBranch),
            parentCount: parentCount(commit.parents),
            stats: p.stats,
            changeRequest: pullChangeRequest(this.descriptor.sourceId, p.project, sha, p.pulls, p.pullsMore === true),
          }),
          ...(actorAvatarUrl ? { actor_avatar_url: actorAvatarUrl } : {}),
        },
      };
      return { item: null, labels: [], edges: [], activities: [activity] };
    }
    if (kind === "github_repo_activity") {
      const event = p.event ?? {};
      // Real repository-activity events carry `timestamp` / `activity_type` /
      // `actor`; the `pushed_at` / `push_type` / `pusher` fallbacks keep legacy
      // fixtures and any payload stored in that shape replayable.
      const occurredAt = event.timestamp ?? event.pushed_at;
      if (!occurredAt) return null;
      const ref = String(event.ref ?? "");
      const pushType = String(event.activity_type ?? event.push_type ?? "push");
      const actorInfo = event.actor?.login ? event.actor : event.pusher;
      const actorLogin = actorInfo?.login ?? null;
      const actorAvatarUrl = cleanText(actorInfo?.avatar_url);
      const targetKind = ref.startsWith("refs/tags/") ? "tag" : ref.startsWith("refs/heads/") ? "branch" : "ref";
      const action = mapRepoActivityAction(pushType);
      const projectPath = p.project ?? null;
      const activity: CanonicalActivity = {
        sourceId: this.descriptor.sourceId,
        externalId: raw.externalId,
        kind: targetKind === "ref" ? "repository" : targetKind,
        action,
        projectPath,
        targetKind,
        target: null,
        targetIid: null,
        title: shortRef(ref) ?? ref,
        url: providerPushUrl(this.descriptor, projectPath, action, ref, event.before, event.after),
        actor: actorLogin,
        actorKey: deriveActorKey({ sourceId: this.descriptor.sourceId, username: actorLogin }),
        occurredAt,
        summary: repoActivitySummary(action, ref, projectPath),
        details: {
          ref,
          before: event.before ?? null,
          after: event.after ?? null,
          push_type: pushType,
          ...(actorAvatarUrl ? { actor_avatar_url: actorAvatarUrl } : {}),
        },
      };
      return { item: null, labels: [], edges: [], activities: [activity] };
    }
    if (kind === "github_issue_comment" || kind === "github_pr_review_comment") {
      const comment = p.comment ?? {};
      const occurredAt = cleanText(comment.created_at) ?? cleanText(comment.updated_at);
      if (!occurredAt) return null;
      const projectPath = p.project ?? null;
      const isReviewComment = kind === "github_pr_review_comment";
      const target = gitHubCommentTarget(comment, isReviewComment);
      const actorLogin = comment.user?.login ?? null;
      const activity: CanonicalActivity = {
        sourceId: this.descriptor.sourceId,
        externalId: raw.externalId,
        kind: "comment",
        action: "commented",
        projectPath,
        targetKind: target.kind,
        target: null,
        targetIid: target.iid,
        title: null,
        url: cleanText(comment.html_url),
        actor: actorLogin,
        actorKey: deriveActorKey({ sourceId: this.descriptor.sourceId, username: actorLogin }),
        occurredAt,
        summary: commentSummary(target.kind, target.iid, projectPath),
        details: commentDetails(this.descriptor, comment, isReviewComment),
      };
      return { item: null, labels: [], edges: [], activities: [activity] };
    }
    return null;
  }

  // Incoming cross-references → `mentions` edges (source mentioned this item).
  // Skips closing references (the `closes` edge already covers those) and any
  // event without a resolvable source id.
  private mentionEdges(p: any, self: { sourceId: string; externalId: string }, selfState: ItemState): CanonicalEdge[] {
    const out: CanonicalEdge[] = [];
    for (const ev of p.timelineItems?.nodes ?? []) {
      const src = ev?.source;
      if (!src?.id || ev.willCloseTarget) continue;
      out.push({
        type: "mentions",
        from: { sourceId: self.sourceId, externalId: src.id },
        to: self,
        fromState: mapState(src.state),
        toState: selfState,
      });
    }
    return out;
  }

  // Program tracker phase table → `parent` (tracker -> row issue) and `blocks`
  // (prerequisite -> dependent) edges. Pure: the rows come from the body and
  // their targets from the `__trackerRefs` map `fetch` stored beside it; a
  // payload without the map (stored before the lookup existed, or whose lookup
  // failed) yields none.
  private trackerEdges(p: any, self: { sourceId: string; externalId: string }, selfState: ItemState): CanonicalEdge[] {
    const refs = p.__trackerRefs as TrackerRefs | undefined;
    if (!refs || typeof refs !== "object") return [];
    const ownProject = cleanText(p.repository?.nameWithOwner);
    return trackerEdges(parseTrackerRows(p.body), self, selfState, (ref) => {
      const key = trackerRefKey(ref, ownProject);
      const hit = key ? refs[key] : undefined;
      if (typeof hit?.id !== "string" || !hit.id) return null;
      return { externalId: hit.id, state: typeof hit.state === "string" ? mapState(hit.state) : null };
    });
  }

  private commonItem(p: any, kind: "issue" | "change_request"): Omit<CanonicalItem, "stateReason" | "isDraft" | "mergedAt" | "reviewState" | "ciState" | "mergeState" | "openReviewThreads" | "totalReviewThreads"> {
    const issueCommentTotal = typeof p.comments?.totalCount === "number" ? p.comments.totalCount : null;
    const commentTotal = kind === "change_request" ? (typeof p.totalCommentsCount === "number" ? p.totalCommentsCount : null) : issueCommentTotal;
    const demand = (p.comments?.totalCount ?? 0) + (p.reactions?.totalCount ?? 0);
    return {
      sourceId: this.descriptor.sourceId,
      externalId: p.id,
      kind,
      projectPath: p.repository?.nameWithOwner ?? null,
      iid: typeof p.number === "number" ? p.number : null,
      url: p.url ?? "",
      title: p.title ?? null,
      body: cleanProviderBody(p.body),
      state: mapState(p.state),
      stateRaw: p.state ?? null,
      author: p.author?.login ?? null,
      createdAt: p.createdAt ?? null,
      updatedAt: p.updatedAt ?? null,
      closedAt: p.closedAt ?? null,
      milestone: null,
      commentTotal,
      demand,
    };
  }

  private labels(p: any) {
    return (p.labels?.nodes ?? []).map((l: any) => toLabel(l.name, l.color ?? null));
  }
}

function firstLine(s: unknown): string | null {
  if (typeof s !== "string") return null;
  return s.split(/\r?\n/, 1)[0]?.trim() || null;
}

function cleanText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function messageBody(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return cleanText(value.split(/\r?\n/).slice(1).join("\n"));
}

function parentCount(parents: unknown): number {
  return Array.isArray(parents) ? parents.length : 0;
}

// A pull request as the commit payload stores it: just what choosing between
// several needs. Reduced at fetch time so the stored raw stays small, and
// chosen at normalize time so the rule can change without a re-fetch.
interface StoredPull {
  id: string;
  number: number;
  state: string | null;
  mergeCommitOid: string | null;
  repo: string | null;
}

interface CommitFacts {
  stats?: CommitLineStats;
  pulls?: StoredPull[];
  // The commit has more associated pull requests than `pulls` was read from.
  pullsMore?: true;
}

function isPositiveCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function sameRepo(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

// From a GraphQL `associatedPullRequests` node, for a commit of `project`. Null
// for a pull request of another repository, and for anything without a node id
// and a positive whole number: a link is an identity, and half of one is not
// worth storing.
function storedPull(node: any, project: string): StoredPull | null {
  const pull = readPull({
    id: node?.id,
    number: node?.number,
    state: node?.state,
    mergeCommitOid: node?.mergeCommit?.oid,
    repo: node?.repository?.nameWithOwner,
  });
  return pull && sameRepo(pull.repo, project) ? pull : null;
}

// The same validation for an entry read back out of a stored payload, which is
// untyped JSON by the time normalize sees it.
function readPull(entry: any): StoredPull | null {
  const id = cleanText(entry?.id);
  const number = entry?.number;
  if (!id || typeof number !== "number" || !Number.isInteger(number) || number <= 0) return null;
  return {
    id,
    number,
    state: cleanText(entry?.state),
    mergeCommitOid: cleanText(entry?.mergeCommitOid),
    repo: cleanText(entry?.repo),
  };
}

// The change request a commit row reports, from the pull requests its payload
// stored: undefined when there is no stored answer (unknown), null when the
// lookup found none, else the one the commit most plausibly LANDED as.
//
// Only a pull request of the commit's own repository counts; the fetch already
// drops the others, and this checks again because a stored payload is untyped
// JSON. Among the rest: the pull request whose merge commit this is, then a
// merged one, then the first — so a commit later cherry-picked into a second
// pull request still points at the one that brought it in.
//
// "None" is only claimed when the list was read to its end. With `more` set
// and no match among what was read, an own-repository pull request may be
// among the unread ones, so the answer is unknown.
function pullChangeRequest(sourceId: string, project: unknown, sha: string, pulls: unknown, more: boolean): CommitChangeRequest | null | undefined {
  if (!Array.isArray(pulls)) return undefined;
  const repo = cleanText(project);
  const own = pulls.map(readPull).filter((pull): pull is StoredPull => pull !== null && sameRepo(pull.repo, repo));
  const oid = sha.toLowerCase();
  const chosen =
    own.find((pull) => pull.mergeCommitOid?.toLowerCase() === oid) ?? own.find((pull) => pull.state === "MERGED") ?? own[0] ?? null;
  if (chosen) return { ref: refOf(sourceId, chosen.id), iid: chosen.number };
  return more ? undefined : null;
}

// Branch membership stored on a commit payload. Payloads written before the
// multi-branch expansion only carry `defaultBranch`; replay keeps honoring them.
function payloadBranches(p: any): string[] {
  const fromPayload = Array.isArray(p?.branches)
    ? (p.branches as unknown[]).map(cleanText).filter((b): b is string => b !== null)
    : [];
  if (fromPayload.length > 0) return fromPayload;
  const fallback = cleanText(p?.defaultBranch);
  return fallback ? [fallback] : [];
}

// Default branch first, side branches alphabetical — a stable order so a
// commit's payload content hash does not churn between sweeps.
function orderedBranches(branches: string[], defaultBranch: string | null): string[] {
  const sides = branches.filter((b) => b !== defaultBranch).sort();
  return defaultBranch && branches.includes(defaultBranch) ? [defaultBranch, ...sides] : sides;
}

function shortRef(ref: string): string | null {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "") || null;
}

function mapRepoActivityAction(pushType: string): string {
  if (pushType === "force_push") return "force_pushed";
  if (pushType === "branch_creation") return "created";
  if (pushType === "branch_deletion") return "deleted";
  if (pushType === "pr_merge") return "merged";
  if (pushType === "merge_queue_merge") return "merged";
  return "pushed";
}

function repoActivitySummary(action: string, ref: string, project: string | null): string {
  const target = shortRef(ref) ?? ref;
  const suffix = project ? ` in ${project}` : "";
  if (action === "created") return `Created ${target}${suffix}`;
  if (action === "deleted") return `Deleted ${target}${suffix}`;
  if (action === "force_pushed") return `Force-pushed ${target}${suffix}`;
  if (action === "merged") return `Merged into ${target}${suffix}`;
  return `Pushed ${target}${suffix}`;
}

function gitHubCommentTarget(comment: any, isReviewComment: boolean): { kind: "issue" | "change_request"; iid: number | null } {
  if (isReviewComment) {
    return { kind: "change_request", iid: numberFromPaths(comment?.html_url, comment?.pull_request_url) };
  }
  const htmlUrl = cleanText(comment?.html_url);
  if (htmlUrl?.includes("/pull/")) return { kind: "change_request", iid: numberFromPaths(htmlUrl, comment?.issue_url) };
  return { kind: "issue", iid: numberFromPaths(htmlUrl, comment?.issue_url) };
}

function numberFromPaths(...values: unknown[]): number | null {
  for (const value of values) {
    const text = cleanText(value);
    if (!text) continue;
    const m = text.match(/\/(?:issues|pull|pulls)\/(\d+)(?:[#/?]|$)/);
    if (!m) continue;
    const n = Number(m[1]);
    if (Number.isSafeInteger(n)) return n;
  }
  return null;
}

function reviewDetails(source: ProviderLinkSource, review: any): Record<string, unknown> {
  const details: Record<string, unknown> = { state: review.state ?? null };
  addDetail(details, "actor_profile_url", providerObservedProfileUrl(source, review.author?.url));
  addDetail(details, "actor_type", cleanText(review.author?.__typename));
  return details;
}

function commentDetails(source: ProviderLinkSource, comment: any, isReviewComment: boolean): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  addDetail(details, "comment_id", comment?.id);
  addDetail(details, "node_id", cleanText(comment?.node_id));
  addDetail(details, "updated_at", cleanText(comment?.updated_at));
  addDetail(details, "author_association", cleanText(comment?.author_association));
  addDetail(details, "actor_profile_url", providerObservedProfileUrl(source, comment?.user?.html_url));
  addDetail(details, "actor_type", cleanText(comment?.user?.type));
  if (isReviewComment) {
    addDetail(details, "path", cleanText(comment?.path));
    addDetail(details, "line", comment?.line);
    addDetail(details, "side", cleanText(comment?.side));
    addDetail(details, "commit_id", cleanText(comment?.commit_id));
    addDetail(details, "original_commit_id", cleanText(comment?.original_commit_id));
    addDetail(details, "in_reply_to_id", comment?.in_reply_to_id);
  }
  return details;
}

function addDetail(details: Record<string, unknown>, key: string, value: unknown): void {
  if (value === null || value === undefined || value === "") return;
  details[key] = value;
}

function commentSummary(kind: string | null, iid: number | null, project: string | null): string {
  const target =
    kind === "change_request"
      ? `change request${iid != null ? ` #${iid}` : ""}`
      : kind === "issue"
        ? `issue${iid != null ? ` #${iid}` : ""}`
        : "work item";
  return `Commented on ${target}${project ? ` in ${project}` : ""}`;
}

// PullRequestReviewState -> a review activity action. Everything submitted is a
// `review` activity; only APPROVED is also counted as an approval.
function mapReviewAction(state: string): string {
  if (state === "APPROVED") return "approved";
  if (state === "CHANGES_REQUESTED") return "changes_requested";
  if (state === "DISMISSED") return "dismissed";
  return "reviewed"; // COMMENTED and any future submitted state
}

function reviewSummary(action: string, iid: number | null): string {
  const ref = iid != null ? ` #${iid}` : "";
  if (action === "approved") return `Approved change request${ref}`;
  if (action === "changes_requested") return `Requested changes on change request${ref}`;
  if (action === "dismissed") return `Dismissed review on change request${ref}`;
  return `Reviewed change request${ref}`;
}

// Open/total review threads from a PR payload. `total` is the connection's
// totalCount; `open` counts unresolved nodes in the fetched page. If the PR has
// more threads than one page (`pageInfo.hasNextPage`), the node-derived `open`
// would only be a lower bound, so both are reported as unknown (null) rather
// than a misleading floor — the rare big-PR case the contract'd otherwise show
// as 0 open. Returns nulls when the PR carried no reviewThreads field, so an old
// replayed payload stays null rather than 0.
function reviewThreadCounts(p: any): { open: number | null; total: number | null } {
  const rt = p?.reviewThreads;
  if (!rt) return { open: null, total: null };
  if (rt.pageInfo?.hasNextPage) return { open: null, total: null };
  const nodes: any[] = Array.isArray(rt.nodes) ? rt.nodes : [];
  const open = nodes.reduce((n: number, t: any) => n + (t?.isResolved ? 0 : 1), 0);
  const total = typeof rt.totalCount === "number" ? rt.totalCount : nodes.length;
  return { open, total };
}

function mapReview(d: string | null | undefined): ReviewState | null {
  if (d === "APPROVED") return "approved";
  if (d === "CHANGES_REQUESTED") return "changes_requested";
  if (d === "REVIEW_REQUIRED") return "review_required";
  return null;
}

function mapCi(s: string | null | undefined): CiState {
  const c = (s ?? "").toUpperCase();
  if (c === "SUCCESS") return "passing";
  if (c === "FAILURE" || c === "ERROR") return "failing";
  if (c === "PENDING" || c === "EXPECTED") return "pending";
  return "none";
}

function mapMerge(m: string | null | undefined): MergeState {
  if (m === "MERGEABLE") return "mergeable";
  if (m === "CONFLICTING") return "conflicting";
  return "unknown";
}
