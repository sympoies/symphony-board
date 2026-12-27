import { timestampMs, timestampInRange, compareTimestampDesc } from "../../shared/time.ts";
// Build the contract envelope (LAYER 3) from canonical DB rows. Pure mapping:
// given rows + a `generatedAt` instant, produce the versioned envelope. No DB
// access here, so it is unit-testable with fabricated rows.

import type { ActivityRow, ItemRow, LabelRow, EdgeRow, ReviewThreadRow, SourceRow, CommitFilesRow } from "../db/store.ts";
import type {
  ActivityDTO,
  ActivityDailyDTO,
  ActorDirectoryDTO,
  ContractEnvelope,
  ItemDTO,
  EdgeDTO,
  SourceDTO,
  RepoDTO,
  RepoStatsDTO,
  RepoMetricActorDTO,
  RepoMetricBucket,
  RepoMetricDTO,
  RepoMetricStatsDTO,
  RepoMetricWindowDTO,
  ReviewThreadCommentDTO,
  ReviewThreadDTO,
  LabelDTO,
  AggregateDTO,
  AggregateStatsDTO,
  AggregateWindowDTO,
  ItemWindowDTO,
  ItemWindowReason,
  TimeRangeDTO,
  RangeViewDTO,
  ItemState,
  ReviewState,
  CiState,
  MergeState,
  EdgeLifecycle,
} from "@symphony-board/contract";
import { refOf } from "../model/ref.ts";
import { buildCommitFileStats } from "./commit-files.ts";
import { TRACKING_LABEL } from "../model/labels.ts";
import { deriveActorKey, emailActorKey, normalizeActorName } from "../model/actor.ts";
import type { IdentityConfig } from "../config.ts";
import { CONTRACT_VERSION, GENERATOR } from "./version.ts";
import { zonedDayStartIso, zonedHourStartIso, zonedDateOnly, shiftDateOnly } from "../lib/tz.ts";
import { providerObservedProfileUrl, providerProfileUrl, providerRepoUrl, type ProviderLinkSource } from "../provider-links.ts";

const asState = (s: string): ItemState => s as ItemState;
const orNull = <T extends string>(s: string | null): T | null => (s === null ? null : (s as T));
const ACTIVE_WINDOW_DAYS = [7, 14, 30, 90] as const;
const CONTRACT_ITEM_WINDOW_DAYS = 90;
// Raw emitted `activities[]` are windowed to this many trailing days in the
// static contract (4.0.0). The Activity Overview reads `activity_daily` for the
// trailing-12-month view; a wider raw feed comes from `/api/range`.
const CONTRACT_ACTIVITY_WINDOW_DAYS = 30;
const MAX_REPO_METRIC_ACTORS = 5;

// The instant the static contract's emitted `activities[]` window opens, for a
// caller that has to load the rows that join it (per-commit files).
export function contractActivityWindowSince(generatedAt: string): string {
  return cutoffIso(CONTRACT_ACTIVITY_WINDOW_DAYS, generatedAt);
}

function toLabelDTO(l: LabelRow): LabelDTO {
  return { name: l.name, scope: l.scope, color: l.color };
}

function toItemDTO(row: ItemRow, labels: LabelRow[], windowReasons?: ItemWindowReason[]): ItemDTO {
  return {
    id: refOf(row.source_id, row.external_id),
    source_id: row.source_id,
    external_id: row.external_id,
    kind: row.kind,
    project_path: row.project_path,
    iid: row.iid,
    url: row.url ?? "",
    title: row.title,
    body: row.body,
    state: asState(row.state),
    state_raw: row.state_raw,
    state_reason: row.state_reason,
    is_draft: row.is_draft,
    author: row.author,
    created_at: row.created_at,
    updated_at: row.updated_at,
    closed_at: row.closed_at,
    merged_at: row.merged_at,
    labels: labels.map(toLabelDTO),
    review_state: orNull<ReviewState>(row.review_state),
    ci_state: orNull<CiState>(row.ci_state),
    merge_state: orNull<MergeState>(row.merge_state),
    // Fold the two flat columns into the contract's nested shape. `total` is the
    // null-guard: a row with no thread data (every issue, any unreported PR/MR)
    // emits null, distinct from a change_request with zero threads ({0, 0}).
    review_threads:
      row.total_review_threads == null
        ? null
        : { open: row.open_review_threads ?? 0, total: row.total_review_threads },
    comments: row.comment_total == null ? null : { total: row.comment_total },
    milestone: row.milestone,
    demand: row.demand,
    last_seen_at: row.last_seen_at,
    ...(windowReasons && windowReasons.length ? { window_reasons: windowReasons } : {}),
  };
}

function toEdgeDTO(row: EdgeRow): EdgeDTO {
  return {
    type: row.type,
    from: refOf(row.from_source_id, row.from_external_id),
    to: refOf(row.to_source_id, row.to_external_id),
    from_state: orNull<ItemState>(row.from_state),
    to_state: orNull<ItemState>(row.to_state),
    lifecycle: orNull<EdgeLifecycle>(row.lifecycle),
  };
}

function parseDetails(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toActivityDTO(row: ActivityRow): ActivityDTO {
  const target_ref =
    row.target_source_id && row.target_external_id
      ? refOf(row.target_source_id, row.target_external_id)
      : null;
  // 4.0.0: `id` (= source_id|external_id) and `summary` (producer display prose)
  // are no longer emitted — both are derivable by the consumer. `activityActorKeyMap`
  // still keys repo-metric actors on refOf(source_id, external_id) internally; that
  // is build-internal and unaffected by dropping the emitted field.
  return {
    source_id: row.source_id,
    external_id: row.external_id,
    kind: row.kind,
    action: row.action,
    project_path: row.project_path,
    target_kind: row.target_kind,
    target_ref,
    target_iid: row.target_iid,
    title: row.title,
    url: row.url,
    actor: row.actor,
    occurred_at: row.occurred_at,
    details: parseDetails(row.details),
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
  };
}

function parseReviewThreadComments(raw: string): ReviewThreadCommentDTO[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((comment): comment is Record<string, unknown> => {
        return comment !== null && typeof comment === "object" && typeof comment.id === "string";
      })
      .map((comment) => ({
        id: String(comment.id),
        author: typeof comment.author === "string" ? comment.author : null,
        avatar_url: typeof comment.avatarUrl === "string" ? comment.avatarUrl : typeof comment.avatar_url === "string" ? comment.avatar_url : null,
        body: typeof comment.body === "string" ? comment.body : null,
        url: typeof comment.url === "string" ? comment.url : null,
        created_at: typeof comment.createdAt === "string" ? comment.createdAt : typeof comment.created_at === "string" ? comment.created_at : null,
        updated_at: typeof comment.updatedAt === "string" ? comment.updatedAt : typeof comment.updated_at === "string" ? comment.updated_at : null,
      }));
  } catch {
    return [];
  }
}

function toReviewThreadDTO(row: ReviewThreadRow): ReviewThreadDTO {
  return {
    id: refOf(row.source_id, row.external_id),
    source_id: row.source_id,
    external_id: row.external_id,
    project_path: row.project_path,
    target_ref: refOf(row.target_source_id, row.target_external_id),
    target_iid: row.target_iid,
    title: row.title,
    url: row.url,
    is_resolved: row.is_resolved,
    is_outdated: row.is_outdated,
    resolved_by: row.resolved_by,
    path: row.path,
    line: row.line,
    start_line: row.start_line,
    comments_total: row.comments_total,
    comments: parseReviewThreadComments(row.comments_json),
    last_comment_at: row.last_comment_at,
    last_seen_at: row.last_seen_at,
  };
}

function reviewThreadsForItems(rows: ReviewThreadDTO[], items: ItemDTO[]): ReviewThreadDTO[] {
  const emittedTargets = new Set(items.map((item) => item.id));
  return rows
    .filter((thread) => emittedTargets.has(thread.target_ref))
    .sort((a, b) => {
      if (a.is_resolved !== b.is_resolved) return a.is_resolved ? 1 : -1;
      const repo = (a.project_path ?? "").localeCompare(b.project_path ?? "");
      if (repo !== 0) return repo;
      const target = (b.target_iid ?? 0) - (a.target_iid ?? 0);
      if (target !== 0) return target;
      const path = (a.path ?? "").localeCompare(b.path ?? "");
      if (path !== 0) return path;
      return (b.last_seen_at ?? "").localeCompare(a.last_seen_at ?? "");
    });
}

function toSourceDTO(row: SourceRow, sourceColors: Record<string, string>): SourceDTO {
  return {
    source_id: row.source_id,
    kind: row.kind,
    host: row.host,
    display_name: row.display_name,
    last_success_at: row.last_success_at,
    last_status: orNull<"ok" | "partial" | "error">(row.last_status),
    color: sourceColors[row.source_id] ?? null,
  };
}

function sourceLinkMap(sources: SourceRow[]): Map<string, ProviderLinkSource> {
  return new Map(sources.map((source) => [source.source_id, { kind: source.kind, host: source.host }]));
}

