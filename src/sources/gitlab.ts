// GitLab source. Mirrors the GitHub source against GitLab's GraphQL API
// (<host>/api/graphql). The board sink stays on GitHub conceptually, but GitLab
// is just another record source here.
//
// Field names validated against gitlab.com GraphQL (2026-06-02 introspection):
//   * MergeRequest has NO closing-issues field — GitLab GraphQL exposes the link
//     only from the ISSUE side via `Issue.relatedMergeRequests`. So the `closes`
//     edge is discovered from the issue, not the MR (opposite of GitHub).
//     Caveat: relatedMergeRequests is "MRs related to the issue", a superset of
//     strict closing MRs; we model it as `closes` for the workflow lifecycle.
//   * detailedMergeStatus / PipelineStatusEnum mapped to their real enum values.
//
// Cross-reference edges, validated against gitlab.com (2026-06-07):
//   * There is NO `relatedIssues` field and no CrossReferencedEvent equivalent on
//     the GraphQL Issue/MergeRequest. The links live in human-readable SYSTEM
//     notes on the mentioned/linked item:
//       "mentioned in issue <ref>"         -> an issue references this item   (mentions)
//       "mentioned in merge request <ref>" -> an MR references this item       (mentions)
//       "mentioned in commit <sha>"     -> ignored (not an issue/MR)
//       "marked as related to <ref>"    -> linked-related to another issue    (relates)
//     So BOTH `mentions` and `relates` are parsed out of system notes. We fetch
//     notes per item (an N+1, like relatedMergeRequests — inlining notes in the
//     bulk page would exceed GitLab's GraphQL complexity limit), resolve the
//     referenced iid -> the item's global id via the items seen this sweep, and
//     attach the resolved endpoints to the raw payload so `normalize` stays pure.
//     Brittle by nature: note wording is locale/version dependent, and a ref to
//     an UNTRACKED project (not in the sweep) can't be resolved to a global id
//     and is dropped. A wrong field reports `complete:false` and never corrupts.
// A self-hosted GitLab may differ by version; a wrong field reports
// `complete:false` with the error and never corrupts/soft-deletes data.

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
import { commitDetails, commitLineStats, itemActivities, stableActivityId, type CommitChangeRequest } from "../model/activity.ts";
import { refOf } from "../model/ref.ts";
import { COMMIT_FILES_ENTITY, commitFilesBundle, fetchCommitFileRecords, gitlabCommitFiles } from "./commit-files.ts";
import { deriveActorKey } from "../model/actor.ts";
import { providerChangeRequestUrl, providerIssueUrl, providerPushUrl, providerRepoUrl } from "../provider-links.ts";
import { GqlResponseError, type GqlClient } from "./graphql.ts";
import { transientRetryDelaysMs } from "./http.ts";
import type { RestClient } from "./rest.ts";
import { mapWithConcurrency, resolveConcurrency } from "../lib/concurrency.ts";
import { log } from "../log.ts";

const API_VERSION = "gitlab.graphql";
const PAGE_SIZE = 50;
const MAX_PAGES = 40; // incremental safety cap (2000 items/connection)
// A sweep with no lower bound reaches further, so it can read what a capped
// incremental left unread.
const MAX_FULL_PAGES = 80;
const MAX_REST_PAGES = 10;
const NOTES_PAGE = 50; // system notes per item (fetched per-item to stay under the complexity limit)
// Per-sweep ceiling on the single-commit stats GETs a project may spend on its
// compare-derived commits. A branch-unique compare set is normally small, but
// one long-lived side branch could otherwise turn a sweep into hundreds of
// round trips. Past the cap those commits simply keep no line counts until a
// later sweep sees a shorter set.
const MAX_COMMIT_STATS_FETCHES = 200;
// How far before the oldest stored commit the merged merge-request listing
// reaches. A merge request's `updated_at` is never earlier than the commit it
// landed as, so any margin is slack for clock skew between the two timestamps;
// a day is generous and still keeps the listing to the sweep's own window.
const LANDED_MERGE_REQUEST_MARGIN_MS = 24 * 60 * 60 * 1000;

function mapState(s: string | null | undefined): ItemState {
  const v = (s ?? "").toLowerCase();
  if (v === "opened") return "open";
  if (v === "merged") return "merged";
  return "closed"; // closed | locked
}

const COMMON = `id iid title description webUrl createdAt updatedAt state
  author { username }
  labels(first:50){ nodes { title color } }
  userNotesCount upvotes`;

const ISSUE_Q = `query($path:ID!, $cursor:String) {
  project(fullPath:$path) {
    issues(first:${PAGE_SIZE}, after:$cursor, sort:UPDATED_DESC) {
      pageInfo { hasNextPage endCursor }
      nodes { ${COMMON} closedAt }
    }
  }
}`;

const MR_Q = `query($path:ID!, $cursor:String) {
  project(fullPath:$path) {
    mergeRequests(first:${PAGE_SIZE}, after:$cursor, sort:UPDATED_DESC) {
      pageInfo { hasNextPage endCursor }
      nodes { ${COMMON} closedAt mergedAt draft
        approved approvalsRequired
        resolvableDiscussionsCount resolvedDiscussionsCount
        headPipeline { status }
        detailedMergeStatus
      }
    }
  }
}`;

const MR_BY_IID_Q = `query($path:ID!, $iid:String!) {
  project(fullPath:$path) {
    mergeRequest(iid:$iid) { ${COMMON} closedAt mergedAt draft
      approved approvalsRequired
      approvedBy { nodes { username } }
      resolvableDiscussionsCount resolvedDiscussionsCount
      headPipeline { status }
      detailedMergeStatus
    }
  }
}`;

// Per-issue resolve (one item at a time — relatedMergeRequests is rejected on a
// list, and notes(first:N) inlined in the bulk page would exceed the complexity
// limit). One round-trip per issue fetches BOTH the closing MRs and the system
// notes (mentions + relates). Bounded by issue count; cheap under incremental.
const ISSUE_RESOLVE_Q = `query($path:ID!, $iid:String!) {
  project(fullPath:$path) {
    issue(iid:$iid) {
      relatedMergeRequests(first:20){ nodes { id iid state } }
      notes(first:${NOTES_PAGE}){ nodes { system body } }
    }
  }
}`;

// Per-MR resolve: the current approvers for review metrics plus the
// system notes (an MR has no issue-link / closing field on its own side).
const MR_RESOLVE_Q = `query($path:ID!, $iid:String!) {
  project(fullPath:$path) {
    mergeRequest(iid:$iid) {
      approvedBy { nodes { username } }
      notes(first:${NOTES_PAGE}){ nodes { system body } }
    }
  }
}`;

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");

// GitLab answers "Timeout on validation of query" when validating even a small
// query runs out of time under load. The same query usually passes on a later
// attempt, so it gets the shared transient backoff before the item fails.
function isGitlabValidationTimeout(err: unknown): boolean {
  return err instanceof GqlResponseError && err.errors.some((e) => e.message?.includes("Timeout on validation of query"));
}