function inc(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function computeItemEdgeStats(items: ItemDTO[], edges: EdgeDTO[]): AggregateStatsDTO {
  const by_state: Record<string, number> = {};
  const by_kind: Record<string, number> = {};
  for (const it of items) {
    inc(by_state, it.state);
    inc(by_kind, it.kind);
  }

  const by_lifecycle: Record<string, number> = {};
  for (const edge of edges) inc(by_lifecycle, edge.lifecycle ?? "other");
  return { items: items.length, by_state, by_kind, by_lifecycle };
}

function aggregateWindow(
  kind: AggregateWindowDTO["kind"],
  basis: AggregateWindowDTO["basis"],
  since: string | null,
  days: number | null,
  edgeFilter: AggregateWindowDTO["edge_filter"],
): AggregateWindowDTO {
  return { kind, basis, since, days, edge_filter: edgeFilter };
}

function cutoffIso(days: number, generatedAt: string): string {
  return new Date(Date.parse(generatedAt) - days * 86_400_000).toISOString();
}

function timestampAtOrAfter(value: string | null | undefined, cutoff: string | null): boolean {
  if (!cutoff) return true;
  const valueMs = timestampMs(value);
  const cutoffMs = timestampMs(cutoff);
  return valueMs !== null && cutoffMs !== null && valueMs >= cutoffMs;
}

function itemActiveSince(item: ItemDTO, cutoff: string | null): boolean {
  return timestampAtOrAfter(item.updated_at, cutoff);
}

function itemUpdatedInRange(item: ItemDTO, range: TimeRangeDTO): boolean {
  return timestampInRange(item.updated_at, range);
}

function activityOccurredInRange(activity: ActivityDTO, range: TimeRangeDTO): boolean {
  return timestampInRange(activity.occurred_at, range);
}

function compareActivityInstantDesc(a: ActivityDTO, b: ActivityDTO): number {
  return compareTimestampDesc(a.occurred_at, b.occurred_at);
}

function sortActivitiesByInstantDesc(activities: ActivityDTO[]): ActivityDTO[] {
  return [...activities].sort(compareActivityInstantDesc);
}

function boardWindowEdges(items: ItemDTO[], edges: EdgeDTO[]): EdgeDTO[] {
  const ids = new Set(items.map((item) => item.id));
  return edges.filter((edge) => ids.has(edge.from) || ids.has(edge.to));
}

function graphWindowEdges(edges: EdgeDTO[], byId: Map<string, ItemDTO>, cutoff: string | null): EdgeDTO[] {
  return edges.filter((edge) => {
    if (!cutoff) return true;
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from && !to) return true;
    return timestampAtOrAfter(from?.updated_at, cutoff) || timestampAtOrAfter(to?.updated_at, cutoff);
  });
}

function noMentions(edges: EdgeDTO[]): EdgeDTO[] {
  return edges.filter((edge) => edge.type !== "mentions");
}

function computeGraphStats(edges: EdgeDTO[], byId: Map<string, ItemDTO>): AggregateStatsDTO {
  const refs = new Set<string>();
  for (const edge of edges) {
    refs.add(edge.from);
    refs.add(edge.to);
  }

  const by_state: Record<string, number> = {};
  const by_kind: Record<string, number> = {};
  for (const ref of refs) {
    const item = byId.get(ref);
    inc(by_state, item?.state ?? "unknown");
    inc(by_kind, item?.kind ?? "unknown");
  }

  const by_lifecycle: Record<string, number> = {};
  for (const edge of edges) inc(by_lifecycle, edge.lifecycle ?? "other");
  return { items: refs.size, by_state, by_kind, by_lifecycle };
}

function buildRepoStats(items: ItemDTO[]): RepoStatsDTO[] {
  const byRepo = new Map<string, RepoStatsDTO>();
  for (const item of items) {
    const key = JSON.stringify([item.source_id, item.project_path]);
    let repo = byRepo.get(key);
    if (!repo) {
      repo = {
        source_id: item.source_id,
        project_path: item.project_path,
        items: 0,
        by_state: {},
        by_kind: {},
      };
      byRepo.set(key, repo);
    }
    repo.items += 1;
    inc(repo.by_state, item.state);
    inc(repo.by_kind, item.kind);
  }
  return [...byRepo.values()].sort(
    (a, b) => a.source_id.localeCompare(b.source_id) || (a.project_path ?? "").localeCompare(b.project_path ?? ""),
  );
}

function emptyRepoMetricStats(): RepoMetricStatsDTO {
  return {
    items_active: 0,
    items_opened: 0,
    items_closed: 0,
    change_requests_opened: 0,
    change_requests_closed: 0,
    change_requests_merged: 0,
    activities: 0,
    activity_score: 0,
    commits: 0,
    pushes: 0,
    comments: 0,
    reviews: 0,
    approvals: 0,
    unresolved_review_threads: 0,
    edge_declared: 0,
    edge_fulfilled: 0,
    edge_broken: 0,
    by_item_state: {},
    by_item_kind: {},
    by_activity_kind: {},
    by_activity_action: {},
    by_edge_type: {},
    by_edge_lifecycle: {},
    by_review_state: {},
    by_ci_state: {},
    by_merge_state: {},
    by_label_scope: {},
  };
}

function repoKey(sourceId: string, projectPath: string | null): string {
  return JSON.stringify([sourceId, projectPath]);
}

// The configured repos as a repoKey-keyed set (or undefined when no config set
// was threaded in — then the repo lists are not filtered). Owns the key format
// so it always matches buildRepoMetrics' repoKey lookups.
function configuredRepoKeySet(refs: BuildInput["configuredRepos"]): ReadonlySet<string> | undefined {
  return refs ? new Set(refs.map((r) => repoKey(r.source_id, r.project_path))) : undefined;
}

// The configured source_ids as a set (or undefined when no config set was
// threaded in). Derived from the same (source_id, project_path) refs as
// configuredRepoKeySet: config validation requires every source to declare at
// least one project, so every configured source appears here. Gates the emitted
// sources[] so a source removed from config stops appearing even though its
// append-only `source` table row lingers.
function configuredSourceIdSet(refs: BuildInput["configuredRepos"]): ReadonlySet<string> | undefined {
  return refs ? new Set(refs.map((r) => r.source_id)) : undefined;
}

function repoSort(a: { source_id: string; project_path: string | null }, b: { source_id: string; project_path: string | null }): number {
  return a.source_id.localeCompare(b.source_id) || (a.project_path ?? "").localeCompare(b.project_path ?? "");
}

interface RangeMs { fromMs: number; toMs: number }

function rangeMs(range: TimeRangeDTO): RangeMs {
  return { fromMs: Date.parse(range.from), toMs: Date.parse(range.to) };
}

function windowDays(range: TimeRangeDTO): number {
  const { fromMs, toMs } = rangeMs(range);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return 0;
  return Math.ceil((toMs - fromMs + 1) / 86_400_000);
}

// Sub-day bucket widths (in hours) and the day-count threshold that selects each.
// All three divide 24, so a single local day tiles into a whole number of buckets
// (12, 12, 12) aligned to the zone's local clock. The thresholds keep a 1-3 day
// window at ~12 bars instead of degenerating to 1-3 flat ones, which fits the UI's
// 16-bar TREND budget without truncation (see packages/ui/src/model.ts repoTrend).
const SUBDAY_BUCKET_HOURS: Partial<Record<RepoMetricBucket, number>> = { "2h": 2, "4h": 4, "6h": 6 };

function repoMetricBucket(range: TimeRangeDTO): RepoMetricBucket {
  const days = windowDays(range);
  if (days <= 1) return "2h";
  if (days <= 2) return "4h";
  if (days <= 3) return "6h";
  if (days <= 31) return "day";
  if (days <= 180) return "week";
  return "month";
}

// The next bucket's start date (a "YYYY-MM-DD" in the configured zone). Day and
// week step whole calendar days; month advances one calendar month, preserving
// the day-of-month with JS roll-over (e.g. Jan 31 -> Mar 3), matching the prior
// UTC behavior.
function advanceBucketDate(dateStr: string, bucket: RepoMetricBucket): string {
  if (bucket === "day") return shiftDateOnly(dateStr, 1);
  if (bucket === "week") return shiftDateOnly(dateStr, 7);
  const parts = dateStr.split("-");
  return new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1 + 1, Number(parts[2]))).toISOString().slice(0, 10);
}

// Split a range into series buckets aligned to the configured zone's calendar
// days (so e.g. one local day is exactly one "day" bucket). The boundary day
// starts are resolved at the zone's local midnight; `tz === "UTC"` reduces to
// the original UTC-day alignment.
// Tile a range into fixed-width sub-day buckets (`stepHours` divides 24) aligned
// to the zone's local clock, so each bucket boundary is a local wall-clock hour
// (00:00, 02:00, …) resolved to its UTC instant. The first/last buckets clip to
// the range; boundaries are resolved per-hour (not by adding a fixed ms step) so
// a DST shift moves the grid with the local clock instead of drifting.
function subDayBucketRanges(range: TimeRangeDTO, stepHours: number, tz: string): TimeRangeDTO[] {
  const { fromMs, toMs } = rangeMs(range);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return [];
  const buckets: TimeRangeDTO[] = [];
  let cursorDate = zonedDateOnly(fromMs, tz);
  for (;;) {
    for (let hour = 0; hour < 24; hour += stepHours) {
      const startMs = Date.parse(zonedHourStartIso(cursorDate, hour, tz));
      if (startMs > toMs) return buckets;
      const nextMs = Date.parse(zonedHourStartIso(cursorDate, hour + stepHours, tz));
      const start = Math.max(startMs, fromMs);
      const end = Math.min(nextMs - 1, toMs);
      if (start <= end) buckets.push({ from: new Date(start).toISOString(), to: new Date(end).toISOString() });
    }
    cursorDate = shiftDateOnly(cursorDate, 1);
  }
}

function bucketRanges(range: TimeRangeDTO, bucket: RepoMetricBucket, tz: string): TimeRangeDTO[] {
  const stepHours = SUBDAY_BUCKET_HOURS[bucket];
  if (stepHours !== undefined) return subDayBucketRanges(range, stepHours, tz);
  const { fromMs, toMs } = rangeMs(range);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return [];
  const buckets: TimeRangeDTO[] = [];
  let cursorDate = zonedDateOnly(fromMs, tz);
  let cursorMs = Date.parse(zonedDayStartIso(cursorDate, tz));
  while (cursorMs <= toMs) {
    const nextDate = advanceBucketDate(cursorDate, bucket);
    const nextMs = Date.parse(zonedDayStartIso(nextDate, tz));
    const start = Math.max(cursorMs, fromMs);
    const end = Math.min(nextMs - 1, toMs);
    buckets.push({ from: new Date(start).toISOString(), to: new Date(end).toISOString() });
    cursorDate = nextDate;
    cursorMs = nextMs;
  }
  return buckets;
}

function valueInRange(value: string | null | undefined, { fromMs, toMs }: RangeMs): boolean {
  const valueMs = timestampMs(value);
  return valueMs !== null && Number.isFinite(fromMs) && Number.isFinite(toMs) && valueMs >= fromMs && valueMs <= toMs;
}

function isCommitActivity(activity: ActivityDTO): boolean {
  return activity.kind === "commit" || activity.action === "committed";
}

function isPushActivity(activity: ActivityDTO): boolean {
  return activity.kind === "push" || activity.action === "pushed" || activity.action === "force_pushed";
}

function isCommentActivity(activity: ActivityDTO): boolean {
  return activity.kind === "comment" || activity.action.includes("comment");
}

function isReviewActivity(activity: ActivityDTO): boolean {
  return activity.kind === "review" || activity.action.includes("review");
}

function isApprovalActivity(activity: ActivityDTO): boolean {
  return activity.action === "approved" || activity.action.includes("approval");
}

function repoActivityScore(stats: RepoMetricStatsDTO): number {
  // Unweighted sum of in-window event counts. `issuesOpened` subtracts change
  // requests so a PR/MR is not also counted as an issue (items_opened includes
  // both); `items_active` and `pushes` stay excluded — active items are
  // inventory and pushes already overlap with commits.
  const issuesOpened = Math.max(0, stats.items_opened - stats.change_requests_opened);
  return (
    stats.commits +
    issuesOpened +
    stats.change_requests_opened +
    stats.change_requests_merged +
    stats.comments +
    stats.reviews +
    stats.approvals
  );
}

// One human's aggregated repo-metric counters, keyed by canonical actor identity
// (see src/model/actor.ts), not by raw display string. `names` tallies every raw
// display string seen for the identity so the build can pick a deterministic
// display name and surface the rest as aliases.
interface ActorAccumulator {
  key: string;
  names: Map<string, number>;
  profileUrls: Map<string, number>;
  // Set when a config identity merged this accumulator: the declared display
  // name wins over the frequency pick (see chooseDisplayName).
  canonicalName?: string;
  // Resolved provider username for the profile link, set during identity merge so
  // a `person:<slug>` row can still link even though its key carries no username
  // (see applyIdentities). `usernameActivities` is the activity volume of the
  // observed sub-identity that supplied it, used only to pick deterministically.
  username?: string;
  usernameActivities?: number;
  activities: number;
  commits: number;
  items_opened: number;
  change_requests_merged: number;
}

function actorAccumulator(key: string): ActorAccumulator {
  return { key, names: new Map(), profileUrls: new Map(), activities: 0, commits: 0, items_opened: 0, change_requests_merged: 0 };
}

// Get-or-create the accumulator for `key`, recording one observation of the raw
// display `name`. A null key (a record that names no actor) is dropped, matching
// the old raw-string behavior of skipping empty actors.
function recordActor(
  map: Map<string, ActorAccumulator>,
  key: string | null,
  name: string | null,
  profileUrl: string | null = null,
): ActorAccumulator | null {
  if (!key) return null;
  let acc = map.get(key);
  if (!acc) {
    acc = actorAccumulator(key);
    map.set(key, acc);
  }
  const display = name?.trim();
  if (display) acc.names.set(display, (acc.names.get(display) ?? 0) + 1);
  if (profileUrl) acc.profileUrls.set(profileUrl, (acc.profileUrls.get(profileUrl) ?? 0) + 1);
  return acc;
}

// Case-insensitive then code-unit ordering: deterministic across runs (unlike a
// bare localeCompare tie) while still folding case for the primary comparison.
function compareName(a: string, b: string): number {
  return a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b);
}

// Deterministic display name for an identity: a config-declared `canonicalName`
// when one merged this actor, else the most frequently observed raw name,
// tie-broken by `compareName`. The remaining distinct names become aliases. An
// identity with no name ever observed (e.g. an email-only record) falls back to
// its key so the field is never empty.
function chooseDisplayName(acc: ActorAccumulator): { displayName: string; aliases: string[] } {
  const observed = [...acc.names.entries()].sort((a, b) => b[1] - a[1] || compareName(a[0], b[0])).map(([name]) => name);
  if (acc.canonicalName) {
    return { displayName: acc.canonicalName, aliases: observed.filter((n) => n !== acc.canonicalName).sort(compareName) };
  }
  if (observed.length === 0) return { displayName: acc.key, aliases: [] };
  return { displayName: observed[0]!, aliases: observed.slice(1).sort(compareName) };
}

function chooseObservedProfileUrl(acc: ActorAccumulator): string | null {
  return [...acc.profileUrls.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
}

// A compiled config identity: the canonical key/name plus the match sets it owns
// (provider usernames, hashed email keys, normalized names, and optional source
// allowlist). See IdentityConfig.
interface IdentityMatcher {
  key: string; // person:<slug>
  name: string;
  usernames: Set<string>; // lowercased
  emailKeys: Set<string>; // email:<hash>
  names: Set<string>; // normalized
  sourceIds: Set<string>; // empty means global / historical behavior
}

function identitySlug(name: string, index: number): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return `person:${slug || index}`;
}

function buildIdentityMatchers(identities: IdentityConfig[] | undefined): IdentityMatcher[] {
  // Two entries whose names slug to the same value (e.g. "Dev A" and
  // "dev-a"), or that collide with the empty-slug index fallback, would
  // otherwise share a person:<slug> key and wrongly merge two distinct declared
  // people. Disambiguate so every entry gets a unique canonical key.
  const used = new Set<string>();
  return (identities ?? []).map((id, i) => {
    const base = identitySlug(id.name, i);
    let key = base;
    for (let n = 0; used.has(key); n++) key = `${base}-${i}-${n}`;
    used.add(key);
    return {
      key,
      name: id.name,
      usernames: new Set((id.usernames ?? []).map((u) => u.trim().toLowerCase()).filter(Boolean)),
      emailKeys: new Set((id.emails ?? []).map((e) => emailActorKey(e)).filter((k): k is string => !!k)),
      names: new Set((id.names ?? []).map((n) => normalizeActorName(n)).filter(Boolean)),
      sourceIds: new Set((id.source_ids ?? []).map((s) => s.trim()).filter(Boolean)),
    };
  });
}

// The username component of a `provider-user:<source_id>:<username>` key. Usernames
// never contain ':' at the providers we model, so the final segment is the username.
function usernameOfKey(key: string): string | null {
  if (!key.startsWith("provider-user:")) return null;
  const i = key.lastIndexOf(":");
  return i >= 0 ? key.slice(i + 1) : null;
}

// First identity that claims this accumulator (by username, hashed email, or any
// observed display name), or null. First-match wins on a (mis)configured overlap.
function resolveIdentity(acc: ActorAccumulator, matchers: IdentityMatcher[], sourceId: string): IdentityMatcher | null {
  if (matchers.length === 0) return null;
  const username = usernameOfKey(acc.key);
  const observed = [...acc.names.keys()].map((n) => normalizeActorName(n));
  for (const m of matchers) {
    if (m.sourceIds.size > 0 && !m.sourceIds.has(sourceId)) continue;
    if (username && m.usernames.has(username)) return m;
    if (m.emailKeys.has(acc.key)) return m;
    if (observed.some((n) => m.names.has(n))) return m;
  }
  return null;
}

// Collapse every accumulator a config identity claims into one canonical row,
// summing counters and unioning observed names. Untouched actors keep their key.
function applyIdentities(actors: Map<string, ActorAccumulator>, matchers: IdentityMatcher[], sourceId: string): Map<string, ActorAccumulator> {
  if (matchers.length === 0) return actors;
  const merged = new Map<string, ActorAccumulator>();
  for (const acc of actors.values()) {
    const id = resolveIdentity(acc, matchers, sourceId);
    const key = id ? id.key : acc.key;
    let target = merged.get(key);
    if (!target) {
      target = actorAccumulator(key);
      if (id) target.canonicalName = id.name;
      merged.set(key, target);
    }
    target.activities += acc.activities;
    target.commits += acc.commits;
    target.items_opened += acc.items_opened;
    target.change_requests_merged += acc.change_requests_merged;
    for (const [name, count] of acc.names) target.names.set(name, (target.names.get(name) ?? 0) + count);
    for (const [url, count] of acc.profileUrls) target.profileUrls.set(url, (target.profileUrls.get(url) ?? 0) + count);
    // Resolve a username for the profile link. A provider-user sub-identity
    // observed on this source is ground truth — pick the busiest one (code-unit
    // tie-break for determinism). We deliberately do NOT fall back to a config
    // identity's declared username: `identities[].usernames` is host-agnostic, so
    // applying it to a source where the person was seen only by commit name/email
    // could link a wrong-host / wrong-person profile. No observed username here
    // means we genuinely don't know the handle on this source, so it stays unlinked.
    const observed = usernameOfKey(acc.key);
    if (observed) {
      const better =
        target.usernameActivities === undefined ||
        acc.activities > target.usernameActivities ||
        (acc.activities === target.usernameActivities && observed.localeCompare(target.username ?? "") < 0);
      if (better) {
        target.username = observed;
        target.usernameActivities = acc.activities;
      }
    }
  }
  return merged;
}

// Auto-detected service accounts: a GitHub `[bot]` login suffix (reserved by
// GitHub) or a GitLab project/group access-token username. Official,
// zero-false-positive markers, dropped from top_actors without any config.
function isAutoBot(key: string): boolean {
  const username = usernameOfKey(key);
  if (!username) return false;
  return username.endsWith("[bot]") || /^(project|group)_\d+_bot_/.test(username);
}