async function gqlRetryingValidationTimeout(gql: GqlClient, query: string, variables: Record<string, unknown>, label: string): Promise<any> {
  const delays = transientRetryDelaysMs();
  for (let retry = 0; ; retry++) {
    try {
      return await gql(query, variables);
    } catch (err) {
      const delayMs = delays[retry];
      if (delayMs === undefined || !isGitlabValidationTimeout(err)) throw err;
      log.warn(`${label}: query validation timed out; retrying in ${delayMs}ms (${retry + 2}/${delays.length + 1})`);
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// --- system-note cross-reference parsing -------------------------------------

interface NoteRef {
  projectPath: string | null; // null = same project as the item carrying the note
  kind: "issue" | "change_request";
  iid: string;
}
interface ResolvedRef {
  externalId: string;
  state: string | null;
}

// Parse a trailing "<path>#N" / "<path>!N" reference token. '#' = issue, '!' = MR.
function parseRefToken(token: string): NoteRef | null {
  const m = /^(.*?)([#!])(\d+)$/.exec(token.trim());
  if (!m) return null;
  return { projectPath: m[1] ? m[1] : null, kind: m[2] === "!" ? "change_request" : "issue", iid: m[3]! };
}

// "mentioned in issue <ref>" / "mentioned in merge request <ref>" — but NOT
// "mentioned in commit <sha>" (no #/! ref, so parseRefToken returns null).
function parseMention(body: string): NoteRef | null {
  const m = /^mentioned in (?:issue|merge request) (.+)$/.exec(body.trim());
  return m ? parseRefToken(m[1]!) : null;
}

// "marked as related to <ref>" (GitLab issue links are issue<->issue).
function parseRelate(body: string): NoteRef | null {
  const m = /^marked as related to (.+)$/.exec(body.trim());
  return m ? parseRefToken(m[1]!) : null;
}

// Collision-proof composite key as a JSON tuple (matching the UI model's repoKey)
// — plain ASCII, no separator byte (the earlier `\0`-separator form was prone to
// being saved as a raw NUL).
const indexKey = (project: string | null, kind: string, iid: string): string =>
  JSON.stringify([project ?? "", kind, iid]);

export class GitLabSource implements Source {
  readonly descriptor: SourceDescriptor;
  // gitlab/6: review-thread comment URLs now deep-link to REST note permalinks
  // when GitLab omits web_url; gitlab/5 added review-thread comment avatarUrl.
  // gitlab/7: items carry provider description text as body for detail views.
  // gitlab/8: items carry provider-native note/comment totals.
  // gitlab/9: commit activity details carry additions/deletions (never for merges).
  // gitlab/10: project-event author photos are retained in activity details.
  // gitlab/11: commit activity details carry merge and default_branch.
  // gitlab/12: commit activity details carry change_request for landing commits.
  // gitlab/13: project events and notes name their issue / merge request.
  readonly normalizerVersion = "gitlab/13";
  private gql: GqlClient;
  private projects: string[];
  private rest: RestClient | null;
  private commitBranches: "all" | "default";

  constructor(descriptor: SourceDescriptor, gql: GqlClient, projects: string[], rest: RestClient | null = null, opts: SourceOptions = {}) {
    this.descriptor = descriptor;
    this.gql = gql;
    this.projects = projects;
    this.rest = rest;
    this.commitBranches = opts.commitBranches ?? "all";
  }

  async fetch(opts: FetchOptions): Promise<FetchResult> {
    const since = opts.full ? null : opts.since;
    const maxPages = since ? MAX_PAGES : MAX_FULL_PAGES;
    const now = new Date().toISOString();
    let latest: string | null = null;
    let complete = true;
    let firstError: string | null = null;
    let holdWatermark = false;

    const track = (node: any): void => {
      if (!latest || node.updatedAt > latest) latest = node.updatedAt;
    };
    // All items seen this sweep, kept until the map is built (cross-reference
    // resolution needs every item's iid -> global id, possibly cross-project).
    const collected: Array<{ kind: "issue" | "change_request"; node: any; project: string }> = [];

    // --- pass 1: bulk-fetch every project's MRs and issues ---
    // Stopping at the page cap with pages left makes the sweep partial, so the
    // unread items are not tombstoned. An incremental drops what it read of that
    // list: it holds the watermark, so every incremental until the next full
    // sweep stops here again and would repeat one resolve per item.
    for (const path of this.projects) {
      log.info(`[${this.descriptor.sourceId}] project ${path}: bulk fetch start`);
      let cappedWithoutSince = false;
      try {
        const before = collected.length;
        let cursor: string | null = null;
        mrPages: for (let page = 1; ; page++) {
          const data: any = await this.gql(MR_Q, { path, cursor });
          const conn = data?.project?.mergeRequests;
          if (!conn) break;
          for (const node of conn.nodes) {
            if (since && node.updatedAt < since) break mrPages;
            track(node);
            node.__projectPath = path; // inject the queried path (robust vs schema variance)
            collected.push({ kind: "change_request", node, project: path });
          }
          if (!conn.pageInfo.hasNextPage) break;
          if (page === maxPages) {
            const read = collected.length - before;
            if (since) collected.length = before;
            else cappedWithoutSince = true;
            throw new Error(`stopped after ${read} records with more pages left`);
          }
          cursor = conn.pageInfo.endCursor;
        }
        log.info(`[${this.descriptor.sourceId}] project ${path}: change_request fetched ${collected.length - before} records`);
      } catch (err) {
        log.warn(`[${this.descriptor.sourceId}] project ${path}: change_request fetch failed: ${(err as Error).message}`);
        if (!cappedWithoutSince) holdWatermark = true;
        complete = false;
        firstError ??= `${path} change_request: ${(err as Error).message}`;
      }

      cappedWithoutSince = false;
      try {
        const before = collected.length;
        let cursor: string | null = null;
        issuePages: for (let page = 1; ; page++) {
          const data: any = await this.gql(ISSUE_Q, { path, cursor });
          const conn = data?.project?.issues;
          if (!conn) break;
          for (const node of conn.nodes) {
            if (since && node.updatedAt < since) break issuePages;
            track(node);
            node.__projectPath = path;
            collected.push({ kind: "issue", node, project: path });
          }
          if (!conn.pageInfo.hasNextPage) break;
          if (page === maxPages) {
            const read = collected.length - before;
            if (since) collected.length = before;
            else cappedWithoutSince = true;
            throw new Error(`stopped after ${read} records with more pages left`);
          }
          cursor = conn.pageInfo.endCursor;
        }
        log.info(`[${this.descriptor.sourceId}] project ${path}: issue fetched ${collected.length - before} records`);
      } catch (err) {
        log.warn(`[${this.descriptor.sourceId}] project ${path}: issue fetch failed: ${(err as Error).message}`);
        if (!cappedWithoutSince) holdWatermark = true;
        complete = false;
        firstError ??= `${path} issue: ${(err as Error).message}`;
      }
    }

    // iid -> { global id, state } for every item seen, keyed by (project, kind, iid).
    const index = new Map<string, ResolvedRef>();
    for (const { kind, node, project } of collected) {
      index.set(indexKey(project, kind, String(node.iid)), { externalId: node.id, state: node.state });
    }

    // --- pass 2: per-item resolve (closing MRs for issues; system notes for all),
    // then turn the notes into resolved mention/relate endpoints on the payload ---
    const records: RawRecord[] = [];
    log.info(`[${this.descriptor.sourceId}] resolve start (${collected.length} items)`);
    // Each item's resolve is an independent round-trip (an N+1); overlap them at
    // a bounded concurrency rather than one-at-a-time. `index` is read-only from
    // here on, so the parallel tasks share it safely; per-item errors are folded
    // back into `complete`/`firstError` (in input order) after the map so a
    // single bad item still degrades to complete:false instead of aborting.
    // `processed` is a completion-order tally (each task bumps it exactly once;
    // single-threaded, so no lost increments) used only for progress logging — it
    // is NOT an input-order index, since tasks can finish out of order.
    let processed = 0;
    const resolvedRecords = await mapWithConcurrency<typeof collected[number], ResolveOutcome>(collected, resolveConcurrency(), async ({ kind, node, project }) => {
      let error: string | null = null;
      try {
        if (kind === "issue") {
          const d: any = await gqlRetryingValidationTimeout(this.gql, ISSUE_RESOLVE_Q, { path: project, iid: String(node.iid) }, `[${this.descriptor.sourceId}] project ${project}: ${kind}#${node.iid} resolve`);
          const issue = d?.project?.issue;
          node.relatedMergeRequests = issue?.relatedMergeRequests ?? { nodes: [] };
          node.notes = issue?.notes ?? { nodes: [] };
        } else {
          const d: any = await gqlRetryingValidationTimeout(this.gql, MR_RESOLVE_Q, { path: project, iid: String(node.iid) }, `[${this.descriptor.sourceId}] project ${project}: ${kind}#${node.iid} resolve`);
          node.approvedBy = d?.project?.mergeRequest?.approvedBy ?? { nodes: [] };
          node.notes = d?.project?.mergeRequest?.notes ?? { nodes: [] };
          node.discussions = shouldFetchReviewDiscussions(node) ? await this.fetchMergeRequestDiscussions(project, String(node.iid)) : [];
        }
      } catch (err) {
        log.warn(`[${this.descriptor.sourceId}] project ${project}: ${kind}#${node.iid} resolve failed: ${(err as Error).message}`);
        error = `${project} ${kind}#${node.iid} resolve: ${(err as Error).message}`;
        node.relatedMergeRequests ??= { nodes: [] };
        node.approvedBy ??= { nodes: [] };
        node.notes ??= { nodes: [] };
        node.discussions ??= [];
      }
      const { mentions, relates } = this.resolveNoteRefs(node, project, index);
      node.__mentions = mentions;
      node.__relates = relates;
      const payload = JSON.stringify(node);
      const record: RawRecord = { entityKind: kind, externalId: node.id, apiVersion: API_VERSION, fetchedAt: now, payload: node, contentHash: hash(payload) };
      processed++;
      if (processed === collected.length || processed % 25 === 0) {
        log.info(`[${this.descriptor.sourceId}] resolve progress ${processed}/${collected.length} items`);
      }
      return { record, error };
    });
    for (const r of resolvedRecords) {
      if (r.record) records.push(r.record);
      if (r.error) {
        complete = false;
        firstError ??= r.error;
      }
    }
    if (this.rest) {
      for (const project of this.projects) {
        log.info(`[${this.descriptor.sourceId}] project ${project}: activity fetch start`);
        try {
          const activity = await this.fetchProjectActivity(project, since, now);
          records.push(...activity.records);
          if (activity.latest && (!latest || activity.latest > latest)) latest = activity.latest;
          log.info(`[${this.descriptor.sourceId}] project ${project}: activity fetched ${activity.records.length} records`);
        } catch (err) {
          log.warn(`[${this.descriptor.sourceId}] project ${project}: activity fetch failed: ${(err as Error).message}`);
          holdWatermark = true;
          complete = false;
          firstError ??= `${project} activity: ${(err as Error).message}`;
        }
      }
    }
    // The watermark is per source, so advancing it past a project whose fetch
    // failed would make the next incremental skip that project's older changes.
    // Null keeps the stored one. Stopping at the page cap with no `since` still
    // advances it: rows come newest first, so only older items are missing.
    return { records, watermark: holdWatermark ? null : latest, complete, error: firstError };
  }

  async fetchRefresh(candidates: RefreshCandidate[], _opts: FetchOptions): Promise<FetchResult> {
    const now = new Date().toISOString();
    const configuredProjects = new Set(this.projects);
    // Filter + dedupe first (cheap, pure), then resolve the survivors at a
    // bounded concurrency — each is an independent per-MR round-trip.
    const seen = new Set<string>();
    const targets = candidates.filter((candidate) => {
      if (!configuredProjects.has(candidate.projectPath)) return false;
      const key = `${candidate.projectPath}#${candidate.iid}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const results = await mapWithConcurrency<RefreshCandidate, ResolveOutcome>(targets, resolveConcurrency(), async (candidate) => {
      try {
        const data: any = await this.gql(MR_BY_IID_Q, { path: candidate.projectPath, iid: String(candidate.iid) });
        const node = data?.project?.mergeRequest;
        if (!node) return { record: null, error: null };
        node.__projectPath = candidate.projectPath;
        node.__mentions = [];
        node.__relates = [];
        node.discussions = shouldFetchReviewDiscussions(node) ? await this.fetchMergeRequestDiscussions(candidate.projectPath, String(candidate.iid)) : [];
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
        return { record: null, error: `${candidate.projectPath} !${candidate.iid} ci refresh: ${(err as Error).message}` };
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

  // Parse this item's system notes into resolved mention/relate endpoints. The
  // referenced iid is looked up in the sweep's index (same project by default,
  // or the explicit cross-project path); unresolvable refs (untracked project)
  // are dropped. Pure-string work; uses only data already fetched.
  private resolveNoteRefs(node: any, selfProject: string, index: Map<string, ResolvedRef>): { mentions: ResolvedRef[]; relates: ResolvedRef[] } {
    const mentions: ResolvedRef[] = [];
    const relates: ResolvedRef[] = [];
    const lookup = (ref: NoteRef): ResolvedRef | null => index.get(indexKey(ref.projectPath ?? selfProject, ref.kind, ref.iid)) ?? null;
    for (const n of node.notes?.nodes ?? []) {
      if (!n?.system) continue;
      const body = String(n.body ?? "");
      const mref = parseMention(body);
      if (mref) {
        const hit = lookup(mref);
        if (hit) mentions.push(hit);
        continue;
      }
      const rref = parseRelate(body);
      if (rref) {
        const hit = lookup(rref);
        if (hit) relates.push(hit);
      }
    }
    return { mentions, relates };
  }

  // The changed files of commits the engine has no answer for: one diff
  // request per commit.
  async fetchCommitFiles(candidates: CommitFilesCandidate[]): Promise<CommitFilesFetchResult> {
    const tracked = new Set(this.projects);
    return fetchCommitFileRecords({
      candidates,
      allowed: (projectPath) => tracked.has(projectPath),
      read: (candidate) => {
        if (!this.rest) throw new Error("commit files need a REST client");
        return gitlabCommitFiles(this.rest, candidate.projectPath, candidate.sha);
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
    const selfState = mapState(p.state);

    if (raw.entityKind === "change_request") {
      // No issue-link / closing field on the MR side; mentions come from notes.
      edges.push(...this.mentionEdges(p, self, selfState, new Set()));
      const threads = reviewThreadCounts(p);
      const item: CanonicalItem = {
        ...this.commonItem(p, "change_request"),
        stateReason: null,
        isDraft: Boolean(p.draft),
        mergedAt: p.mergedAt ?? null,
        reviewState: mapReview(p),
        ciState: mapCi(p.headPipeline?.status),
        // Mergeability is only meaningful while the MR is open. A merged MR
        // reports `detailedMergeStatus: NOT_OPEN` (-> "mergeable") and a missing
        // status falls through to "unknown"; both are noise beside the `merged`
        // lifecycle state. Drop it for non-open items, matching GitHub.
        mergeState: selfState === "open" ? mapMerge(p.detailedMergeStatus) : null,
        openReviewThreads: threads.open,
        totalReviewThreads: threads.total,
      };
      return {
        item,
        labels: this.labels(p),
        edges,
        activities: [...itemActivities(item), ...this.approvalActivities(p, item)],
        reviewThreads: this.reviewThreads(p, item),
      };
    }

    // issue: discover the `closes` edge from the issue's related MRs (GitLab
    // exposes the link only from this side). from = MR, to = this issue.
    const closesFrom = new Set<string>();
    for (const mr of p.relatedMergeRequests?.nodes ?? []) {
      edges.push({
        type: "closes",
        from: { sourceId, externalId: mr.id },
        to: self,
        fromState: mapState(mr.state),
        toState: selfState,
      });
      closesFrom.add(mr.id);
    }
    edges.push(...this.relateEdges(p, self, selfState));
    // Skip mentions that duplicate a closes edge (the closing MR is "mentioned in"
    // the issue too), mirroring the GitHub source's willCloseTarget skip.
    edges.push(...this.mentionEdges(p, self, selfState, closesFrom));
    const item: CanonicalItem = {
      ...this.commonItem(p, "issue"),
      stateReason: null,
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

  // Current MR approvers -> `review` / `approved` activity rows.
  // GitLab exposes no per-approval timestamp on the GraphQL surface, so each
  // approver is dated by the MR's merge (if merged) or last-update instant — a
  // documented approximation. This mirrors itemActivities' state-derived rows:
  // pure, replayable, and idempotent by (mr id, approver). GitLab carries no
  // "changes requested" / "commented" review enum, so reviews == approvals here.
  private approvalActivities(p: any, item: CanonicalItem): CanonicalActivity[] {
    const out: CanonicalActivity[] = [];
    const sourceId = this.descriptor.sourceId;
    const occurredAt = p.mergedAt ?? p.updatedAt ?? p.createdAt;
    if (!occurredAt) return out;
    for (const u of p.approvedBy?.nodes ?? []) {
      const username = u?.username;
      if (!username) continue;
      out.push({
        sourceId,
        externalId: stableActivityId(["review", p.id, "approved", username]),
        kind: "review",
        action: "approved",
        projectPath: item.projectPath,
        targetKind: "change_request",
        target: { sourceId, externalId: p.id },
        targetIid: item.iid,
        title: item.title,
        url: item.url ?? null,
        actor: username,
        actorKey: deriveActorKey({ sourceId, username }),
        occurredAt,
        summary: `Approved change request${item.iid != null ? ` !${item.iid}` : ""}`,
        details: { source: "approved_by" },
      });
    }
    return out;
  }

  private reviewThreads(p: any, item: CanonicalItem): CanonicalReviewThread[] {
    const out: CanonicalReviewThread[] = [];
    for (const discussion of p.discussions ?? []) {
      if (!discussion?.id) continue;
      const notes = Array.isArray(discussion.notes) ? discussion.notes : [];
      const resolvableNotes = notes.filter((n: any) => n?.resolvable === true);
      if (resolvableNotes.length === 0) continue;
      const position = resolvableNotes.find((n: any) => n?.position)?.position ?? notes.find((n: any) => n?.position)?.position ?? null;
      const comments = notes
        .filter((n: any) => n?.id != null)
        .map((n: any) => ({
          id: String(n.id),
          author: n.author?.username ?? null,
          avatarUrl: resolveAvatarUrl(n.author?.avatar_url, this.descriptor.host),
          body: cleanText(n.body),
          url: gitLabNoteUrl(cleanText(n.web_url), item.url, n.id),
          createdAt: cleanText(n.created_at),
          updatedAt: cleanText(n.updated_at),
        }));
      // The discussions endpoint returns every note, so `comments` already holds
      // the whole thread (the preview is complete). The true latest-comment
      // instant is the newest note activity across them — compared by parsed time
      // because GitLab note timestamps can carry a non-UTC offset.
      let lastCommentAt: string | null = null;
      let lastCommentMs = -Infinity;
      for (const c of comments) {
        const instant = c.updatedAt ?? c.createdAt;
        if (!instant) continue;
        const ms = Date.parse(instant);
        if (Number.isFinite(ms) && ms > lastCommentMs) {
          lastCommentMs = ms;
          lastCommentAt = instant;
        }
      }
      out.push({
        sourceId: this.descriptor.sourceId,
        externalId: String(discussion.id),
        projectPath: item.projectPath,
        target: { sourceId: this.descriptor.sourceId, externalId: p.id },
        targetIid: item.iid,
        title: item.title,
        url: comments[0]?.url ?? item.url ?? null,
        isResolved: resolvableNotes.every((n: any) => n?.resolved === true),
        isOutdated: null,
        resolvedBy: resolvableNotes.find((n: any) => n?.resolved_by?.username)?.resolved_by?.username ?? null,
        path: cleanText(position?.new_path) ?? cleanText(position?.old_path),
        line: lineNumber(position?.new_line) ?? lineNumber(position?.old_line),
        startLine: lineNumber(position?.line_range?.start?.new_line) ?? lineNumber(position?.line_range?.start?.old_line),
        commentsTotal: comments.length,
        comments,
        lastCommentAt,
      });
    }
    return out;
  }

  private async fetchMergeRequestDiscussions(project: string, iid: string): Promise<any[]> {
    if (!this.rest) return [];
    const out: any[] = [];
    const projectId = encodeURIComponent(project);
    for (let page = 1; page <= MAX_REST_PAGES; page++) {
      const discussions = await this.rest<any[]>(`projects/${projectId}/merge_requests/${iid}/discussions`, { per_page: 100, page });
      out.push(...(discussions ?? []));
      if ((discussions ?? []).length < 100) break;
    }
    return out;
  }

  private async fetchProjectActivity(project: string, since: string | null, now: string): Promise<{ records: RawRecord[]; latest: string | null }> {
    if (!this.rest) return { records: [], latest: null };
    const projectId = encodeURIComponent(project);
    const defaultBranch = await this.fetchDefaultBranch(projectId);
    const records: RawRecord[] = [];
    let latest: string | null = null;

    // Project events come first: besides being activity records themselves,
    // they are the discovery surface for the side-branch commit expansion below.
    const pushEvents: any[] = [];
    for (let page = 1; page <= MAX_REST_PAGES; page++) {
      const events = await this.rest<any[]>(`projects/${projectId}/events`, {
        per_page: 100,
        page,
        ...(since ? { after: since.slice(0, 10) } : {}),
        sort: "desc",
      });
      for (const event of events ?? []) {
        const occurred = event.created_at ?? null;
        if (!occurred) continue;
        if (event.push_data) pushEvents.push(event);
        if (!latest || occurred > latest) latest = occurred;
        const payload = { __activityKind: "gitlab_project_event", project, event };
        const payloadJson = JSON.stringify(payload);
        records.push({
          entityKind: "activity",
          externalId: stableActivityId(["event", project, event.id]),
          apiVersion: `${API_VERSION}.rest`,
          fetchedAt: now,
          payload,
          contentHash: hash(payloadJson),
        });
      }
      if ((events ?? []).length < 100) break;
    }

    // One entry per sha; a commit seen on several branch feeds unions its
    // membership instead of emitting duplicate records.
    const bySha = new Map<string, { commit: any; branches: string[] }>();
    const addCommit = (commit: any, branch: string | null): void => {
      const sha = String(commit?.id ?? "");
      const occurred = commit?.committed_date ?? commit?.created_at ?? commit?.authored_date ?? null;
      if (!sha || !occurred) return;
      if (!latest || occurred > latest) latest = occurred;
      const entry = bySha.get(sha) ?? { commit, branches: [] };
      if (branch && !entry.branches.includes(branch)) entry.branches.push(branch);
      bySha.set(sha, entry);
    };

    for (let page = 1; page <= MAX_REST_PAGES; page++) {
      const commits = await this.rest<any[]>(`projects/${projectId}/repository/commits`, {
        per_page: 100,
        page,
        // Line counts come back inline on this feed for no extra request, which
        // is why the commit log can show them at all. The compare feed below
        // has no equivalent, so its commits are enriched separately.
        with_stats: true,
        ...(since ? { since } : {}),
      });
      for (const commit of commits ?? []) addCommit(commit, defaultBranch);
      if ((commits ?? []).length < 100) break;
    }

    // Side branches carry only their branch-unique commits (compare from the
    // default branch), never the shared default history a plain per-branch feed
    // would re-serve — one call per live branch per sweep.
    for (const branch of this.sideBranches(pushEvents, defaultBranch, since)) {
      try {
        const cmp = await this.rest<any>(`projects/${projectId}/repository/compare`, { from: defaultBranch, to: branch });
        for (const commit of cmp?.commits ?? []) addCommit(commit, branch);
      } catch (err) {
        // A 404 means the branch vanished between its push event and the
        // compare — branch lifecycle, not an incomplete sweep.
        if (!/^REST HTTP 404\b/.test((err as Error).message)) throw err;
        log.info(`[${this.descriptor.sourceId}] project ${project}: side branch ${branch} gone before compare; skipped`);
      }
    }

    const commits = [...bySha.values()].map((e) => e.commit);
    const stats = await this.fetchCommitStats(project, projectId, commits);
    // The listing is bounded by the default-branch commits only: that is where
    // a merge request usually lands, and one old commit on a live side branch
    // would otherwise pull the window back by years. Every commit is still
    // looked up in the result below, so a merge request into another branch is
    // linked too when its landing commit falls inside that window.
    const landed = await this.fetchLandedMergeRequests(
      project,
      projectId,
      [...bySha.values()].filter((e) => !defaultBranch || e.branches.includes(defaultBranch)).map((e) => e.commit),
    );

    for (const { commit, branches } of bySha.values()) {
      const stat = stats.get(String(commit.id));
      const mergeRequest = landed.get(String(commit.id).toLowerCase());
      const payload = {
        __activityKind: "gitlab_commit",
        project,
        defaultBranch,
        branches: orderedBranches(branches, defaultBranch),
        commit,
        // Only the compare-derived commits need this: the list feed already
        // carries `commit.stats`. Absent (not null) when the lookup was skipped
        // or failed, so a payload predating it hashes identically.
        ...(stat ? { stats: stat } : {}),
        // The merge request this commit LANDED as, when the listing named one.
        // Absent otherwise, and never null: see fetchLandedMergeRequests.
        ...(mergeRequest ? { mergeRequest } : {}),
      };
      const payloadJson = JSON.stringify(payload);
      records.push({
        entityKind: "activity",
        externalId: stableActivityId(["commit", project, commit.id]),
        apiVersion: `${API_VERSION}.rest`,
        fetchedAt: now,
        payload,
        contentHash: hash(payloadJson),
      });
    }
    return { records, latest };
  }

  // Line counts for the commits the compare feed contributed, keyed by sha.
  // `repository/compare` returns no `stats` (unlike the list feed, which does
  // once `with_stats` is on), so each of those shas costs one single-commit
  // GET — bounded by MAX_COMMIT_STATS_FETCHES and overlapped like every other
  // per-item resolve pass.
  //
  // Merge commits never reach the request: their counts are the diff against
  // the first parent, which double-counts the branch being merged (see
  // commitLineStats). Best effort throughout — a commit whose stats could not
  // be read is stored without them rather than failing the sweep, because
  // marking it incomplete over a decoration would block the soft-delete pass.
  private async fetchCommitStats(
    project: string,
    projectId: string,
    commits: readonly any[],
  ): Promise<Map<string, { additions: number; deletions: number }>> {
    const out = new Map<string, { additions: number; deletions: number }>();
    const rest = this.rest;
    if (!rest) return out;
    const pending = commits
      .filter((c) => (Array.isArray(c?.parent_ids) ? c.parent_ids.length : 0) <= 1)
      .filter((c) => commitLineStats(c?.stats, 1) === null)
      .map((c) => String(c?.id ?? ""))
      .filter((sha) => sha.length > 0)
      .slice(0, MAX_COMMIT_STATS_FETCHES);
    if (pending.length === 0) return out;
    const resolved = await mapWithConcurrency(pending, resolveConcurrency(), async (sha) => {
      try {
        const commit = await rest<any>(`projects/${projectId}/repository/commits/${encodeURIComponent(sha)}`);
        return commitLineStats(commit?.stats, 1);
      } catch (err) {
        log.info(`[${this.descriptor.sourceId}] project ${project}: commit ${sha} stats unavailable: ${(err as Error).message}`);
        return null;
      }
    });
    for (let i = 0; i < pending.length; i++) {
      const stats = resolved[i];
      if (stats) out.set(pending[i]!, stats);
    }
    return out;
  }

  // The merge requests the commits of one sweep LANDED as, keyed by sha.
  //
  // GitLab has no batch that resolves a commit to its merge request; the
  // per-commit endpoint is one request per commit, a different cost class from
  // anything else in a sweep. The merged merge-request list, though, names the
  // three commits a merge request lands as — its merge commit, its squash
  // commit, and its head (what a fast-forward merge leaves on the target) — so
  // ONE paged listing per project links those.
  //
  // It is bounded by the age of `commits` (the caller passes the sweep's
  // default-branch commits): a merge request is updated no earlier than the
  // commit it landed as, so asking for everything updated since a day before
  // the oldest of them cannot miss one that landed there, and a sweep with no
  // such commit asks for nothing. The bound matters on every sweep, not only
  // the first: an incremental sweep re-reads the commit at its watermark, and a
  // map built from "merge requests this sweep happened to see" would drop that
  // commit's link again.
  //
  // A commit that is not one of those three gets NO answer. It may well belong
  // to a merge request (any commit inside a merge-commit merge does); this
  // listing cannot say, so the row stays unknown rather than claiming "none".
  //
  // Best effort, like the stats above: a failed listing leaves the sweep's
  // commits unlinked and the sweep complete.
  private async fetchLandedMergeRequests(
    project: string,
    projectId: string,
    commits: readonly any[],
  ): Promise<Map<string, { id: number; iid: number }>> {
    const out = new Map<string, { id: number; iid: number }>();
    const rest = this.rest;
    if (!rest) return out;
    let oldest = Number.POSITIVE_INFINITY;
    for (const commit of commits) {
      const at = Date.parse(commit?.committed_date ?? commit?.created_at ?? commit?.authored_date ?? "");
      if (Number.isFinite(at) && at < oldest) oldest = at;
    }
    if (!Number.isFinite(oldest)) return out;
    try {
      const updatedAfter = new Date(oldest - LANDED_MERGE_REQUEST_MARGIN_MS).toISOString();
      for (let page = 1; page <= MAX_REST_PAGES; page++) {
        const rows = await rest<any[]>(`projects/${projectId}/merge_requests`, {
          state: "merged",
          updated_after: updatedAfter,
          order_by: "updated_at",
          sort: "desc",
          per_page: 100,
          page,
        });
        for (const row of rows ?? []) {
          const id = row?.id;
          const iid = row?.iid;
          if (!isPositiveInteger(id) || !isPositiveInteger(iid)) continue;
          // First writer wins: the listing is newest-updated first, and a sha
          // that two merge requests both name is theirs by the later one.
          for (const sha of [row.merge_commit_sha, row.squash_commit_sha, row.sha]) {
            const key = cleanText(sha)?.toLowerCase();
            if (key && !out.has(key)) out.set(key, { id, iid });
          }
        }
        if ((rows ?? []).length < 100) break;
        // The listing is newest-updated first, so what the cap cuts off is the
        // oldest: their commits stay unlinked, which is the right end to lose
        // and worth saying, since it otherwise looks like a complete listing.
        if (page === MAX_REST_PAGES) {
          log.info(`[${this.descriptor.sourceId}] project ${project}: merged merge request listing capped at ${MAX_REST_PAGES * 100}; older commits stay unlinked`);
        }
      }
    } catch (err) {
      log.info(`[${this.descriptor.sourceId}] project ${project}: merged merge requests unavailable; commits stay unlinked: ${(err as Error).message}`);
      return new Map();
    }
    return out;
  }

  // Live side branches worth a compare. The latest push event per branch decides
  // liveness (a removal wins), the default branch and tags never qualify, and an
  // incremental sweep only revisits branches pushed at/after the watermark —
  // older pushes were already expanded by the sweep that saw them.
  private sideBranches(pushEvents: any[], defaultBranch: string | null, since: string | null): string[] {
    if (this.commitBranches === "default" || !defaultBranch) return [];
    const latestPush = new Map<string, { at: string; deleted: boolean }>();
    for (const event of pushEvents) {
      const data = event?.push_data;
      if (!data || data.ref_type !== "branch") continue;
      const branch = cleanText(data.ref);
      if (!branch || branch === defaultBranch) continue;
      const at = String(event?.created_at ?? "");
      const prev = latestPush.get(branch);
      if (!prev || at > prev.at) latestPush.set(branch, { at, deleted: String(data.action ?? "") === "removed" });
    }
    return [...latestPush.entries()]
      .filter(([, v]) => !v.deleted && (!since || v.at >= since))
      .map(([branch]) => branch)
      .sort();
  }

  private async fetchDefaultBranch(projectId: string): Promise<string | null> {
    if (!this.rest) return null;
    // A failed lookup must fail the activity fetch: without the default branch
    // no side branch is compared, and a complete sweep would not retry them.
    const project = await this.rest<any>(`projects/${projectId}`);
    return cleanText(project?.default_branch);
  }

  private normalizeActivity(raw: RawRecord): NormalizedBundle | null {
    const p = raw.payload as any;
    const kind = p?.__activityKind;
    if (kind === "gitlab_commit") {
      const commit = p.commit ?? {};
      const sha = String(commit.id ?? "");
      const occurredAt = commit.committed_date ?? commit.created_at ?? commit.authored_date;
      if (!sha || !occurredAt) return null;
      const title = firstLine(commit.title ?? commit.message);
      const body = messageBody(commit.message);
      const activity: CanonicalActivity = {
        sourceId: this.descriptor.sourceId,
        externalId: raw.externalId,
        kind: "commit",
        action: "committed",
        projectPath: p.project ?? null,
        targetKind: "commit",
        target: null,
        targetIid: null,
        title,
        url: commit.web_url ?? null,
        actor: commit.author_name ?? commit.committer_name ?? null,
        // GitLab repository commits carry no username, so the email is the
        // reliable key; it collapses the author-name variants for one address.
        actorKey: deriveActorKey({
          sourceId: this.descriptor.sourceId,
          email: commit.author_email ?? commit.committer_email ?? null,
          name: commit.author_name ?? commit.committer_name ?? null,
        }),
        occurredAt,
        summary: `Committed ${sha.slice(0, 8)}${p.project ? ` in ${p.project}` : ""}`,
        // The list feed inlines `commit.stats`; the compare feed does not, so a
        // separately resolved `p.stats` stands in for those rows.
        details: commitDetails({
          sha,
          message: title,
          body,
          branches: payloadBranches(p),
          defaultBranch: cleanText(p.defaultBranch),
          parentCount: parentCount(commit.parent_ids),
          stats: p.stats ?? commit.stats,
          changeRequest: mergeRequestLink(this.descriptor.sourceId, p.mergeRequest),
        }),
      };
      return { item: null, labels: [], edges: [], activities: [activity] };
    }
    if (kind === "gitlab_project_event") {
      const event = p.event ?? {};
      const occurredAt = event.created_at;
      if (!occurredAt) return null;
      const data = event.push_data ?? event.data ?? null;
      const targetKind = mapEventTargetKind(event.target_type, event.action_name, data);
      const action = mapGitLabAction(event.action_name);
      // MR approvals are ingested exactly once from MergeRequest.approvedBy.
      // Some GitLab instances ALSO surface an "approved" project event; drop
      // it here so the approval metric is never double-counted.
      if (action === "approved") return null;
      const title = event.target_title ?? data?.commit_title ?? data?.ref ?? null;
      const projectPath = p.project ?? null;
      const note = event.note ?? null;
      // For a Note event, target_iid is the NOTE id, not the parent item iid; the
      // parent item lives in event.note.noteable_iid. Point the comment activity at
      // the item it belongs to (falling back to the raw target_iid for non-notes).
      const noteableIid = typeof note?.noteable_iid === "number" ? note.noteable_iid : null;
      const rawTargetIid = typeof event.target_iid === "number" ? event.target_iid : null;
      const targetIid = targetKind === "comment" ? noteableIid : rawTargetIid;
      const actorUsername = event.author_username ?? event.author?.username ?? null;
      // GitLab may report a different author_username on push events. The photo
      // belongs to author, so attach it only when it names the activity actor.
      const actorAvatarUrl = event.author?.username?.toLowerCase() === actorUsername?.toLowerCase()
        ? resolveAvatarUrl(event.author?.avatar_url, this.descriptor.host)
        : null;
      const activity: CanonicalActivity = {
        sourceId: this.descriptor.sourceId,
        externalId: raw.externalId,
        kind: targetKind,
        action,
        projectPath,
        targetKind,
        target: gitLabEventTarget(this.descriptor.sourceId, event, note),
        targetIid,
        title,
        url: gitLabProjectEventUrl(this.descriptor, projectPath, targetKind, action, rawTargetIid, data, note),
        actor: actorUsername,
        actorKey: deriveActorKey({
          sourceId: this.descriptor.sourceId,
          username: actorUsername,
          name: event.author?.name ?? null,
        }),
        occurredAt,
        summary: gitLabEventSummary(action, targetKind, title, projectPath),
        details: {
          action_name: event.action_name ?? null,
          target_type: event.target_type ?? null,
          ref: data?.ref ?? null,
          commit_from: data?.commit_from ?? null,
          commit_to: data?.commit_to ?? null,
          ...(actorAvatarUrl ? { actor_avatar_url: actorAvatarUrl } : {}),
        },
      };
      return { item: null, labels: [], edges: [], activities: [activity] };
    }
    return null;
  }

  // Resolved cross-references → `mentions` edges (referencer -> self). Skips a
  // self-reference and any referencer already covered by a `closes` edge.
  private mentionEdges(p: any, self: { sourceId: string; externalId: string }, selfState: ItemState, skipFrom: Set<string>): CanonicalEdge[] {
    const out: CanonicalEdge[] = [];
    for (const m of (p.__mentions ?? []) as ResolvedRef[]) {
      if (!m.externalId || m.externalId === self.externalId || skipFrom.has(m.externalId)) continue;
      out.push({
        type: "mentions",
        from: { sourceId: self.sourceId, externalId: m.externalId },
        to: self,
        fromState: mapState(m.state),
        toState: selfState,
      });
    }
    return out;
  }

  // Resolved "related to" links → `relates` edges. The link is symmetric (both
  // issues carry the note), so endpoints are canonicalized (lexicographic order)
  // — reconcileEdges then merges the two reports into a single edge.
  private relateEdges(p: any, self: { sourceId: string; externalId: string }, selfState: ItemState): CanonicalEdge[] {
    const out: CanonicalEdge[] = [];
    for (const r of (p.__relates ?? []) as ResolvedRef[]) {
      if (!r.externalId || r.externalId === self.externalId) continue;
      const a = { ref: self.externalId, state: selfState as ItemState | null };
      const b = { ref: r.externalId, state: mapState(r.state) as ItemState | null };
      const [lo, hi] = a.ref < b.ref ? [a, b] : [b, a];
      out.push({
        type: "relates",
        from: { sourceId: self.sourceId, externalId: lo.ref },
        to: { sourceId: self.sourceId, externalId: hi.ref },
        fromState: lo.state,
        toState: hi.state,
      });
    }
    return out;
  }

  private commonItem(p: any, kind: "issue" | "change_request"): Omit<CanonicalItem, "stateReason" | "isDraft" | "mergedAt" | "reviewState" | "ciState" | "mergeState" | "openReviewThreads" | "totalReviewThreads"> {
    const iidNum = Number(p.iid);
    const commentTotal = typeof p.userNotesCount === "number" ? p.userNotesCount : null;
    const demand = (p.userNotesCount ?? 0) + (p.upvotes ?? 0);
    return {
      sourceId: this.descriptor.sourceId,
      externalId: p.id,
      kind,
      projectPath: p.__projectPath ?? null,
      iid: Number.isFinite(iidNum) ? iidNum : null,
      url: p.webUrl ?? "",
      title: p.title ?? null,
      body: cleanProviderBody(p.description),
      state: mapState(p.state),
      stateRaw: p.state ?? null,
      author: p.author?.username ?? null,
      createdAt: p.createdAt ?? null,
      updatedAt: p.updatedAt ?? null,
      closedAt: p.closedAt ?? null,
      milestone: null,
      commentTotal,
      demand,
    };
  }

  private labels(p: any) {
    return (p.labels?.nodes ?? []).map((l: any) => toLabel(l.title, l.color ?? null));
  }
}

function firstLine(s: unknown): string | null {
  if (typeof s !== "string") return null;
  return s.split(/\r?\n/, 1)[0]?.trim() || null;
}

function cleanText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

// GitLab returns note-author avatar URLs that are absolute on gitlab.com but can
// be host-relative on a self-hosted instance (e.g. "/uploads/-/system/user/...").
// Resolve a relative path against the source host so the contract always carries
// a usable absolute URL; drop anything else.
function resolveAvatarUrl(value: unknown, host: string): string | null {
  const raw = cleanText(value);
  if (!raw) return null;
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  if (raw.startsWith("/")) return `https://${host}${raw}`;
  return null;
}

function lineNumber(value: unknown): number | null {
  // Diff line positions are 1-based, and GitLab leaves new_line/old_line (and the
  // line-range fields) null on one side of a diff. Guard nullish AND non-positive
  // first: Number(null) is 0, so without this the `?? ` fallback at the call
  // sites stops on a coerced 0 instead of using the other side's real line, and
  // the contract/UI emit locations like `file.ts:0`.
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// A review note's permalink. GitLab's REST /merge_requests/:iid/discussions notes
// carry NO web_url, so prefer it when present (newer/GraphQL shapes) but otherwise
// anchor the note id on the parent item URL — without this a review comment falls
// back to the bare MR url (no #note anchor), unlike GitHub's #discussion_r<id>
// deep links. Mirrors the note-permalink construction in gitLabProjectEventUrl.
function gitLabNoteUrl(webUrl: string | null, itemUrl: string | null, noteId: unknown): string | null {
  if (webUrl) return webUrl;
  if (itemUrl && noteId != null) return `${itemUrl}#note_${noteId}`;
  return itemUrl ?? null;
}

function messageBody(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return cleanText(value.split(/\r?\n/).slice(1).join("\n"));
}

function parentCount(parents: unknown): number {
  return Array.isArray(parents) ? parents.length : 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

// The change request a commit row reports, from the merge request its payload
// stored. The REST listing gives the numeric id; the item's identity is the
// GraphQL global id, which is that number under the MergeRequest model.
//
// undefined for anything else, never null: this source only learns which
// commits a merge request landed as, so it has no way to say "none".
function mergeRequestLink(sourceId: string, stored: unknown): CommitChangeRequest | undefined {
  const link = stored as { id?: unknown; iid?: unknown } | null | undefined;
  if (!isPositiveInteger(link?.id) || !isPositiveInteger(link?.iid)) return undefined;
  return { ref: refOf(sourceId, `gid://gitlab/MergeRequest/${link.id}`), iid: link.iid };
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

function mapGitLabAction(action: unknown): string {
  const s = String(action ?? "").toLowerCase();
  if (s === "commented on") return "commented";
  if (s === "pushed to") return "pushed";
  if (s === "pushed new") return "created";
  if (s === "deleted") return "deleted";
  if (s === "opened") return "opened";
  if (s === "closed") return "closed";
  if (s === "merged") return "merged";
  if (s === "reopened") return "reopened";
  return s.replace(/\s+/g, "_") || "updated";
}

function mapEventTargetKind(targetType: unknown, action: unknown, data: any): string {
  if (targetType === "Issue") return "issue";
  if (targetType === "MergeRequest") return "change_request";
  // Plain Note, plus DiffNote (line comment) and DiscussionNote (threaded reply):
  // all are comments on an issue/MR, not repository events.
  if (typeof targetType === "string" && targetType.endsWith("Note")) return "comment";
  if (data?.ref) return "push";
  const s = String(action ?? "").toLowerCase();
  if (s.includes("push")) return "push";
  return "repository";
}

function gitLabProjectEventUrl(
  source: SourceDescriptor,
  projectPath: string | null,
  targetKind: string,
  action: string,
  targetIid: number | null,
  data: any,
  note?: any,
): string | null {
  if (targetKind === "issue") return providerIssueUrl(source, projectPath, targetIid);
  if (targetKind === "change_request") return providerChangeRequestUrl(source, projectPath, targetIid);
  if (targetKind === "push") return providerPushUrl(source, projectPath, action, data?.ref, data?.commit_from, data?.commit_to);
  if (targetKind === "repository") return providerRepoUrl(source, projectPath);
  if (targetKind === "comment") {
    // A note event carries its parent item in event.note (target_iid is the note
    // id, not the item iid). Link to the noteable item and anchor the note; leave
    // unlinked when the noteable is missing/unknown rather than guess a location.
    const noteableIid = typeof note?.noteable_iid === "number" ? note.noteable_iid : null;
    if (noteableIid == null) return null;
    const base =
      note?.noteable_type === "Issue"
        ? providerIssueUrl(source, projectPath, noteableIid)
        : note?.noteable_type === "MergeRequest"
          ? providerChangeRequestUrl(source, projectPath, noteableIid)
          : null;
    if (!base) return null;
    return note?.id != null ? `${base}#note_${note.id}` : base;
  }
  return null;
}

// The issue or merge request a project event is about, as the item identity the
// GraphQL sweep stores. A GraphQL global id is `gid://gitlab/<Model>/<database
// id>`, and the events API reports that database id: `target_id` for an issue
// or merge request event, `note.noteable_id` for a comment. Checked against a
// production store on 2026-10-01: every one of 2,965 such events matched a
// stored item. Anything else (a push, a commit comment, a missing or malformed
// id) names no item.
function gitLabEventTarget(sourceId: string, event: any, note: any): { sourceId: string; externalId: string } | null {
  const [type, id] = note ? [note.noteable_type, note.noteable_id] : [event?.target_type, event?.target_id];
  if (type !== "Issue" && type !== "MergeRequest") return null;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  return { sourceId, externalId: `gid://gitlab/${type}/${id}` };
}

function gitLabEventSummary(action: string, kind: string, title: string | null, project: string | null): string {
  const target = title ? ` ${title}` : "";
  const suffix = project ? ` in ${project}` : "";
  return `${action.replace(/_/g, " ")} ${kind}${target}${suffix}`.trim();
}

// approved + approvalsRequired -> a coarse review state. GitLab has no direct
// "changes requested" enum (it is expressed via unresolved discussions), so we
// map only approved / review_required here.
function mapReview(p: any): ReviewState | null {
  if (p.approved === true) return "approved";
  if ((p.approvalsRequired ?? 0) > 0) return "review_required";
  return null;
}

// Open/total review threads from an MR payload. GitLab exposes exact scalar
// aggregates (no node-walk): `total` is every resolvable discussion and `open`
// is the unresolved remainder. Returns nulls when the field is absent so an old
// replayed payload stays null rather than 0.
function reviewThreadCounts(p: any): { open: number | null; total: number | null } {
  const resolvable = p?.resolvableDiscussionsCount;
  if (typeof resolvable !== "number") return { open: null, total: null };
  const resolved = typeof p?.resolvedDiscussionsCount === "number" ? p.resolvedDiscussionsCount : 0;
  return { open: Math.max(0, resolvable - resolved), total: resolvable };
}

function shouldFetchReviewDiscussions(p: any): boolean {
  return typeof p?.resolvableDiscussionsCount === "number" && p.resolvableDiscussionsCount > 0;
}

// PipelineStatusEnum (gitlab.com): CREATED WAITING_FOR_RESOURCE PREPARING
// WAITING_FOR_CALLBACK PENDING RUNNING FAILED SUCCESS CANCELING CANCELED
// SKIPPED MANUAL SCHEDULED.
function mapCi(status: string | null | undefined): CiState {
  const s = (status ?? "").toUpperCase();
  if (s === "SUCCESS") return "passing";
  if (s === "FAILED") return "failing";
  if (
    s === "RUNNING" || s === "PENDING" || s === "CREATED" || s === "PREPARING" ||
    s === "SCHEDULED" || s === "WAITING_FOR_RESOURCE" || s === "WAITING_FOR_CALLBACK"
  ) {
    return "pending";
  }
  return "none"; // CANCELED | CANCELING | SKIPPED | MANUAL | (none)
}

// DetailedMergeStatus (gitlab.com): UNCHECKED CHECKING MERGEABLE COMMITS_STATUS
// CI_MUST_PASS CI_STILL_RUNNING DISCUSSIONS_NOT_RESOLVED DRAFT_STATUS NOT_OPEN
// NOT_APPROVED BLOCKED_STATUS EXTERNAL_STATUS_CHECKS PREPARING JIRA_ASSOCIATION
// CONFLICT NEED_REBASE APPROVALS_SYNCING ... etc.
function mapMerge(detailed: string | null | undefined): MergeState {
  const s = (detailed ?? "").toUpperCase();
  if (s === "MERGEABLE" || s === "NOT_OPEN") return "mergeable";
  if (s === "CONFLICT" || s === "NEED_REBASE") return "conflicting";
  if (s === "" || s === "UNCHECKED" || s === "CHECKING" || s === "PREPARING" || s === "APPROVALS_SYNCING") {
    return "unknown";
  }
  // CI_MUST_PASS / CI_STILL_RUNNING / DISCUSSIONS_NOT_RESOLVED / NOT_APPROVED /
  // DRAFT_STATUS / BLOCKED_STATUS / COMMITS_STATUS / ... -> blocked
  return "blocked";
}