// Compile config `exclude_actors` into anchored, case-insensitive matchers with
// `*` as a wildcard, tested against an actor's provider username and its display
// names — for the unmarked bots the auto-detector can't catch (e.g. "dependabot").
function compileActorExcludes(patterns: string[] | undefined): RegExp[] {
  return (patterns ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
    .map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`));
}

function isExcludedActor(acc: ActorAccumulator, excludes: RegExp[]): boolean {
  if (excludes.length === 0) return false;
  const candidates = [usernameOfKey(acc.key), ...acc.names.keys()]
    .filter((s): s is string => !!s)
    .map((s) => s.toLowerCase());
  return candidates.some((c) => excludes.some((re) => re.test(c)));
}

// Drop bot / config-excluded actors from the ranked set. Their counters already
// landed in the repo `totals`; this only trims the bounded top_actors list.
function excludeBots(map: Map<string, ActorAccumulator>, excludes: RegExp[]): Map<string, ActorAccumulator> {
  const kept = new Map<string, ActorAccumulator>();
  for (const [key, acc] of map) {
    if (isAutoBot(key) || isExcludedActor(acc, excludes)) continue;
    kept.set(key, acc);
  }
  return kept;
}

function topActors(map: Map<string, ActorAccumulator>, source: ProviderLinkSource | undefined): RepoMetricActorDTO[] {
  return [...map.values()]
    .map((acc): RepoMetricActorDTO => {
      const { displayName, aliases } = chooseDisplayName(acc);
      // The username for the profile link: a `provider-user:*` key carries it
      // directly; a config-merged `person:*` key carries only a username that was
      // observed on this source while merging. Config-declared usernames are not
      // guessed onto another source.
      // email/name keys with no resolved username yield null and the field is omitted.
      const username = usernameOfKey(acc.key) ?? acc.username ?? null;
      const profileUrl = chooseObservedProfileUrl(acc) ?? (source ? providerProfileUrl(source, username) : null);
      return {
        actor: displayName,
        actor_key: acc.key,
        display_name: displayName,
        ...(aliases.length ? { aliases } : {}),
        ...(profileUrl ? { profile_url: profileUrl } : {}),
        activities: acc.activities,
        commits: acc.commits,
        items_opened: acc.items_opened,
        change_requests_merged: acc.change_requests_merged,
      };
    })
    .sort(
      (a, b) =>
        b.activities - a.activities ||
        b.commits - a.commits ||
        b.items_opened - a.items_opened ||
        b.change_requests_merged - a.change_requests_merged ||
        compareName(a.display_name, b.display_name) ||
        a.actor_key.localeCompare(b.actor_key),
    )
    .slice(0, MAX_REPO_METRIC_ACTORS);
}

function edgeEndpointItems(edge: EdgeDTO, byId: Map<string, ItemDTO>): ItemDTO[] {
  const items: ItemDTO[] = [];
  const from = byId.get(edge.from);
  const to = byId.get(edge.to);
  if (from) items.push(from);
  if (to && to.id !== from?.id) items.push(to);
  return items;
}

function edgeTouchesRange(edge: EdgeDTO, byId: Map<string, ItemDTO>, range: RangeMs): boolean {
  const endpoints = edgeEndpointItems(edge, byId);
  return endpoints.length === 0 || endpoints.some((item) => valueInRange(item.updated_at, range));
}

function repoActivityObservedSince(activities: ActivityDTO[]): string | null {
  let earliest: string | null = null;
  for (const activity of activities) {
    const ms = timestampMs(activity.occurred_at);
    if (ms === null) continue;
    if (earliest === null || ms < Date.parse(earliest)) earliest = activity.occurred_at;
  }
  return earliest;
}

// The most recent activity instant observed for the repo, or null when no row
// carries a parseable timestamp. Mirror of repoActivityObservedSince (max, not
// min) — the "last active" surface the Repo Analytics row renders instead of the
// less useful earliest-observed instant.
function repoActivityObservedUntil(activities: ActivityDTO[]): string | null {
  let latest: string | null = null;
  for (const activity of activities) {
    const ms = timestampMs(activity.occurred_at);
    if (ms === null) continue;
    if (latest === null || ms > Date.parse(latest)) latest = activity.occurred_at;
  }
  return latest;
}

function activityActorProfileUrl(source: ProviderLinkSource | undefined, activity: ActivityDTO): string | null {
  return source ? providerObservedProfileUrl(source, activity.details?.actor_profile_url) : null;
}

interface RepoRows { items: ItemDTO[]; edges: EdgeDTO[]; activities: ActivityDTO[] }

// The rows that can count in each chart bar. Reading every row again for every bar
// was most of the time a long range took to build (#977).
function rowsByBar(rows: RepoRows, byId: Map<string, ItemDTO>, bars: RangeMs[]): RepoRows[] {
  const split = bars.map((): RepoRows => ({ items: [], edges: [], activities: [] }));
  const barsOf = (values: (string | null | undefined)[]): RepoRows[] => {
    const found = new Set<RepoRows>();
    for (const value of values) {
      const ms = timestampMs(value);
      const index = ms === null ? -1 : bars.findIndex((bar) => ms >= bar.fromMs && ms <= bar.toMs);
      if (index >= 0) found.add(split[index]!);
    }
    return [...found];
  };
  for (const item of rows.items) {
    for (const bar of barsOf([item.updated_at, item.created_at, item.closed_at, item.merged_at])) bar.items.push(item);
  }
  for (const activity of rows.activities) for (const bar of barsOf([activity.occurred_at])) bar.activities.push(activity);
  for (const edge of rows.edges) {
    for (const bar of barsOf(edgeEndpointItems(edge, byId).map((item) => item.updated_at))) bar.edges.push(edge);
  }
  return split;
}

function computeRepoMetricStats(
  items: ItemDTO[],
  edges: EdgeDTO[],
  activities: ActivityDTO[],
  byId: Map<string, ItemDTO>,
  range: RangeMs,
  actors?: Map<string, ActorAccumulator>,
  // activity id -> canonical actor key, persisted at normalization time. Items
  // carry no email, so their key is recomputed here from (source, author).
  actorKeys?: Map<string, string | null>,
  source?: ProviderLinkSource,
): RepoMetricStatsDTO {
  const stats = emptyRepoMetricStats();

  for (const item of items) {
    const active = valueInRange(item.updated_at, range);
    if (active) {
      stats.items_active += 1;
      inc(stats.by_item_state, item.state);
      inc(stats.by_item_kind, item.kind);
      if (item.review_state) inc(stats.by_review_state, item.review_state);
      if (item.ci_state) inc(stats.by_ci_state, item.ci_state);
      if (item.merge_state) inc(stats.by_merge_state, item.merge_state);
      if (item.review_threads) stats.unresolved_review_threads = (stats.unresolved_review_threads ?? 0) + item.review_threads.open;
      for (const label of item.labels) inc(stats.by_label_scope, label.scope ?? "unscoped");
    }

    const itemActorKey = actors ? deriveActorKey({ sourceId: item.source_id, username: item.author }) : null;
    if (valueInRange(item.created_at, range)) {
      stats.items_opened += 1;
      const actor = actors ? recordActor(actors, itemActorKey, item.author) : null;
      if (actor) actor.items_opened += 1;
      if (item.kind === "change_request") stats.change_requests_opened += 1;
    }
    if (valueInRange(item.closed_at, range)) {
      stats.items_closed += 1;
      if (item.kind === "change_request" && item.state === "closed") stats.change_requests_closed += 1;
    }
    if (item.kind === "change_request" && valueInRange(item.merged_at, range)) {
      stats.change_requests_merged += 1;
      const actor = actors ? recordActor(actors, itemActorKey, item.author) : null;
      if (actor) actor.change_requests_merged += 1;
    }
  }

  for (const activity of activities) {
    if (!valueInRange(activity.occurred_at, range)) continue;
    stats.activities += 1;
    inc(stats.by_activity_kind, activity.kind);
    inc(stats.by_activity_action, activity.action);
    // Key on refOf(source_id, external_id) — the activity `id` is no longer an
    // emitted field (dropped in 4.0.0), but it equalled exactly this.
    const actor = actors
      ? recordActor(
          actors,
          actorKeys?.get(refOf(activity.source_id, activity.external_id)) ?? null,
          activity.actor,
          activityActorProfileUrl(source, activity),
        )
      : null;
    if (actor) actor.activities += 1;

    if (isCommitActivity(activity)) {
      stats.commits += 1;
      if (actor) actor.commits += 1;
    }
    if (isPushActivity(activity)) stats.pushes += 1;
    if (isCommentActivity(activity)) stats.comments += 1;
    if (isReviewActivity(activity)) stats.reviews += 1;
    if (isApprovalActivity(activity)) stats.approvals += 1;
  }

  for (const edge of edges) {
    if (!edgeTouchesRange(edge, byId, range)) continue;
    inc(stats.by_edge_type, edge.type);
    inc(stats.by_edge_lifecycle, edge.lifecycle ?? "other");
    if (edge.lifecycle === "declared") stats.edge_declared += 1;
    else if (edge.lifecycle === "fulfilled") stats.edge_fulfilled += 1;
    else if (edge.lifecycle === "broken") stats.edge_broken += 1;
  }

  stats.activity_score = repoActivityScore(stats);
  return stats;
}

function buildRepoMetricWindow(kind: RepoMetricWindowDTO["kind"], range: TimeRangeDTO): RepoMetricWindowDTO {
  return { kind, basis: "repo_activity", from: range.from, to: range.to, bucket: repoMetricBucket(range) };
}

function buildRepoMetrics(
  items: ItemDTO[],
  edges: EdgeDTO[],
  activities: ActivityDTO[],
  window: RepoMetricWindowDTO,
  sourcesById: ReadonlyMap<string, ProviderLinkSource>,
  actorKeys: Map<string, string | null>,
  identityMatchers: IdentityMatcher[],
  actorExcludes: RegExp[],
  timezone: string,
  // When provided (the /api/range path, where `activities` is range-bounded),
  // data_quality coverage is read from these all-time bounds instead of the
  // windowed `activities`, keyed by repoKey(source_id, project_path). The static
  // path passes the full activity set and omits this, computing coverage inline.
  coverageBounds?: ReadonlyMap<string, { observed_since: string | null; last_activity_at: string | null }>,
  // Configured repo keys (repoKey form). When provided, a repo is emitted only
  // if it is configured OR carries live items; an activity/edge-only repo that
  // is no longer configured is dropped. Absent leaves every repo (historical).
  configuredRepos?: ReadonlySet<string>,
): RepoMetricDTO[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const repoItems = new Map<string, ItemDTO[]>();
  const repoActivities = new Map<string, ActivityDTO[]>();
  const repoEdges = new Map<string, EdgeDTO[]>();
  const repoIdentity = new Map<string, { source_id: string; project_path: string | null }>();

  const ensureRepo = (source_id: string, project_path: string | null): string => {
    const key = repoKey(source_id, project_path);
    if (!repoIdentity.has(key)) repoIdentity.set(key, { source_id, project_path });
    return key;
  };

  for (const item of items) {
    const key = ensureRepo(item.source_id, item.project_path);
    const list = repoItems.get(key) ?? [];
    list.push(item);
    repoItems.set(key, list);
  }

  for (const activity of activities) {
    const key = ensureRepo(activity.source_id, activity.project_path);
    const list = repoActivities.get(key) ?? [];
    list.push(activity);
    repoActivities.set(key, list);
  }

  for (const edge of edges) {
    const keys = new Set<string>();
    for (const endpoint of edgeEndpointItems(edge, byId)) keys.add(ensureRepo(endpoint.source_id, endpoint.project_path));
    for (const key of keys) {
      const list = repoEdges.get(key) ?? [];
      list.push(edge);
      repoEdges.set(key, list);
    }
  }

  const range = rangeMs(window);
  const bars = bucketRanges(window, window.bucket, timezone);
  const barsMs = bars.map(rangeMs);
  return [...repoIdentity.entries()]
    // Drop a repo only when a configured set is supplied AND the repo is neither
    // configured nor item-bearing (repoItems holds repos with ≥1 live item).
    // This clears repos removed from config that survive only via activity/edge
    // rows, while keeping configured repos and any repo whose items still show.
    .filter(([key]) => !configuredRepos || configuredRepos.has(key) || repoItems.has(key))
    .map(([key, identity]) => {
      const itemsForRepo = repoItems.get(key) ?? [];
      const activitiesForRepo = repoActivities.get(key) ?? [];
      const edgesForRepo = repoEdges.get(key) ?? [];
      const actors = new Map<string, ActorAccumulator>();
      const source = sourcesById.get(identity.source_id);
      const totals = computeRepoMetricStats(itemsForRepo, edgesForRepo, activitiesForRepo, byId, range, actors, actorKeys, source);
      const actorRows = topActors(excludeBots(applyIdentities(actors, identityMatchers, identity.source_id), actorExcludes), source);
      const barRows = rowsByBar({ items: itemsForRepo, edges: edgesForRepo, activities: activitiesForRepo }, byId, barsMs);
      const series = barRows.map((rows, index) => ({
        bucket_start: bars[index]!.from,
        bucket_end: bars[index]!.to,
        stats: computeRepoMetricStats(rows.items, rows.edges, rows.activities, byId, barsMs[index]!),
      }));
      // Coverage (observed_since / last_activity_at) is an ALL-TIME bound. On the
      // range path `activitiesForRepo` is range-bounded, so coverage must come
      // from the supplied all-time bounds; otherwise it is computed inline from
      // the full activity set (static path).
      let observedSince: string | null;
      let lastActivityAt: string | null;
      if (coverageBounds) {
        const bounds = coverageBounds.get(key);
        observedSince = bounds?.observed_since ?? null;
        lastActivityAt = bounds?.last_activity_at ?? null;
      } else {
        observedSince = repoActivityObservedSince(activitiesForRepo);
        lastActivityAt = repoActivityObservedUntil(activitiesForRepo);
      }
      const notes: string[] = [];
      if (observedSince === null) {
        notes.push("No activity rows observed for this repo; commit, push, comment, and review metrics may be incomplete.");
      }
      if (identity.project_path === null) notes.push("Project path is missing, so this row groups provider data without repo display metadata.");
      return {
        source_id: identity.source_id,
        project_path: identity.project_path,
        repo_url: sourcesById.has(identity.source_id)
          ? providerRepoUrl(sourcesById.get(identity.source_id)!, identity.project_path)
          : null,
        window,
        totals,
        series,
        ...(actorRows.length ? { top_actors: actorRows } : {}),
        data_quality: {
          activity_available: observedSince !== null,
          observed_since: observedSince,
          last_activity_at: lastActivityAt,
          notes,
        },
      };
    })
    .sort(repoSort);
}

function buildAggregates(items: ItemDTO[], edges: EdgeDTO[], generatedAt: string): AggregateDTO[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const graphBaseEdges = noMentions(edges);
  const aggregates: AggregateDTO[] = [
    {
      scope: "global",
      window: aggregateWindow("full", "full_contract", null, null, null),
      stats: computeItemEdgeStats(items, edges),
    },
    {
      scope: "boardWindow",
      window: aggregateWindow("full", "item_updated_at", null, null, null),
      stats: computeItemEdgeStats(items, boardWindowEdges(items, edges)),
    },
    {
      scope: "graphWindow",
      window: aggregateWindow("full", "edge_endpoint_updated_at", null, null, "no_mentions"),
      stats: computeGraphStats(graphBaseEdges, byId),
    },
  ];

  for (const days of ACTIVE_WINDOW_DAYS) {
    const since = cutoffIso(days, generatedAt);
    const boardItems = items.filter((item) => itemActiveSince(item, since));
    aggregates.push({
      scope: "boardWindow",
      window: aggregateWindow("active_since", "item_updated_at", since, days, null),
      stats: computeItemEdgeStats(boardItems, boardWindowEdges(boardItems, edges)),
    });

    const graphEdges = graphWindowEdges(graphBaseEdges, byId, since);
    aggregates.push({
      scope: "graphWindow",
      window: aggregateWindow("active_since", "edge_endpoint_updated_at", since, days, "no_mentions"),
      stats: computeGraphStats(graphEdges, byId),
    });
  }

  return aggregates;
}

// How many trackers one projection pins, newest `updated_at` first (ties by
// id). A guard on payload size, not an expected limit.
export const PROGRAM_TRACKER_PIN_LIMIT = 100;

// Program tracker pin (4.8.0). The Board lists an open program tracker whatever
// the window, so both projections always emit one (window reason
// `program_tracker`) with the edges its progress is read from: its `parent`
// edges and the `blocks` edges whose two endpoints are both children of pinned
// trackers. The children then arrive as ordinary `edge_endpoint` rows.
//
// A pinned tracker is an OPEN item that carries TRACKING_LABEL and has at least
// one live outgoing `parent` edge. The label is required because the pin puts
// rows into every window and every range response: what it selects must not be
// selectable by any issue author, and a phase table alone is issue text. The
// pin is also capped (PROGRAM_TRACKER_PIN_LIMIT). Computed from the rows the
// projection already holds; a closed tracker is not pinned.
function programTrackerPin(items: ItemDTO[], edges: EdgeDTO[]): { trackerIds: Set<string>; edges: Set<EdgeDTO> } {
  const parentIds = new Set(edges.filter((edge) => edge.type === "parent").map((edge) => edge.from));
  const trackerIds = new Set(
    items
      .filter((item) => item.state === "open" && parentIds.has(item.id) && item.labels.some((label) => label.name === TRACKING_LABEL))
      .sort((a, b) => compareTimestampDesc(a.updated_at, b.updated_at) || a.id.localeCompare(b.id))
      .slice(0, PROGRAM_TRACKER_PIN_LIMIT)
      .map((item) => item.id),
  );
  if (trackerIds.size === 0) return { trackerIds, edges: new Set() };
  const childIds = new Set(edges.filter((edge) => edge.type === "parent" && trackerIds.has(edge.from)).map((edge) => edge.to));
  return {
    trackerIds,
    edges: new Set(
      edges.filter((edge) =>
        edge.type === "parent"
          ? trackerIds.has(edge.from)
          : edge.type === "blocks" && childIds.has(edge.from) && childIds.has(edge.to),
      ),
    ),
  };
}

function buildWindowedProjection(
  items: ItemDTO[],
  edges: EdgeDTO[],
  generatedAt: string,
): { items: ItemDTO[]; edges: EdgeDTO[]; itemWindow: ItemWindowDTO } {
  const since = cutoffIso(CONTRACT_ITEM_WINDOW_DAYS, generatedAt);
  const primaryIds = new Set(items.filter((item) => itemActiveSince(item, since)).map((item) => item.id));
  const pin = programTrackerPin(items, edges);
  const selectedEdges = edges.filter((edge) => primaryIds.has(edge.from) || primaryIds.has(edge.to) || pin.edges.has(edge));

  const endpointIds = new Set<string>();
  for (const edge of selectedEdges) {
    endpointIds.add(edge.from);
    endpointIds.add(edge.to);
  }

  const emittedIds = new Set([...primaryIds, ...endpointIds]);
  const windowedItems = items
    .filter((item) => emittedIds.has(item.id))
    .map((item) => {
      const reasons: ItemWindowReason[] = [];
      if (primaryIds.has(item.id)) reasons.push("primary");
      if (endpointIds.has(item.id)) reasons.push("edge_endpoint");
      if (pin.trackerIds.has(item.id)) reasons.push("program_tracker");
      return { ...item, window_reasons: reasons };
    });

  const edgeEndpointItems = windowedItems.filter((item) => !primaryIds.has(item.id) && endpointIds.has(item.id)).length;
  return {
    items: windowedItems,
    edges: selectedEdges,
    itemWindow: {
      scope: "boardWindow",
      window: aggregateWindow("active_since", "item_updated_at", since, CONTRACT_ITEM_WINDOW_DAYS, null),
      primary_items: primaryIds.size,
      edge_endpoint_items: edgeEndpointItems,
      activity_target_items: 0,
      total_items: items.length,
      truncated: windowedItems.length < items.length,
    },
  };
}

// The unwindowed projection: every live item and edge, no 90-day board cutoff.
// Used only for "itemWindow: full" consumers (review-candidates discovery), so
// the shipped UI contract keeps its windowed payload. Items carry no
// window_reasons — consumers treat a missing value as "primary".
function fullItemProjection(
  items: ItemDTO[],
  edges: EdgeDTO[],
): { items: ItemDTO[]; edges: EdgeDTO[]; itemWindow: ItemWindowDTO } {
  return {
    items,
    edges,
    itemWindow: {
      scope: "boardWindow",
      window: aggregateWindow("full", "full_contract", null, null, null),
      primary_items: items.length,
      edge_endpoint_items: 0,
      activity_target_items: 0,
      total_items: items.length,
      truncated: false,
    },
  };
}

// The item ref a commit row names as its change request, or null. `details` is
// an open object, so anything but a string ref is treated as no link.
function commitChangeRequestRef(activity: ActivityDTO): string | null {
  const link = activity.details?.change_request as { ref?: unknown } | null | undefined;
  return typeof link?.ref === "string" && link.ref.length > 0 ? link.ref : null;
}

function edgeKey(edge: EdgeDTO): string {
  return JSON.stringify([edge.type, edge.from, edge.to]);
}

function buildRangeProjection(
  items: ItemDTO[],
  edges: EdgeDTO[],
  activities: ActivityDTO[],
  range: TimeRangeDTO,
): { items: ItemDTO[]; edges: EdgeDTO[]; activities: ActivityDTO[]; itemWindow: ItemWindowDTO } {
  const byId = new Map(items.map((item) => [item.id, item]));
  const primaryIds = new Set(items.filter((item) => itemUpdatedInRange(item, range)).map((item) => item.id));
  const boardEdges = edges.filter((edge) => primaryIds.has(edge.from) || primaryIds.has(edge.to));
  const graphEdges = edges.filter((edge) => {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    return (from ? itemUpdatedInRange(from, range) : false) || (to ? itemUpdatedInRange(to, range) : false);
  });

  const pin = programTrackerPin(items, edges);
  const selectedByKey = new Map<string, EdgeDTO>();
  for (const edge of [...boardEdges, ...graphEdges, ...pin.edges]) selectedByKey.set(edgeKey(edge), edge);
  const selectedEdges = [...selectedByKey.values()];
  const rangedActivities = activities.filter((activity) => activityOccurredInRange(activity, range));

  const endpointIds = new Set<string>();
  for (const edge of selectedEdges) {
    endpointIds.add(edge.from);
    endpointIds.add(edge.to);
  }
  // Items an in-range activity points at, emitted as support rows even when
  // their own updated_at is outside the range: the item any row names as its
  // target (a review's change request, a comment's issue, a transition's item;
  // 4.9.1, which widened it from reviews alone), and the change request a
  // commit belongs to (`details.change_request`, 4.8.2). The row's consumer
  // shows that item's title and state beside it.
  const activityTargetIds = new Set<string>();
  for (const activity of rangedActivities) {
    for (const ref of [activity.target_ref, activity.kind === "commit" ? commitChangeRequestRef(activity) : null]) {
      if (ref && byId.has(ref)) activityTargetIds.add(ref);
    }
  }

  const emittedIds = new Set([...primaryIds, ...endpointIds, ...activityTargetIds]);
  const windowedItems = items
    .filter((item) => emittedIds.has(item.id))
    .map((item) => {
      const reasons: ItemWindowReason[] = [];
      if (primaryIds.has(item.id)) reasons.push("primary");
      if (endpointIds.has(item.id)) reasons.push("edge_endpoint");
      if (activityTargetIds.has(item.id)) reasons.push("activity_target");
      if (pin.trackerIds.has(item.id)) reasons.push("program_tracker");
      return { ...item, window_reasons: reasons };
    });

  const edgeEndpointItems = windowedItems.filter((item) => !primaryIds.has(item.id) && endpointIds.has(item.id)).length;
  const activityTargetItems = windowedItems.filter((item) => !primaryIds.has(item.id) && activityTargetIds.has(item.id)).length;
  return {
    items: windowedItems,
    edges: selectedEdges,
    activities: rangedActivities,
    itemWindow: {
      scope: "boardWindow",
      window: aggregateWindow("active_since", "item_updated_at", range.from, null, null),
      primary_items: primaryIds.size,
      edge_endpoint_items: edgeEndpointItems,
      activity_target_items: activityTargetItems,
      total_items: items.length,
      truncated: windowedItems.length < items.length,
    },
  };
}

export interface BuildInput {
  sources: SourceRow[];
  items: ItemRow[];
  labels: LabelRow[];
  edges: EdgeRow[];
  activities?: ActivityRow[];
  reviewThreads?: ReviewThreadRow[];
  // Per-commit file lists for the commits in the emitted activity window (the
  // store's "ok" rows). When provided — even empty — the envelope carries
  // `commit_file_stats`; absent leaves the key out, which is how a consumer
  // tells "this producer collects no files" from "nothing was collected yet".
  // The callers decide which it is (commitFilesForProjection in emit.ts).
  commitFiles?: CommitFilesRow[];
  generatedAt: string;
  // Config-derived display colors (NOT stored in the DB). Threaded in by the
  // emit CLI, which reads config; buildContract stays a pure mapping of its
  // inputs. Both default to empty, so existing callers/tests are unaffected.
  sourceColors?: Record<string, string>; // source_id -> hex
  repoColors?: RepoDTO[]; // sparse: only repos with a configured color
  // Config-declared identity aliases (NOT stored in the DB). Collapse a person's
  // separate actor identities (e.g. a GitLab username vs their commit email) into
  // one top_actors row. An identity may be scoped to specific source_ids; empty
  // / absent leaves automatic keying untouched and keeps identities global.
  identities?: IdentityConfig[];
  // Config-declared actor exclusions (NOT stored in the DB). Drop CI/dependency
  // bots from top_actors; combines with the built-in [bot] / service-account
  // auto-detector. Excluded actors still count in totals.
  excludeActors?: string[];
  // Config-declared IANA timezone for calendar-day bucketing (NOT stored in the
  // DB). Emitted onto the envelope for consumers; "UTC" when unset.
  timezone?: string;
  // Item-window mode for the emitted `items`/`edges`. "default" applies the
  // 90-day board window (the shipped UI contract). "full" emits every live item
  // unwindowed — for in-process consumers like review-candidates discovery that
  // must see EVERY change_request (e.g. an old PR with a lingering unresolved
  // thread that has aged out of the board window). Defaults to "default", so
  // existing callers/tests are unaffected.
  itemWindow?: "default" | "full";
  // Config-declared repos (source_id + project_path), NOT stored in the DB.
  // When provided, the repo lists drop any repo that is neither configured nor
  // item-bearing — so a repo removed from config that lingers only via
  // never-tombstoned activity rows stops showing. Absent leaves every repo
  // present in the data (the historical behavior), so existing callers/tests
  // are unaffected.
  configuredRepos?: ReadonlyArray<{ source_id: string; project_path: string }>;
}

// Map each activity DTO id to its persisted canonical actor key. Kept off the
// emitted ActivityDTO (the contract's actor identity surface is repo_metrics'
// top_actors); repo-metric aggregation reads it through this side map.
function activityActorKeyMap(rows: ActivityRow[] | undefined): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const row of rows ?? []) map.set(refOf(row.source_id, row.external_id), row.actor_key);
  return map;
}

// Pre-compute per-day / per-kind activity counts over the FULL activity set
// (not the windowed emit), bucketed by the contract timezone's calendar day and
// anchored to `generatedAt`. Sparse: only days with at least one event appear.
// Totals reconcile with the full canonical activity set, so the Activity
// Overview renders identical numbers once the emitted `activities[]` is windowed.
function buildActivityDaily(activities: ActivityDTO[], generatedAt: string, timezone: string): ActivityDailyDTO {
  const toDate = zonedDateOnly(Date.parse(generatedAt), timezone);
  const byDay = new Map<string, { count: number; by_kind: Record<string, number> }>();
  const by_kind: Record<string, number> = {};
  let total = 0;
  let from = toDate;
  for (const activity of activities) {
    const ms = timestampMs(activity.occurred_at);
    if (ms === null) continue;
    const day = zonedDateOnly(ms, timezone);
    let bucket = byDay.get(day);
    if (!bucket) {
      bucket = { count: 0, by_kind: {} };
      byDay.set(day, bucket);
    }
    bucket.count += 1;
    inc(bucket.by_kind, activity.kind);
    inc(by_kind, activity.kind);
    total += 1;
    if (day < from) from = day; // YYYY-MM-DD string order == calendar order
  }
  const days = [...byDay.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, b]) => ({ date, count: b.count, by_kind: b.by_kind }));
  return { timezone, from, to: toDate, total, by_kind, days };
}

// Build the actor directory over the activity rows actually emitted.
//
// top_actors resolves identities from the DB-stored `actor_key`, which never
// reaches ActivityDTO — so a consumer ranking the raw feed could not apply the
// same merge, and rendered one person as several rows with CI accounts among
// them. This publishes that resolution against the only key a feed consumer
// holds: the raw `actor` display string.
//
// It reuses the SAME pieces top_actors does — the stored actor_key as the
// grouping, resolveIdentity for the config merge, chooseDisplayName for the
// label, isAutoBot/isExcludedActor for the bot verdict — so the two surfaces
// cannot drift into disagreeing about who someone is. In particular the
// grouping is the actor_key, not the display string, so the common case of one
// person whose commits carry two spellings of their name merges here with NO
// config at all: both rows already share an `email:<hash>` key.
//
// Every identity is addressable by a real display string: recordActor is only
// ever called with a non-empty trimmed actor, so chooseDisplayName's opaque-key
// fallback is unreachable on this path and no name here is ever a bare
// `email:<hash>` / `provider-user:` key.
function buildActorDirectory(
  activities: ActivityDTO[],
  actorKeys: Map<string, string | null>,
  matchers: IdentityMatcher[],
  excludes: RegExp[],
): ActorDirectoryDTO {
  // One accumulator per stored actor_key, plus the source ids it was seen on
  // (a source-scoped config identity only claims actors from its own sources).
  const accs = new Map<string, ActorAccumulator>();
  const sourceIds = new Map<string, Set<string>>();
  // Keys seen with a real stored actor_key, and keys that exist ONLY because a
  // row had none. `actor_key` was added as a nullable column that backfills on
  // the next upsert, so a store keeps rows without one for commits never
  // refetched — see the fold below for why the difference matters.
  const storedKeys = new Set<string>();
  const derivedKeys = new Set<string>();
  for (const a of activities) {
    const actor = a.actor?.trim();
    if (!actor) continue;
    const stored = actorKeys.get(refOf(a.source_id, a.external_id)) ?? null;
    // An emitted row whose stored key is missing (a pre-backfill row, or a
    // payload assembled outside the store) still deserves a row: fall back to
    // the name key the producer would have derived for it.
    const key = stored ?? deriveActorKey({ sourceId: a.source_id, name: actor });
    if (!key) continue;
    (stored ? storedKeys : derivedKeys).add(key);
    recordActor(accs, key, actor);
    let seen = sourceIds.get(key);
    if (!seen) sourceIds.set(key, (seen = new Set()));
    seen.add(a.source_id);
  }

  // Collapse the config identities, then decide each group’s label and verdict.
  const merged = new Map<string, { acc: ActorAccumulator; bot: boolean; claimKey: string | null }>();
  for (const [key, acc] of accs) {
    const observedSources = sourceIds.get(key) ?? new Set<string>();
    // resolveIdentity scopes per source, and one actor_key may appear on
    // several; first source that claims it wins, matching top_actors, which
    // evaluates the same matcher list one source at a time.
    let claim: IdentityMatcher | null = null;
    for (const sourceId of observedSources) {
      claim = resolveIdentity(acc, matchers, sourceId);
      if (claim) break;
    }
    const bot = isAutoBot(key) || isExcludedActor(acc, excludes);
    const target = claim ? claim.key : key;
    let entry = merged.get(target);
    if (!entry) {
      const next = actorAccumulator(target);
      if (claim) next.canonicalName = claim.name;
      merged.set(target, (entry = { acc: next, bot, claimKey: claim ? claim.key : null }));
    } else {
      // A config identity is a declared HUMAN, so one bot-looking facet does
      // not make the person a bot; a group is a bot only when all of it is.
      entry.bot = entry.bot && bot;
    }
    for (const [name, count] of acc.names) entry.acc.names.set(name, (entry.acc.names.get(name) ?? 0) + count);
  }

  const groups = [...merged.values()].map(({ acc, bot, claimKey }) => {
    const { displayName, aliases } = chooseDisplayName(acc);
    // `displayName` may be a config-declared name that no activity carries, so
    // it is deliberately part of the addressable set and not only the label.
    return { name: displayName, actors: new Set([displayName, ...aliases]), bot, claimKey };
  });

  // A raw actor string resolves to at most ONE identity, because that string is
  // the only key a feed consumer holds. Grouping is the stored actor_key, and
  // two keys can surface the same string, so that does not come for free.
  //
  // Nothing here tries to guess that two keys are one person. Two attempts at it
  // were reverted, and both failed the same way: a shared display string is NOT
  // evidence of identity. It is ambiguous between one account seen twice and a
  // string several people happen to use — a build account, `root`, `Ubuntu`, a
  // default git author name — and no local rule separates them. Joining on any
  // shared string collapsed four declared people who each committed once as
  // `root` into one row; requiring nested name sets instead still swallowed an
  // undeclared person whose only observed name was the one they shared, and let
  // a service account absorb a human who had committed from the same host.
  // Misattributing one person’s commits to another is the worst outcome
  // available here, so the rule is: join only what the producer already KNOWS is
  // one identity (the stored key, and the config identity map above), and
  // attribute a contested string to nobody.
  //
  // The cost is under-merging: a person whose facets the config does not join
  // shows up once per facet, and a contested string ranks on its own. That is
  // visible in the UI and fixable by the operator through `identities[]`, which
  // is what that map is for. The previous behaviour was invisible and not
  // fixable by anyone.
  const entries = [...merged.entries()].map(([key, { acc, bot, claimKey }]) => {
    const { displayName, aliases } = chooseDisplayName(acc);
    // `displayName` may be a config-declared name that no activity carries, so
    // it is deliberately part of the addressable set and not only the label.
    return {
      name: displayName,
      actors: new Set([displayName, ...aliases]),
      bot,
      declared: claimKey !== null,
      // Only a group the config did not claim, whose key exists purely because
      // its rows carried no stored one, is a candidate to fold below.
      keyless: claimKey === null && derivedKeys.has(key) && !storedKeys.has(key),
    };
  });

  // The one join that is not a guess. A keyless group has no identity evidence
  // of its own — it exists because rows predating the actor_key backfill have
  // nothing to group by — so folding it into the single stored identity that
  // carries the same display string adds no claim that two identities are one.
  // It only stops a service account's unmigrated rows from sitting beside their
  // migrated twin as a second, unflagged entry, which is how a CI account ends
  // up ranked as a person. If several stored identities carry that string, the
  // string is contested and the sweep below settles it; nothing is folded.
  const storedByActor = new Map<string, number[]>();
  entries.forEach((entry, i) => {
    if (entry.keyless) return;
    for (const actor of entry.actors) {
      let seen = storedByActor.get(actor);
      if (!seen) storedByActor.set(actor, (seen = []));
      seen.push(i);
    }
  });
  const folded = new Set<number>();
  entries.forEach((entry, i) => {
    if (!entry.keyless) return;
    const targets = new Set<number>();
    for (const actor of entry.actors) for (const owner of storedByActor.get(actor) ?? []) targets.add(owner);
    if (targets.size !== 1) return;
    const target = entries[[...targets][0]!]!;
    for (const actor of entry.actors) target.actors.add(actor);
    // A marker on either side settles the account: the keyless facet is the same
    // account, and isAutoBot cannot read the derived `name:` key it landed under.
    target.bot = target.bot || entry.bot;
    folded.add(i);
  });
  for (const i of [...folded].sort((a, b) => b - a)) entries.splice(i, 1);

  // A string held by more than one identity cannot be attributed. The single
  // exception is a string that is exactly one DECLARED identity’s name: naming
  // that person is an explicit operator statement, and it outranks another
  // account merely being observed under the same string.
  const holders = new Map<string, number[]>();
  entries.forEach((entry, i) => {
    for (const actor of entry.actors) {
      let seen = holders.get(actor);
      if (!seen) holders.set(actor, (seen = []));
      seen.push(i);
    }
  });
  for (const [actor, owners] of holders) {
    if (owners.length < 2) continue;
    const declaredBy = owners.filter((i) => entries[i]!.declared && entries[i]!.name === actor);
    const keep = declaredBy.length === 1 ? declaredBy[0] : null;
    for (const i of owners) if (i !== keep) entries[i]!.actors.delete(actor);
  }

  const identities = entries
    // An identity whose every string was contested has nothing a consumer could
    // address it by, so it is not published and its rows rank raw.
    .filter((entry) => entry.actors.size > 0)
    .map((entry) => ({
      name: entry.actors.has(entry.name) ? entry.name : [...entry.actors].sort(compareName)[0]!,
      actors: [...entry.actors].sort(compareName),
      bot: entry.bot,
    }))
    .sort((a, b) => compareName(a.name, b.name));
  return { identities };
}
export function buildContract(input: BuildInput): ContractEnvelope {
  const mapped = mapRows(input);
  const sourcesById = sourceLinkMap(input.sources);
  const windowed =
    input.itemWindow === "full"
      ? fullItemProjection(mapped.items, mapped.edges)
      : buildWindowedProjection(mapped.items, mapped.edges, input.generatedAt);
  const actorKeys = activityActorKeyMap(input.activities);
  const identityMatchers = buildIdentityMatchers(input.identities);
  const actorExcludes = compileActorExcludes(input.excludeActors);
  const repoMetricRange = {
    from: cutoffIso(CONTRACT_ITEM_WINDOW_DAYS, input.generatedAt),
    to: input.generatedAt,
  };
  const repoMetricWindow = buildRepoMetricWindow("active_since", repoMetricRange);
  const timezone = input.timezone ?? "UTC";
  // activity_daily is computed over the FULL activity set; the emitted activities[]
  // is then windowed to the trailing 30 days. repo_metrics still reads the full
  // mapped.activities (its own window/observed_since logic), so only the emitted
  // row collection narrows.
  const activityDaily = buildActivityDaily(mapped.activities, input.generatedAt, timezone);
  const activityWindowSince = cutoffIso(CONTRACT_ACTIVITY_WINDOW_DAYS, input.generatedAt);
  const windowedActivities = mapped.activities.filter((a) => timestampAtOrAfter(a.occurred_at, activityWindowSince));
  const configuredRepoKeys = configuredRepoKeySet(input.configuredRepos);
  return {
    contract_version: CONTRACT_VERSION,
    generated_at: input.generatedAt,
    generator: GENERATOR,
    timezone,
    sources: mapped.sources,
    items: windowed.items,
    edges: windowed.edges,
    activities: windowedActivities,
    review_threads: reviewThreadsForItems(mapped.reviewThreads, windowed.items),
    activity_daily: activityDaily,
    actor_directory: buildActorDirectory(windowedActivities, actorKeys, identityMatchers, actorExcludes),
    ...(input.commitFiles ? { commit_file_stats: buildCommitFileStats(windowedActivities, actorKeys, input.commitFiles) } : {}),
    repos: mapped.repos,
    aggregates: buildAggregates(mapped.items, mapped.edges, input.generatedAt),
    item_window: windowed.itemWindow,
    repo_stats: buildRepoStats(mapped.items),
    repo_metrics: buildRepoMetrics(mapped.items, mapped.edges, mapped.activities, repoMetricWindow, sourcesById, actorKeys, identityMatchers, actorExcludes, timezone, undefined, configuredRepoKeys),
  };
}

export function mapRows(input: BuildInput): {
  sources: SourceDTO[];
  items: ItemDTO[];
  edges: EdgeDTO[];
  activities: ActivityDTO[];
  reviewThreads: ReviewThreadDTO[];
  repos: RepoDTO[];
} {
  const labelsByItem = new Map<number, LabelRow[]>();
  for (const l of input.labels) {
    const arr = labelsByItem.get(l.item_id) ?? [];
    arr.push(l);
    labelsByItem.set(l.item_id, arr);
  }
  const sourceColors = input.sourceColors ?? {};
  // Config-as-source-of-truth gate, computed at emit time and never stored (like
  // colors/identities). When a configured set is threaded in (every product /
  // agent path passes one via buildContractEnvelope / buildRangeContract), the
  // projection surfaces ONLY configured sources/repos: a source or project removed
  // from config drops from every contract surface while its store rows stay
  // untouched — see docs/DESIGN.md "Removal semantics". Absent config set leaves
  // the data unfiltered (the historical behavior for callers/tests that pass none).
  const configuredRepoKeys = configuredRepoKeySet(input.configuredRepos);
  const configuredSourceIds = configuredSourceIdSet(input.configuredRepos);
  const repoAllowed = (sourceId: string, projectPath: string | null): boolean =>
    !configuredRepoKeys || configuredRepoKeys.has(repoKey(sourceId, projectPath));

  const mappedItems = input.items.map((it) => toItemDTO(it, labelsByItem.get(it.item_id) ?? []));
  const items = configuredRepoKeys ? mappedItems.filter((it) => repoAllowed(it.source_id, it.project_path)) : mappedItems;
  // Ids of LOADED items the gate drops, so an edge touching a de-configured repo
  // drops too. Edges whose endpoints are not loaded at all (cross-window, or a
  // tombstoned item within a CONFIGURED source) are left to the projection logic
  // exactly as before — we only remove edges that touch a known de-configured item.
  const droppedItemIds = configuredRepoKeys
    ? new Set(mappedItems.filter((it) => !repoAllowed(it.source_id, it.project_path)).map((it) => it.id))
    : null;
  // Gate edges by the configured SOURCE set first: an edge endpoint can belong to
  // a de-configured source whose item is not loaded at all (a tombstoned or
  // untracked endpoint the edge model allows), which droppedItemIds — built only
  // from LOADED items — cannot catch. Without this, edges[] and the graph
  // aggregates would still expose a source already gated out of sources[]/items[]
  // (#430).
  const sourceGatedEdges = configuredSourceIds
    ? input.edges.filter((e) => configuredSourceIds.has(e.from_source_id) && configuredSourceIds.has(e.to_source_id))
    : input.edges;
  const mappedEdges = sourceGatedEdges.map(toEdgeDTO);
  const edges = droppedItemIds ? mappedEdges.filter((e) => !droppedItemIds.has(e.from) && !droppedItemIds.has(e.to)) : mappedEdges;

  const mappedActivities = (input.activities ?? []).map(toActivityDTO);
  const activities = resolveActivityTargets(
    sortActivitiesByInstantDesc(
      configuredRepoKeys ? mappedActivities.filter((a) => repoAllowed(a.source_id, a.project_path)) : mappedActivities,
    ),
    items,
  );

  const mappedSources = input.sources.map((s) => toSourceDTO(s, sourceColors));
  const sources = configuredSourceIds ? mappedSources.filter((s) => configuredSourceIds.has(s.source_id)) : mappedSources;

  return {
    sources,
    activities,
    // Review threads target items; reviewThreadsForItems() downstream keeps only
    // threads whose target item survived, so the item gate covers them too.
    reviewThreads: (input.reviewThreads ?? []).map(toReviewThreadDTO),
    repos: (input.repoColors ?? [])
      .filter((r) => repoAllowed(r.source_id, r.project_path))
      .map((r) => ({ source_id: r.source_id, project_path: r.project_path, color: r.color })),
    items,
    edges,
  };
}

// Fills `target_ref` and `title` on activity rows whose producer could not
// (4.9.1). A GitHub REST comment carries no node id for the issue or pull
// request it is on, so its row is stored with a repository and number only. The
// row's repository, kind and number find the live item, and the row carries
// that item's immutable ref. The number is only how the item is found: when the
// repository was renamed after the row was stored, or the item is not live, the
// lookup misses and the row keeps `null`. A number two live items share is
// left alone.
//
// A row with a target and no title of its own carries the target's title, the
// way review rows carry their pull request's.
function resolveActivityTargets(activities: ActivityDTO[], items: ItemDTO[]): ActivityDTO[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const byNumber = new Map<string, ItemDTO | null>();
  for (const item of items) {
    if (item.iid === null || !item.project_path) continue;
    const key = JSON.stringify([item.source_id, item.project_path, item.kind, item.iid]);
    byNumber.set(key, byNumber.has(key) ? null : item);
  }
  return activities.map((activity) => {
    let target = activity.target_ref ? byId.get(activity.target_ref) : undefined;
    let target_ref = activity.target_ref;
    if (
      !target_ref &&
      (activity.target_kind === "issue" || activity.target_kind === "change_request") &&
      activity.target_iid !== null &&
      activity.project_path
    ) {
      target = byNumber.get(JSON.stringify([activity.source_id, activity.project_path, activity.target_kind, activity.target_iid])) ?? undefined;
      if (target) target_ref = target.id;
    }
    const title = activity.title ?? target?.title ?? null;
    return target_ref === activity.target_ref && title === activity.title ? activity : { ...activity, target_ref, title };
  });
}

// All-time per-repo activity coverage bounds, supplied on the range path so
// data_quality.observed_since / last_activity_at / activity_available stay
// all-time even though the response activity list is range-bounded. Keyed by
// (source_id, project_path); shape-compatible with the Store's
// RepoActivityBoundsRow so the range handler can pass driver rows through.
export interface RepoActivityBounds {
  source_id: string;
  project_path: string | null;
  observed_since: string | null;
  last_activity_at: string | null;
}

export interface BuildRangeInput extends BuildInput {
  range: TimeRangeDTO;
  // Opt-in slimmer projection (`GET /api/range?view=`). Absent = the complete
  // range shape every existing client already consumes.
  view?: RangeViewDTO;
  // Optional all-time coverage bounds (see RepoActivityBounds). When present,
  // repo_metrics coverage uses these instead of the range-bounded activities.
  repoActivityBounds?: RepoActivityBounds[];
}

// The `commits` view: the commit rows plus only the items they name as their
// change request (what the Commits page resolves a row's PR/MR chip against),
// without their bodies, which only the Items detail reads. Every other activity
// kind, the edges, and the review threads are the bulk of a long range and are
// not read there, so they are not emitted. Aggregates are computed by the caller
// from the unprojected rows, so they still reconcile.
function commitsViewRows(ranged: { items: ItemDTO[]; activities: ActivityDTO[] }): { items: ItemDTO[]; activities: ActivityDTO[] } {
  const activities = ranged.activities.filter((activity) => activity.kind === "commit");
  const changeRequestRefs = new Set<string>();
  for (const activity of activities) {
    const ref = commitChangeRequestRef(activity);
    if (ref) changeRequestRefs.add(ref);
  }
  const items = ranged.items
    .filter((item) => changeRequestRefs.has(item.id))
    .map(({ body: _body, ...rest }) => rest);
  return { activities, items };
}

export function buildRangeContract(input: BuildRangeInput): ContractEnvelope {
  const mapped = mapRows(input);
  const sourcesById = sourceLinkMap(input.sources);
  const ranged = buildRangeProjection(mapped.items, mapped.edges, mapped.activities, input.range);
  const emitted = input.view === "commits" ? { ...commitsViewRows(ranged), edges: [] as EdgeDTO[] } : ranged;
  const actorKeys = activityActorKeyMap(input.activities);
  const identityMatchers = buildIdentityMatchers(input.identities);
  const actorExcludes = compileActorExcludes(input.excludeActors);
  const repoMetricWindow = buildRepoMetricWindow("time_range", input.range);
  const timezone = input.timezone ?? "UTC";
  // All-time coverage bounds keyed by repo, so repo_metrics coverage stays
  // all-time while the response activity list (and totals) stay range-bounded.
  const coverageBounds = input.repoActivityBounds
    ? new Map(
        input.repoActivityBounds.map((b) => [
          repoKey(b.source_id, b.project_path),
          { observed_since: b.observed_since, last_activity_at: b.last_activity_at },
        ]),
      )
    : undefined;
  const configuredRepoKeys = configuredRepoKeySet(input.configuredRepos);
  return {
    contract_version: CONTRACT_VERSION,
    generated_at: input.generatedAt,
    generator: GENERATOR,
    timezone,
    sources: mapped.sources,
    items: emitted.items,
    edges: emitted.edges,
    activities: emitted.activities,
    review_threads: input.view === "commits" ? [] : reviewThreadsForItems(mapped.reviewThreads, ranged.items),
    // activity_daily over the projected in-range activities (the SAME set emitted
    // as `activities`, so the Overview totals reconcile), so a client that loads a
    // windowed range AS its primary env still gets the Activity Overview / trend
    // instead of a blank panel.
    activity_daily: buildActivityDaily(ranged.activities, input.generatedAt, timezone),
    actor_directory: buildActorDirectory(ranged.activities, actorKeys, identityMatchers, actorExcludes),
    ...(input.commitFiles ? { commit_file_stats: buildCommitFileStats(ranged.activities, actorKeys, input.commitFiles) } : {}),
    repos: mapped.repos,
    // Board-wide aggregates over the FULL live set (the same call buildContract
    // makes) — small, but the UI gates them off for bounded range-query envs
    // unless a future aggregate can prove the same end boundary.
    aggregates: buildAggregates(mapped.items, mapped.edges, input.generatedAt),
    item_window: ranged.itemWindow,
    repo_stats: buildRepoStats(mapped.items),
    repo_metrics: buildRepoMetrics(mapped.items, mapped.edges, mapped.activities, repoMetricWindow, sourcesById, actorKeys, identityMatchers, actorExcludes, input.timezone ?? "UTC", coverageBounds, configuredRepoKeys),
    range_query: { kind: "time_range", timezone, from: input.range.from, to: input.range.to, ...(input.view ? { view: input.view } : {}) },
  };
}
