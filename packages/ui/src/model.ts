import { detailNavigation } from "./detail-navigation.ts";
import { timestampMs, timestampInRange, compareTimestampDesc } from "../../../shared/time.ts";
// Pure view-model helpers over the contract: filtering, edge resolution, and
// small stats. No React here — easy to reason about and reuse.

import type {
  ActivityDTO,
  ActivityDailyDTO,
  AggregateDTO,
  AggregateEdgeFilter,
  AggregateScope,
  ContractEnvelope,
  ItemDTO,
  EdgeDTO,
  RepoMetricDTO,
  RepoMetricSeriesPointDTO,
  ReviewThreadDTO,
  ReviewThreadsDTO,
  SourceDTO,
} from "@symphony-board/contract";
import { programChildName, type ProgramChildStatus, type ProgramRollup } from "./program.ts";
import { SPOTLIGHT_LANES as SPOTLIGHT_LANE_CONFIG, type SpotlightLaneConfig } from "./spotlight.config.ts";
import { zonedDateOnly, zonedDayAndHour, zonedWeekday, zonedHour, zonedDayStartIso, zonedDayEndIso, shiftDateOnly } from "./tz.ts";

// The board buckets calendar days in this IANA zone (from the contract's
// `timezone`, defaulting to UTC). Threaded through the time-range presets,
// range filtering, and the activity heatmap; "UTC" keeps the original behavior.
export const DEFAULT_TIMEZONE = "UTC";

// Board status columns — the item's own lifecycle, nothing derived from edges:
//   open   – open
//   closed – closed or merged
export type ItemStatus = "open" | "closed";
export const STATUS_ORDER: ItemStatus[] = ["open", "closed"];
export const STATUS_LABEL: Record<ItemStatus, string> = {
  open: "Open",
  closed: "Closed",
};
export const STATUS_DESC: Record<ItemStatus, string> = {
  open: "open",
  closed: "closed/merged",
};

// Spotlight: recency lanes independent of status, after the predecessor's second
// board view. Each lane collects EVERY matching item (by created_at, newest
// first). A lane ignores open/closed/merged unless its config narrows by state —
// so workflow-labeled issues stay visible even after they close. A `foldClosed`
// lane lists its open items first, so the view can fold the closed rest behind a
// count. A `program` lane also takes the pinned trackers (see
// itemIsPinnedTracker) its config matches, so an open tracker is listed whatever
// the date range; every other lane sees primary-window items only. The view
// (FullBoard) caps how many cards render and shows the true
// total; lanes therefore return the full sorted list here. The lane CONVENTIONS
// (which labels/kinds/states) live in `spotlight.config.ts`; here we compile each
// declarative entry into a predicate.
export interface SpotlightLane {
  key: string;
  label: string;
  hint: string;
  lead: boolean;
  foldClosed: boolean;
  program: boolean;
  pick: (i: ItemDTO) => boolean;
}
const hasLabel = (i: ItemDTO, name: string) => i.labels.some((l) => l.name === name);
function compileLane(c: SpotlightLaneConfig): SpotlightLane {
  return {
    key: c.key,
    label: c.label,
    hint: c.hint,
    lead: c.lead === true,
    foldClosed: c.foldClosed === true,
    program: c.program === true,
    pick: (i) =>
      (c.kind === undefined || i.kind === c.kind) &&
      (c.state === undefined || i.state === c.state) &&
      (c.anyLabel === undefined || c.anyLabel.some((name) => hasLabel(i, name))),
  };
}
export const SPOTLIGHT_LANES: SpotlightLane[] = SPOTLIGHT_LANE_CONFIG.map(compileLane);

export function spotlight(items: ItemDTO[], pinned: readonly ItemDTO[] = []): Array<{ lane: SpotlightLane; items: ItemDTO[] }> {
  const recent = (a: ItemDTO, b: ItemDTO) => (b.created_at ?? "").localeCompare(a.created_at ?? "");
  const openFirst = (a: ItemDTO, b: ItemDTO) => Number(b.state === "open") - Number(a.state === "open") || recent(a, b);
  return SPOTLIGHT_LANES.map((lane) => ({
    lane,
    items: (lane.program ? [...items, ...pinned] : items).filter(lane.pick).sort(lane.foldClosed ? openFirst : recent),
  }));
}

// A board column renders as a slim rail when:
//   • non-empty: only if the viewer explicitly collapsed it (a persisted choice);
//   • empty: by default (automatic) — UNLESS the viewer clicked the rail open to
//     peek inside. `peeked` is transient (a peek reverts on reload), so an empty
//     lane (e.g. Trackers on a board with no tracker) keeps reclaiming its width by
//     default while staying openable on demand.
// Routing on isEmpty — rather than OR-ing the two sets — keeps the regimes
// disjoint: a column collapsed while populated STAYS a rail even after it later
// empties. Kept here so FullBoard only renders the result and the policy stays in
// one tested place. The persisted `collapsed` set may still name columns that no
// longer exist (the retired `in_progress` / `trailing`); each column looks up
// only its own kind, so a stale entry is never read.
export function columnCollapsed(
  kind: string,
  isEmpty: boolean,
  collapsed: ReadonlySet<string>,
  peeked: ReadonlySet<string>,
): boolean {
  return isEmpty ? !peeked.has(kind) : collapsed.has(kind);
}

// A phone shows one board column at a time; this picks the one it opens on: the
// first column, in board order, that has items — so an empty leading lane
// (Trackers on a board with no tracker, a collapsed rail) never hides the
// populated columns. With nothing anywhere it falls back to Open.
export function initialMobileColumn(columns: ReadonlyArray<{ kind: string; items: readonly unknown[] }>): string {
  return columns.find((c) => c.items.length > 0)?.kind ?? "open";
}

// What one board column renders. `items` arrive sorted (a `foldClosed` lane
// open-first, see `spotlight`): `lead` is the cards above the "Closed (N)"
// toggle, `folded` the closed count behind it (0 when the column does not fold),
// `rest` the closed cards below it once unfolded, and `hidden` what the cap
// trimmed from the groups on screen. The cap applies to each group on its own,
// so a lane whose open items alone reach it still shows closed cards on unfold.
export function columnSlices<T extends { state: string }>(
  items: readonly T[],
  opts: { cap?: number; foldClosed: boolean; showClosed: boolean },
): { lead: T[]; folded: number; rest: T[]; hidden: number } {
  const openCount = opts.foldClosed ? items.filter((it) => it.state === "open").length : items.length;
  const capped = (group: readonly T[]) => (opts.cap != null ? group.slice(0, opts.cap) : [...group]);
  const lead = capped(items.slice(0, openCount));
  const closed = opts.showClosed ? items.slice(openCount) : [];
  const rest = capped(closed);
  return { lead, folded: items.length - openCount, rest, hidden: openCount - lead.length + closed.length - rest.length };
}

// Derive each item's board status from its own state (status is an intrinsic
// property; filtered items are placed into columns by the caller).
export function deriveStatuses(items: ItemDTO[]): Map<string, ItemStatus> {
  const status = new Map<string, ItemStatus>();
  for (const it of items) status.set(it.id, it.state === "open" ? "open" : "closed");
  return status;
}

export interface Filters {
  search: string;
  sources: ReadonlySet<string>; // empty = all
  states: ReadonlySet<string>;
  kinds: ReadonlySet<string>;
  // Review-thread lens: "threads" (review_threads.total > 0) and/or "unresolved"
  // (review_threads.open > 0). Empty = no review filter. OR within the set.
  reviews: ReadonlySet<string>;
  repos: ReadonlySet<string>; // exact project_path match; empty = all
}

export const emptyFilters = (): Filters => ({
  search: "",
  sources: new Set(),
  states: new Set(),
  kinds: new Set(),
  reviews: new Set(),
  repos: new Set(),
});

// Search is a locator in Graph overview, not a relationship filter once an
// item is focused. Keep every explicit facet intact so focus still respects
// the viewer's source/state/kind/review/repo lens.
export const graphFocusFilters = (filters: Filters): Filters => ({
  ...filters,
  search: "",
});

export function indexItems(env: ContractEnvelope): Map<string, ItemDTO> {
  return new Map(env.items.map((it) => [it.id, it]));
}

// A DOM-safe anchor id for an item ref (refs contain '|', ':', '/'). The same
// encoding is used for the element id and the link fragment so they match.
export const anchorId = (ref: string): string => `item-${encodeURIComponent(ref)}`;

// --- hash route -----------------------------------------------------------
//
// The app routes purely on the URL hash (zero-dep): no hash / "#/" is the
// default Activity entry, "#/board" is the full board, "#/graph" relationship
// graph, "#/activity" feed, "#/settings". A board card can
// deep-link INTO the graph with a focus target — the item ref encoded as a
// query on the hash, e.g.
// "#/graph?focus=<encodeURIComponent(item.id)>". The Graph page seeds its focus
// view (and frames the camera) from it. Parse + build are kept pure here so the
// round-trip is unit-tested; refs contain '|' / ':' / '/' so they MUST be
// percent-encoded to survive the query.
export interface HashRoute {
  page: string; // "" | "board" | "graph" | "activity" | "commits" | "repo-analytics" | "settings" | "debug" (hidden; Cmd+/)
  focus: string | null; // an item ref to focus on the graph (side-list view + camera)
  depth: number | null; // focused Graph neighbourhood hops (1..5); null = default 1
  scope: string | null; // focused Graph view of a program tracker; null = its program, "neighborhood" = the ordinary neighbourhood
  q: string | null; // a search token to seed the search bar (narrows the graph)
  source: string | null; // source_id for source-aware Activity / Commits drill-downs
  repo: string | null; // a project_path the Commits page filters to
  branch: string | null; // a branch/ref name the Commits page filters to when commit refs are present
  author: string | null; // a commit author the Commits page filters to, set by its rail
  kind: string | null; // Activity kind filter from internal drill-down links
  action: string | null; // Activity action filter from internal drill-down links
  // The shared item-facet lens for board / graph / repo-analytics: source, state,
  // and kind of work items. Distinct from the Activity `source`/`kind` fields so
  // the two never bleed when both ride the URL across a tab hop. Each is a comma
  // list (multi-select). See `nav.ts` (ItemFacets).
  isource: string | null;
  istate: string | null;
  ikind: string | null;
  // Board/graph review-thread lens: comma list of "threads" (has resolvable
  // review threads) and/or "unresolved" (open threads remain). Part of the
  // shared item lens, so it rides tab hops like isource/istate/ikind.
  ireview: string | null;
  // exact project_path pin for the board/graph lens (single value, rendered pinned; rides tab hops).
  irepo: string | null;
  // Activity-local toggle: "1" shows only review rows whose target change request still
  // has open threads. Page-local (like source/kind/action), not part of the lens.
  unresolved: string | null;
  from: string | null; // YYYY-MM-DD explicit time-range start
  to: string | null; // YYYY-MM-DD explicit time-range end
  preset: TimeRangePresetId | null; // quick preset that produced from/to, for UI tie-breaks
  tab: string | null; // a sub-tab within a page (Settings: "sources" | default display)
  liveDetail: string | null; // Live phone overlay state; route-backed so Back closes detail before leaving Live.
  reviewDetail: string | null; // Reviews phone overlay state; route-backed so Back closes the thread detail before leaving Reviews (mirrors liveDetail).
  commitDetail: string | null; // Commits phone overlay; Back closes the reader before leaving the page.
  activityDetail: string | null; // Activity phone overlay; Back closes the event reader before leaving the page.
  itemDetail: string | null; // Items phone overlay state; route-backed so Back closes the item detail before leaving Items.
  itemSort: string | null; // Items list order; absent = recent (default), "open" = open work first.
  reviewSort: string | null; // Reviews list order; route-backed so a reload / shared link preserves it. Absent = recency (the default); "grouped" = legacy by-change-request layout.
}

const routeParam = (value: string | null | undefined): string | null => {
  const v = value?.trim();
  return v ? v : null;
};

export const GRAPH_FOCUS_DEFAULT_DEPTH = 1;
export const GRAPH_FOCUS_MAX_DEPTH = 5;
// A program scope response is a fixed two-hop projection: tracker, children,
// then the items that close or block a child.
export const GRAPH_PROGRAM_DEPTH = 2;
export type GraphFocusScope = "program" | "neighborhood";

export function graphFocusDepth(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isInteger(n) && n >= 1 && n <= GRAPH_FOCUS_MAX_DEPTH ? n : null;
}

// A focused deep link owns its explicit depth. Outside focus, retain the last
// depth used in this App session so leaving via "all items" and selecting a new
// item cannot silently jump back to the default.
export function graphFocusDepthPreference(
  route: Pick<HashRoute, "focus" | "depth">,
  rememberedDepth: number,
): number {
  if (route.focus) return route.depth ?? GRAPH_FOCUS_DEFAULT_DEPTH;
  return graphFocusDepth(rememberedDepth) ?? GRAPH_FOCUS_DEFAULT_DEPTH;
}

// Only the non-default view is spelled out, so a focus link without `scope`
// (every link written before the program view) opens the default.
const graphFocusScopeParam = (value: string | null | undefined): string | null => (value === "neighborhood" ? value : null);

export function parseHashRoute(hash: string): HashRoute {
  const raw = hash.replace(/^#\/?/, "");
  const i = raw.indexOf("?");
  const page = i === -1 ? raw : raw.slice(0, i);
  const params = i === -1 ? null : new URLSearchParams(raw.slice(i + 1));
  const preset = routeParam(params?.get("preset"));
  return {
    page,
    focus: routeParam(params?.get("focus")),
    depth: graphFocusDepth(params?.get("depth")),
    scope: graphFocusScopeParam(params?.get("scope")),
    q: routeParam(params?.get("q")),
    source: routeParam(params?.get("source")),
    repo: routeParam(params?.get("repo")),
    branch: routeParam(params?.get("branch")),
    author: routeParam(params?.get("author")),
    kind: routeParam(params?.get("kind")),
    action: routeParam(params?.get("action")),
    isource: routeParam(params?.get("isource")),
    istate: routeParam(params?.get("istate")),
    ikind: routeParam(params?.get("ikind")),
    ireview: routeParam(params?.get("ireview")),
    irepo: routeParam(params?.get("irepo")),
    unresolved: routeParam(params?.get("unresolved")),
    from: routeParam(params?.get("from")),
    to: routeParam(params?.get("to")),
    preset: isTimeRangePresetId(preset) ? preset : null,
    tab: routeParam(params?.get("tab")),
    liveDetail: routeParam(params?.get("liveDetail")),
    reviewDetail: routeParam(params?.get("reviewDetail")),
    itemDetail: routeParam(params?.get("itemDetail")),
    commitDetail: routeParam(params?.get("commitDetail")),
    activityDetail: routeParam(params?.get("activityDetail")),
    itemSort: routeParam(params?.get("itemSort")),
    reviewSort: routeParam(params?.get("reviewSort")),
  };
}

export function buildHashRoute(route: Pick<HashRoute, "page"> & Partial<Omit<HashRoute, "page">>): string {
  const params: string[] = [];
  const focus = routeParam(route.focus);
  const depth = graphFocusDepth(route.depth);
  const scope = graphFocusScopeParam(route.scope);
  const q = routeParam(route.q);
  const source = routeParam(route.source);
  const repo = routeParam(route.repo);
  const branch = routeParam(route.branch);
  const author = routeParam(route.author);
  const kind = routeParam(route.kind);
  const action = routeParam(route.action);
  const isource = routeParam(route.isource);
  const istate = routeParam(route.istate);
  const ikind = routeParam(route.ikind);
  const ireview = routeParam(route.ireview);
  const irepo = routeParam(route.irepo);
  const unresolved = routeParam(route.unresolved);
  const from = routeParam(route.from);
  const to = routeParam(route.to);
  const preset = route.preset && isTimeRangePresetId(route.preset) ? route.preset : null;
  const tab = routeParam(route.tab);
  const liveDetail = routeParam(route.liveDetail);
  const reviewDetail = routeParam(route.reviewDetail);
  const itemDetail = routeParam(route.itemDetail);
  const commitDetail = routeParam(route.commitDetail);
  const activityDetail = routeParam(route.activityDetail);
  const itemSort = routeParam(route.itemSort);
  const reviewSort = routeParam(route.reviewSort);
  if (focus) params.push(`focus=${encodeURIComponent(focus)}`);
  if (focus && depth !== null) params.push(`depth=${depth}`);
  if (focus && scope) params.push(`scope=${scope}`);
  if (q) params.push(`q=${encodeURIComponent(q)}`);
  if (source) params.push(`source=${encodeURIComponent(source)}`);
  if (repo) params.push(`repo=${encodeURIComponent(repo)}`);
  if (branch) params.push(`branch=${encodeURIComponent(branch)}`);
  if (author) params.push(`author=${encodeURIComponent(author)}`);
  if (kind) params.push(`kind=${encodeURIComponent(kind)}`);
  if (action) params.push(`action=${encodeURIComponent(action)}`);
  if (isource) params.push(`isource=${encodeURIComponent(isource)}`);
  if (istate) params.push(`istate=${encodeURIComponent(istate)}`);
  if (ikind) params.push(`ikind=${encodeURIComponent(ikind)}`);
  if (ireview) params.push(`ireview=${encodeURIComponent(ireview)}`);
  if (irepo) params.push(`irepo=${encodeURIComponent(irepo)}`);
  if (unresolved) params.push(`unresolved=${encodeURIComponent(unresolved)}`);
  if (from) params.push(`from=${encodeURIComponent(from)}`);
  if (to) params.push(`to=${encodeURIComponent(to)}`);
  if (preset) params.push(`preset=${encodeURIComponent(preset)}`);
  if (tab) params.push(`tab=${encodeURIComponent(tab)}`);
  if (liveDetail) params.push(`liveDetail=${encodeURIComponent(liveDetail)}`);
  if (reviewDetail) params.push(`reviewDetail=${encodeURIComponent(reviewDetail)}`);
  if (itemDetail) params.push(`itemDetail=${encodeURIComponent(itemDetail)}`);
  if (commitDetail) params.push(`commitDetail=${encodeURIComponent(commitDetail)}`);
  if (activityDetail) params.push(`activityDetail=${encodeURIComponent(activityDetail)}`);
  if (itemSort) params.push(`itemSort=${encodeURIComponent(itemSort)}`);
  if (reviewSort) params.push(`reviewSort=${encodeURIComponent(reviewSort)}`);
  return `#/${route.page}${params.length ? `?${params.join("&")}` : ""}`;
}

// The hash a board card links to, to open the graph on `it`: `focus` alone
// drives the side-list focus view AND the canvas — GraphPage renders the focused
// item's focusSubgraph (small by construction), so no `q` token is needed to
// keep the canvas tiny. Leaving `q` out keeps the global cross-tab search free
// of navigation state: hopping back to the Board after a deep-link no longer
// narrows it to one card. Pairs with parseHashRoute (encode here, decode there).
export const graphFocusHref = (it: ItemDTO, lens?: { isource?: string | null; istate?: string | null; ikind?: string | null; ireview?: string | null; irepo?: string | null }): string =>
  buildHashRoute({ page: "graph", focus: it.id, ...lens });

// Apply a route's "?q=" token to the filters. The URL is the source of truth for
// the visible search box: present q sets the search, absent q clears it. That
// avoids hidden search state when navigating Board ↔ Graph with plain tab links.
// Returns the SAME object when nothing changes (stable identity, so React skips a
// re-render).
export function applyRouteSearch(filters: Filters, route: HashRoute): Filters {
  const search = route.q ?? "";
  if (search === filters.search) return filters;
  return { ...filters, search };
}

// Per-item relation summary for the board card's meta row: how many DISTINCT
// items this one is related to, plus a strongest-type-first breakdown for the
// tooltip ("closes 2 · mentions 3"). Counts collapse exactly like the graph
// focus list's relatedItems(): a neighbour reached by several edge types is one
// related item under its strongest type, and reciprocal edges don't double-count.
// Keys are every edge endpoint ("any edge -> a graph node"), so map membership
// ALSO gates the card's "focus in graph" link — an item missing from the map has
// no node to focus. An untracked cross-repo ref getting an entry is harmless: it
// never matches a board item id.
export interface RelationCount {
  total: number;
  byType: Array<{ type: string; count: number }>;
}

export function relationCounts(edges: EdgeDTO[]): Map<string, RelationCount> {
  const out = new Map<string, RelationCount>();
  for (const [id, refs] of dtoAdjacency(edges)) {
    const count = relationCountOf(refs);
    if (count) out.set(id, count);
  }
  return out;
}

// The same summary for ONE item, fed from an already-built adjacency list — the
// graph side list reuses its page-level buildAdjacency() result instead of
// re-walking the edge set per card. null for an empty list (no chip); ids that
// came out of dtoAdjacency always have at least one ref.
export function relationCountOf(refs: RelatedRef[]): RelationCount | null {
  if (refs.length === 0) return null;
  const byType = new Map<string, number>();
  for (const r of relatedItems(refs)) byType.set(r.type, (byType.get(r.type) ?? 0) + 1);
  return {
    total: [...byType.values()].reduce((n, c) => n + c, 0),
    byType: [...byType.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => relationRank(a.type) - relationRank(b.type) || a.type.localeCompare(b.type)),
  };
}

// Shared quick-set presets for Board, Graph, Activity, and Repo Analytics, in
// two groups the picker renders separately: `calendar` presets snap to local
// day/week boundaries (Sunday weeks), while `rolling` presets are windows of
// exactly `days` calendar days ending today (inclusive) — e.g. `1w` = 7 days.
export const TIME_RANGE_PRESETS = [
  { id: "today", label: "today", kind: "today", group: "calendar" },
  { id: "yesterday", label: "yesterday", kind: "yesterday", group: "calendar" },
  { id: "this-week", label: "this week", kind: "this-week", group: "calendar" },
  { id: "last-week", label: "last week", kind: "last-week", group: "calendar" },
  { id: "1w", label: "1w", kind: "rolling", days: 7, group: "rolling" },
  { id: "1mo", label: "1mo", kind: "rolling", days: 30, group: "rolling" },
  { id: "3mo", label: "3mo", kind: "rolling", days: 90, group: "rolling" },
  { id: "6mo", label: "6mo", kind: "rolling", days: 180, group: "rolling" },
  { id: "1y", label: "1y", kind: "rolling", days: 365, group: "rolling" },
] as const;
export type TimeRangePresetId = (typeof TIME_RANGE_PRESETS)[number]["id"];
export const DEFAULT_TIME_RANGE_PRESET_ID: TimeRangePresetId = "this-week";
export const DEFAULT_TIME_RANGE_DAYS = 90;

export interface TimeRange {
  from: string;
  to: string;
}

function generatedAtMs(env: ContractEnvelope): number {
  const parsedGenerated = Date.parse(env.generated_at);
  return Number.isFinite(parsedGenerated) ? parsedGenerated : Date.now();
}

export function isTimeRangePresetId(value: unknown): value is TimeRangePresetId {
  return typeof value === "string" && TIME_RANGE_PRESETS.some((preset) => preset.id === value);
}

export function timeRangeForPreset(presetId: TimeRangePresetId, now: number, tz: string = DEFAULT_TIMEZONE): TimeRange {
  const to = zonedDateOnly(now, tz);
  const preset = TIME_RANGE_PRESETS.find((candidate) => candidate.id === presetId);
  if (!preset) return timeRangeForPreset(DEFAULT_TIME_RANGE_PRESET_ID, now, tz);
  if (preset.kind === "today") return { from: to, to };
  if (preset.kind === "yesterday") {
    // The most recent complete local day.
    const yesterday = shiftDateOnly(to, -1);
    return { from: yesterday, to: yesterday };
  }
  if (preset.kind === "this-week") {
    // Sunday of the local week: walk back from today's local weekday (0 = Sunday).
    const daysSinceSunday = zonedWeekday(now, tz);
    return { from: shiftDateOnly(to, -daysSinceSunday), to };
  }
  if (preset.kind === "last-week") {
    // The most recent complete Sunday..Saturday local week.
    const daysSinceSunday = zonedWeekday(now, tz);
    return { from: shiftDateOnly(to, -(daysSinceSunday + 7)), to: shiftDateOnly(to, -(daysSinceSunday + 1)) };
  }
  // Rolling window: exactly `days` calendar days ending today (inclusive), so
  // `1w` spans 7 local days (today and the 6 before it), not 8.
  return timeRangeForDays(preset.days, now, tz);
}

// A rolling window of exactly `days` calendar days ending "now" (inclusive), in
// the given zone — e.g. 7 spans today and the 6 days before it. Shared by the
// `rolling` quick presets above and the mobile board-scope window (which fetches
// a small `/api/range` instead of the full contract). `days` is clamped to >= 1.
export function timeRangeForDays(days: number, now: number, tz: string = DEFAULT_TIMEZONE): TimeRange {
  const to = zonedDateOnly(now, tz);
  const span = Math.max(1, Math.floor(days));
  return { from: shiftDateOnly(to, -(span - 1)), to };
}

// Whether a quick-range preset reaches further back than the board window this
// device loaded (Board data), so selecting it would need data that is not loaded.
// Used to DISABLE such presets in the range control. `windowFrom` is the loaded
// window's earliest day, or null for no cap (Full board / desktop) — where nothing
// is out of range. Date-only strings (YYYY-MM-DD) compare lexicographically.
export function presetBeyondLoadedWindow(presetRange: TimeRange, windowFrom: string | null): boolean {
  return windowFrom != null && presetRange.from < windowFrom;
}

export function activeTimeRangePresetId(range: TimeRange, now: number, preferredPresetId?: TimeRangePresetId | null, tz: string = DEFAULT_TIMEZONE): TimeRangePresetId | null {
  const matchingPresetIds = TIME_RANGE_PRESETS
    .filter((candidate) => sameTimeRange(range, timeRangeForPreset(candidate.id, now, tz)))
    .map((candidate) => candidate.id);
  return preferredPresetId && matchingPresetIds.includes(preferredPresetId)
    ? preferredPresetId
    : (matchingPresetIds[0] ?? null);
}

export function preferredDefaultTimeRange(env: ContractEnvelope, presetId: TimeRangePresetId): TimeRange {
  return timeRangeForPreset(presetId, generatedAtMs(env), env.timezone ?? DEFAULT_TIMEZONE);
}

// The calendar-day span the `activity_daily` aggregate covers, optionally
// restricted to days carrying a given activity `kind`. Replaces measuring the
// raw `activities[]` extent now that the static contract windows it to 30 days:
// activity_daily spans the full history, so "Show all" / extent copy stays
// truthful. Days are ascending, so the first/last MATCHING day are the bounds.
// Returns null when no (matching) day has activity.
export function activityDailyExtent(daily: ActivityDailyDTO, kind?: string): TimeRange | null {
  const has = (d: ActivityDailyDTO["days"][number]) => (kind ? (d.by_kind[kind] ?? 0) > 0 : d.count > 0);
  let from: string | null = null;
  let to: string | null = null;
  for (const day of daily.days) {
    if (!has(day)) continue;
    if (from === null) from = day.date;
    to = day.date;
  }
  return from !== null && to !== null ? { from, to } : null;
}

export function staticContractTimeRange(env: ContractEnvelope): TimeRange {
  const generatedAt = generatedAtMs(env);
  const tz = env.timezone ?? DEFAULT_TIMEZONE;
  const sinceMs =
    env.item_window?.window.kind === "active_since" && env.item_window.window.since && Number.isFinite(Date.parse(env.item_window.window.since))
      ? Date.parse(env.item_window.window.since)
      : generatedAt - DEFAULT_TIME_RANGE_DAYS * DAY_MS;
  return { from: zonedDateOnly(sinceMs, tz), to: zonedDateOnly(generatedAt, tz) };
}

// The calendar-day window an `/api/range` env represents, read back from its
// `range_query` (the server echoes the requested window as zoned day-bounds).
// Under the range-as-download model (#488) this is the env's loaded window: a
// range-projected primary env's display window IS exactly what was fetched, so
// using it as `staticRange` makes `customRange` false on the landing range and
// keeps the load effect from re-firing (convergence — no refetch loop). Returns
// null for an env without `range_query` (the static contract.json fast-path or an
// uploaded file env), which falls back to `staticContractTimeRange`.
export function rangeQueryWindow(env: ContractEnvelope): TimeRange | null {
  const rq = env.range_query;
  if (!rq || typeof rq.from !== "string" || typeof rq.to !== "string") return null;
  const fromMs = Date.parse(rq.from);
  const toMs = Date.parse(rq.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  const tz = env.timezone ?? DEFAULT_TIMEZONE;
  return { from: zonedDateOnly(fromMs, tz), to: zonedDateOnly(toMs, tz) };
}

// Which empty-state treatment a page shows when it has nothing to render. The
// page only consults this when every filter has been applied and zero rows
// survive, so it answers "WHY is this empty?" — and the answer drives both the
// copy and the escape-hatch the user is offered.
//   board-empty  — the whole board has no data at all (fresh / unsynced)
//   entity-empty — the board has data, but none of THIS entity (e.g. no commits)
//   range-empty  — the entity exists, but not inside the selected time range
//   filtered     — the range has data, but the active search/facets hid all of it
export type EmptyStateKind = "board-empty" | "entity-empty" | "range-empty" | "filtered";

export function emptyStateKind(input: { boardEmpty: boolean; total: number; windowTotal: number }): EmptyStateKind {
  if (input.boardEmpty) return "board-empty";
  if (input.total <= 0) return "entity-empty";
  if (input.windowTotal <= 0) return "range-empty";
  return "filtered";
}

// Whether the whole board has no data at all (fresh install / not yet synced) —
// drives the board-empty treatment instead of a misleading "nothing in this
// range". 4.0.0 windows `activities` to ~30 days, so an empty `activities` array
// no longer implies "no activity ever": a dormant board whose items aged out of
// the 90-day window and whose last activity is older than 30 days still carries
// full history in `activity_daily`. Consult `activity_daily.total` (absent on
// pre-4.0.0 contracts, where the windowed-array check still holds).
export function isBoardEmpty(env: Pick<ContractEnvelope, "items" | "activities" | "activity_daily">): boolean {
  return env.items.length === 0 && (env.activities?.length ?? 0) === 0 && (env.activity_daily?.total ?? 0) === 0;
}

// Board-wide commit total for the Commits page header / empty state. 4.0.0
// windows `activities` to ~30 days, so counting commits there under-reports on a
// board whose commits are older than 30 days (or under a historical range);
// prefer the full-history `activity_daily.by_kind.commit`. Falls back to the
// windowed activities for pre-4.0.0 contracts that lack the aggregate.
export function boardCommitTotal(env: Pick<ContractEnvelope, "activities" | "activity_daily"> | null | undefined): number {
  if (!env) return 0;
  const daily = env.activity_daily?.by_kind?.commit;
  if (typeof daily === "number") return daily;
  return (env.activities ?? []).filter((a) => a.kind === "commit").length;
}

// For the range-empty case: does the selected range still reach the newest data?
// True means the range covers the most-recent-data boundary — so emptiness is
// the "new day / quiet period" case and the fix is to WIDEN. False means the
// range sits entirely to one side of the data (a stale historical pick, or a
// future window) and the fix is to JUMP to where the data actually is. With no
// known extent we cannot tell the data is elsewhere, so we default to widen.
export function rangeReachesDataTail(range: TimeRange, dataExtent: TimeRange | null): boolean {
  if (!dataExtent) return true;
  return range.from <= dataExtent.to && range.to >= dataExtent.to;
}

export function isDateOnly(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function normalizeTimeRange(range: Partial<TimeRange> | null | undefined): TimeRange | null {
  if (!isDateOnly(range?.from) || !isDateOnly(range?.to)) return null;
  return range.from <= range.to ? { from: range.from, to: range.to } : null;
}

export function routeTimeRange(route: HashRoute): TimeRange | null {
  return normalizeTimeRange({ from: route.from ?? undefined, to: route.to ?? undefined });
}

export function sameTimeRange(a: TimeRange | null | undefined, b: TimeRange | null | undefined): boolean {
  return !!a && !!b && a.from === b.from && a.to === b.to;
}

// Whether the loaded window holds every day of `selected`. Both are calendar days
// in the board's time zone (rangeQueryWindow converts the loaded bounds), and
// date-only strings compare in calendar order.
export function timeRangeCovers(loaded: TimeRange, selected: TimeRange): boolean {
  return loaded.from <= selected.from && selected.to <= loaded.to;
}

export function timeRangeToIso(range: TimeRange, tz: string = DEFAULT_TIMEZONE): { from: string; to: string } {
  return { from: zonedDayStartIso(range.from, tz), to: zonedDayEndIso(range.to, tz) };
}

// The actual calendar span of an activity set, earliest to latest `occurred_at`,
// as date-only in the contract timezone. Unlike staticContractTimeRange (the
// 90-day item window), activities are stored UNWINDOWED, so this is the true
// extent the Activity / Commits empty states should advertise and "Show all"
// should jump to — staticRange would understate a board with older history.
// Returns null for an empty set; pass a predicate (e.g. isCommitActivity) to
// scope the extent to a subset.
export function activityOccurredExtent(
  activities: ActivityDTO[],
  tz: string = DEFAULT_TIMEZONE,
  predicate?: (a: ActivityDTO) => boolean,
): TimeRange | null {
  let minMs = Infinity;
  let maxMs = -Infinity;
  for (const a of activities) {
    if (predicate && !predicate(a)) continue;
    const ms = timestampMs(a.occurred_at);
    if (ms === null) continue;
    if (ms < minMs) minMs = ms;
    if (ms > maxMs) maxMs = ms;
  }
  if (!Number.isFinite(minMs)) return null;
  return { from: zonedDateOnly(minMs, tz), to: zonedDateOnly(maxMs, tz) };
}

function timestampInTimeRange(value: string | null | undefined, range: TimeRange, tz: string = DEFAULT_TIMEZONE): boolean {
  return timestampInRange(value, timeRangeToIso(range, tz));
}

export function itemInTimeRange(it: ItemDTO, range: TimeRange, tz: string = DEFAULT_TIMEZONE): boolean {
  return timestampInTimeRange(it.updated_at, range, tz);
}

export function activityInTimeRange(activity: ActivityDTO, range: TimeRange, tz: string = DEFAULT_TIMEZONE): boolean {
  return timestampInTimeRange(activity.occurred_at, range, tz);
}

// --- Items list order -------------------------------------------------------

export type ItemSort = "recent" | "open";

export const DEFAULT_ITEM_SORT: ItemSort = "recent";

export function itemSortFromRoute(value: string | null | undefined): ItemSort {
  return value === "open" ? "open" : "recent";
}

export function compareItemsRecent(a: ItemDTO, b: ItemDTO): number {
  const aMs = timestampMs(a.updated_at);
  const bMs = timestampMs(b.updated_at);
  if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
  if (aMs !== null && bMs === null) return -1;
  if (aMs === null && bMs !== null) return 1;
  return (b.iid ?? 0) - (a.iid ?? 0) || (a.title ?? "").localeCompare(b.title ?? "") || a.id.localeCompare(b.id);
}

export function compareItemsOpenFirst(a: ItemDTO, b: ItemDTO): number {
  const aOpen = a.state === "open";
  const bOpen = b.state === "open";
  if (aOpen !== bOpen) return aOpen ? -1 : 1;
  return compareItemsRecent(a, b);
}

export function itemComparator(sort: ItemSort): (a: ItemDTO, b: ItemDTO) => number {
  return sort === "open" ? compareItemsOpenFirst : compareItemsRecent;
}

export function filterItemsByRange(items: ItemDTO[], range: TimeRange, tz: string = DEFAULT_TIMEZONE, sort: ItemSort = DEFAULT_ITEM_SORT): ItemDTO[] {
  return items.filter((item) => itemInTimeRange(item, range, tz)).sort(itemComparator(sort));
}

function compareActivityInstantDesc(a: ActivityDTO, b: ActivityDTO): number {
  return compareTimestampDesc(a.occurred_at, b.occurred_at);
}

export function filterActivitiesByRange(activities: ActivityDTO[], range: TimeRange, tz: string = DEFAULT_TIMEZONE): ActivityDTO[] {
  return activities.filter((a) => activityInTimeRange(a, range, tz)).sort(compareActivityInstantDesc);
}

// --- Activity heatmap -------------------------------------------------------
// A GitHub-style trailing-12-month calendar of activity density, derived purely
// from `occurred_at`. The Activity feed's range picker controls the *feed*; this
// overview is deliberately decoupled from it and always shows the same fixed
// trailing window so the long-term rhythm stays stable while filtering.

const DAY_MS = 86_400_000;
export const HEATMAP_WEEKS = 53;
// Columns a month label needs before the next one may start: three-letter text
// at the calendar's 10px type is about 19px, and a column is 11px.
const HEATMAP_MONTH_LABEL_MIN_COLS = 3;
const HEATMAP_MONTH_LABELS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export interface HeatmapCell {
  date: string; // YYYY-MM-DD local calendar date (the contract `timezone`)
  count: number;
  level: 0 | 1 | 2 | 3 | 4;
}

export interface ActivityKindCount {
  kind: string;
  count: number;
}

// The developer-significant activity kinds, in a fixed order, that the summary
// tiles surface — shared by both the "Activity overview" and "Selected range
// summary" panels so the two read identically. Other kinds (issue, branch, tag,
// repository, …) still count toward each panel's `events` total — they just
// don't get a dedicated tile. This is the single source of truth for the curated
// kind set: the trend chart's overlay lines derive from it, so the tiles and the
// chart can never drift apart. `review` is intentionally last so it anchors the
// end of both summaries.
export const ACTIVITY_SUMMARY_KINDS = ["commit", "change_request", "review"] as const;

// Project a `byKind` list (in any order) onto ACTIVITY_SUMMARY_KINDS in that
// fixed order, zero-filling any curated kind missing from the window. This is
// what keeps the two summaries aligned: the output order is driven by the
// constant, never by which kinds happened to be busiest in a given range.
export function activitySummaryKindCounts(byKind: readonly ActivityKindCount[]): ActivityKindCount[] {
  const counts = new Map(byKind.map((k) => [k.kind, k.count] as const));
  return ACTIVITY_SUMMARY_KINDS.map((kind) => ({ kind, count: counts.get(kind) ?? 0 }));
}

export interface ActivityHeatmap {
  // Column-major: weeks[col] is one Sunday→Saturday column of 7 entries. Cells
  // before the window start or after `to` (today) are null so the grid stays a
  // clean rectangle without inventing out-of-range days.
  weeks: (HeatmapCell | null)[][];
  monthLabels: { col: number; label: string }[];
  from: string; // window start (the Sunday 52 weeks before today's week), YYYY-MM-DD
  to: string; // today, YYYY-MM-DD
  total: number; // events counted inside the window
  activeDays: number; // distinct calendar days with at least one event
  dayCount: number; // visible calendar days in the trailing window
  maxCount: number;
  busiest: HeatmapCell | null;
  byKind: ActivityKindCount[]; // descending, ties broken by kind name
}

export interface ActivityTrendPoint {
  date: string;
  label: string;
  count: number;
  average: number;
}

export type ActivityTrendBucket = "hour" | "day" | "week" | "month";

export interface ActivityTrendBusiest {
  date: string;
  label: string;
  count: number;
}

export interface ActivityTrendRepoCount {
  source_id: string;
  project_path: string | null;
  count: number;
}

// One plottable line: the aggregate ("total") or a single activity kind, with
// its points aligned 1:1 to the shared bucket axis so the chart can overlay
// several lines and let the viewer toggle / focus them.
export interface ActivityTrendSeries {
  kind: string; // "total" for the aggregate, else the activity kind
  total: number;
  maxCount: number;
  maxAverage: number;
  points: ActivityTrendPoint[];
}

export interface ActivityTrend {
  from: string;
  to: string;
  bucket: ActivityTrendBucket;
  points: ActivityTrendPoint[];
  total: number;
  activeDays: number;
  dayCount: number;
  maxCount: number;
  maxAverage: number;
  busiest: ActivityTrendBusiest | null;
  byKind: ActivityKindCount[];
  byRepo: ActivityTrendRepoCount[];
  // Chart series: total first, then one per kind seen. The total series sums the
  // curated activity kinds the chart displays, while top-level `total` / `points`
  // keep counting every selected event for summary panels.
  series: ActivityTrendSeries[];
}

// Map a per-nonzero-day count onto a 1..4 intensity using quartile thresholds of
// the observed nonzero counts. Empty days are level 0. Thresholds derive from the
// data (not fixed) so a quiet repo and a busy one each get a usable spread.
function heatmapLevelFn(counts: number[]): (count: number) => HeatmapCell["level"] {
  const nonzero = counts.filter((c) => c > 0).sort((a, b) => a - b);
  if (nonzero.length === 0) return () => 0;
  const at = (q: number) => nonzero[Math.min(nonzero.length - 1, Math.floor(q * nonzero.length))] ?? 0;
  const q1 = at(0.25);
  const q2 = at(0.5);
  const q3 = at(0.75);
  return (count) => {
    if (count <= 0) return 0;
    if (count <= q1) return 1;
    if (count <= q2) return 2;
    if (count <= q3) return 3;
    return 4;
  };
}

// Assemble the 53-week grid, month labels, busiest cell, and by-kind totals from
// per-day counts already restricted to [startKey, today]. Shared by the
// raw-activity builder and the activity_daily builder so the two stay identical.
function assembleHeatmap(
  countByDay: Map<string, number>,
  kindCounts: Map<string, number>,
  total: number,
  startKey: string,
  today: string,
): ActivityHeatmap {
  const level = heatmapLevelFn([...countByDay.values()]);
  const activeDays = [...countByDay.values()].filter((count) => count > 0).length;
  const dayCount = daysBetween(startKey, today) + 1;
  const weeks: (HeatmapCell | null)[][] = [];
  const monthLabels: { col: number; label: string }[] = [];
  let busiest: HeatmapCell | null = null;
  let maxCount = 0;
  let prevMonth = -1;

  for (let col = 0; col < HEATMAP_WEEKS; col += 1) {
    const column: (HeatmapCell | null)[] = [];
    const colStart = shiftDateOnly(startKey, col * 7);
    const colMonth = Number(colStart.slice(5, 7)) - 1; // 0-11
    // Label a column when its Sunday opens a month not yet labelled.
    if (colMonth !== prevMonth) {
      monthLabels.push({ col, label: HEATMAP_MONTH_LABELS[colMonth] ?? "" });
      prevMonth = colMonth;
    }
    for (let row = 0; row < 7; row += 1) {
      const date = shiftDateOnly(startKey, col * 7 + row);
      if (date > today) {
        column.push(null);
        continue;
      }
      const count = countByDay.get(date) ?? 0;
      const cell: HeatmapCell = { date, count, level: level(count) };
      if (count > maxCount) {
        maxCount = count;
        busiest = cell;
      }
      column.push(cell);
    }
    weeks.push(column);
  }

  // A label gives way when the NEXT month opens within three columns of it.
  // Months are at least four columns wide, so this only ever fires on the first
  // one: a window that opens on the last week of a month labelled both that
  // month and the next, one column (11px) apart, and they rendered as "SeOct".
  // The partial month is the one dropped -- the full month beside it is what a
  // reader navigates by.
  for (let i = monthLabels.length - 2; i >= 0; i -= 1) {
    if (monthLabels[i + 1]!.col - monthLabels[i]!.col < HEATMAP_MONTH_LABEL_MIN_COLS) monthLabels.splice(i, 1);
  }

  const byKind = [...kindCounts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));

  return { weeks, monthLabels, from: startKey, to: today, total, activeDays, dayCount, maxCount, busiest, byKind };
}

export function buildActivityHeatmap(
  activities: readonly ActivityDTO[],
  now: number = Date.now(),
  tz: string = DEFAULT_TIMEZONE,
): ActivityHeatmap {
  // Work in local calendar-date space so the grid and buckets honor `tz` (and
  // stay DST-immune): today's local date, its weekday, and whole-day shifts.
  const today = zonedDateOnly(now, tz);
  const endWeekday = zonedWeekday(now, tz); // 0 = Sunday
  // Last column is the week containing today; back up 52 further weeks → 53 cols.
  const startKey = shiftDateOnly(today, -(endWeekday + (HEATMAP_WEEKS - 1) * 7));

  const countByDay = new Map<string, number>();
  const kindCounts = new Map<string, number>();
  let total = 0;
  for (const a of activities) {
    const ms = timestampMs(a.occurred_at);
    if (ms === null) continue;
    const key = zonedDateOnly(ms, tz);
    // String compare is safe for fixed-width YYYY-MM-DD keys.
    if (key < startKey || key > today) continue;
    countByDay.set(key, (countByDay.get(key) ?? 0) + 1);
    kindCounts.set(a.kind, (kindCounts.get(a.kind) ?? 0) + 1);
    total += 1;
  }

  return assembleHeatmap(countByDay, kindCounts, total, startKey, today);
}

// Build the trailing-12-month heatmap from the pre-computed `activity_daily`
// aggregate (contract 4.0.0+) instead of the raw `activities[]` feed, which the
// static contract now windows to 30 days. Anchored at the aggregate's `to` (the
// contract `generated_at` calendar day) rather than the UI clock, so the window
// matches what the producer counted. Output shape is identical to
// buildActivityHeatmap. The per-day buckets carry the date directly (already
// bucketed in the contract timezone), so no `tz` is needed here.
// `kind` narrows the aggregate to one activity kind — the Commits overview
// charts commits alone, where the Activity overview charts every kind together.
// The producer already buckets per kind per day, so this reads `by_kind[kind]`
// instead of the day's total and needs nothing new from the contract. A day
// with no rows of that kind simply contributes nothing, which is what leaves a
// gap in the calendar.
export function buildActivityHeatmapFromDaily(daily: ActivityDailyDTO, kind?: string): ActivityHeatmap {
  const today = daily.to;
  // A fixed calendar date's weekday is zone-independent (the date is already
  // zoned by the producer), so read it from the date's UTC midnight.
  const endWeekday = new Date(dateOnlyUtcMs(today)).getUTCDay(); // 0 = Sunday
  const startKey = shiftDateOnly(today, -(endWeekday + (HEATMAP_WEEKS - 1) * 7));

  const countByDay = new Map<string, number>();
  const kindCounts = new Map<string, number>();
  let total = 0;
  for (const bucket of daily.days) {
    // String compare is safe for fixed-width YYYY-MM-DD keys.
    if (bucket.date < startKey || bucket.date > today) continue;
    const dayCount = kind === undefined ? bucket.count : (bucket.by_kind[kind] ?? 0);
    if (dayCount === 0) continue;
    countByDay.set(bucket.date, (countByDay.get(bucket.date) ?? 0) + dayCount);
    for (const [bucketKind, count] of Object.entries(bucket.by_kind)) {
      if (kind !== undefined && bucketKind !== kind) continue;
      kindCounts.set(bucketKind, (kindCounts.get(bucketKind) ?? 0) + count);
    }
    total += dayCount;
  }

  return assembleHeatmap(countByDay, kindCounts, total, startKey, today);
}

// The running and the longest run of active days in the calendar's window.
//
// "Current" counts back from the anchor day, and a quiet anchor does not end
// it: that day is not over, so a run that reached yesterday still stands until
// a whole day has passed empty. This is the convention a contribution calendar
// uses, and the alternative reads as a lost streak every morning.
export interface HeatmapStreaks {
  current: number;
  longest: number;
}

export function heatmapStreaks(heatmap: ActivityHeatmap): HeatmapStreaks {
  // Column-major weeks flatten to date order; nulls pad the first and last week.
  const counts = heatmap.weeks.flat().filter((cell): cell is HeatmapCell => cell !== null).map((cell) => cell.count);
  let longest = 0;
  let run = 0;
  for (const count of counts) {
    run = count > 0 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  let end = counts.length - 1;
  if (end >= 0 && counts[end] === 0) end -= 1;
  let current = 0;
  while (end >= 0 && counts[end]! > 0) {
    current += 1;
    end -= 1;
  }
  return { current, longest };
}

// The count over the window of the same length immediately before [from, to],
// for a "compared with the N days before" figure. `kind` narrows it the way
// buildActivityHeatmapFromDaily does.
//
// Returns null rather than 0 when the aggregate cannot vouch for that window:
// absent, an inverted range, or a window that starts before the aggregate's
// own first day. The last case is the important one. A range projection's
// aggregate covers only its window, and a young board's history starts late,
// so "0 before" there would read as a quiet period rather than as history that
// is not loaded.
export function previousPeriodCount(
  daily: ActivityDailyDTO | null | undefined,
  from: string,
  to: string,
  kind?: string,
): number | null {
  if (!daily || !from || !to || to < from) return null;
  const span = daysBetween(from, to) + 1;
  const prevFrom = shiftDateOnly(from, -span);
  const prevTo = shiftDateOnly(from, -1);
  if (prevFrom < daily.from) return null;
  let total = 0;
  for (const bucket of daily.days) {
    // String compare is safe for fixed-width YYYY-MM-DD keys.
    if (bucket.date < prevFrom || bucket.date > prevTo) continue;
    total += kind === undefined ? bucket.count : (bucket.by_kind[kind] ?? 0);
  }
  return total;
}

// Whether the Commits rows are the whole of what the board tracks, with nothing
// narrowing them: no route filter, no repository or source hidden in Settings,
// and merge commits not left out. It is the first half of "may the count be set against
// activity_daily", which counts every commit of every repository.
//
// rangeIsCovered below is the second half and checks the CURRENT window
// against the data. It cannot stand in for this: a hidden repository that was
// quiet this week and busy the week before leaves the current window matching
// the aggregate exactly, while the previous count still includes it.
export function commitScopeIsWhole(scope: {
  source?: string | null;
  repo?: string | null;
  branch?: string | null;
  author?: string | null;
  hiddenRepos: number;
  hiddenSources: number;
  // Merge commits left out of the rows (the Commits page preference). The
  // aggregate still counts them.
  mergesHidden?: boolean;
  // The rows narrowed to the commits that touched one hot path.
  pathFiltered?: boolean;
}): boolean {
  return (
    !scope.source &&
    !scope.repo &&
    !scope.branch &&
    !scope.author &&
    scope.hiddenRepos === 0 &&
    scope.hiddenSources === 0 &&
    scope.mergesHidden !== true &&
    scope.pathFiltered !== true
  );
}

// Whether the rows on screen account for the range the aggregate describes.
//
// previousPeriodCount answers for EVERY row in the earlier window. Setting that
// against the rows on screen is only a comparison of like with like when those
// rows are every row in the current window too, and they can fail to be that
// with no filter set at all: a static contract whose feed is windowed to fewer
// days than the range asks for loads only part of it. So this test is on the
// data rather than on a list of reasons: the aggregate's own count for
// [from, to] has to match what is visible. It also catches a hidden repository
// that was active in the range, but commitScopeIsWhole is what rules hiding
// out -- a repository quiet in this window and busy in the last one would pass
// here.
//
// Within a tolerance, because the aggregate and the rows arrive in separate
// payloads and a board that is syncing can have them a few commits apart. Two
// percent (never less than two rows) is below what a whole-percent chip can
// show, and far below what any of the cases above removes.
const RANGE_COVERAGE_TOLERANCE = 0.02;

export function rangeIsCovered(
  daily: ActivityDailyDTO | null | undefined,
  from: string,
  to: string,
  visible: number,
  kind?: string,
): boolean {
  if (!daily || !from || !to || to < from) return false;
  let expected = 0;
  for (const bucket of daily.days) {
    // String compare is safe for fixed-width YYYY-MM-DD keys.
    if (bucket.date < from || bucket.date > to) continue;
    expected += kind === undefined ? bucket.count : (bucket.by_kind[kind] ?? 0);
  }
  return Math.abs(expected - visible) <= Math.max(2, expected * RANGE_COVERAGE_TOLERANCE);
}

function dateOnlyUtcMs(date: string): number {
  const parts = date.split("-");
  return Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
}

function daysBetween(from: string, to: string): number {
  return Math.max(0, Math.round((dateOnlyUtcMs(to) - dateOnlyUtcMs(from)) / DAY_MS));
}

function padHour(hour: number): string {
  return String(hour).padStart(2, "0");
}

function firstOfNextMonth(date: string): string {
  const parts = date.split("-");
  return new Date(Date.UTC(Number(parts[0]), Number(parts[1]), 1)).toISOString().slice(0, 10);
}

function monthBucketStart(date: string, rangeFrom: string): string {
  if (date <= rangeFrom) return rangeFrom;
  const first = `${date.slice(0, 7)}-01`;
  return first < rangeFrom ? rangeFrom : first;
}

function activityTrendBuckets(
  range: TimeRange,
  bucket: ActivityTrendBucket,
): Array<{ key: string; date: string; label: string }> {
  if (bucket === "hour") {
    return Array.from({ length: 24 }, (_, hour) => {
      const label = `${padHour(hour)}:00`;
      return { key: `${range.from}T${padHour(hour)}`, date: `${range.from}T${padHour(hour)}`, label };
    });
  }

  if (bucket === "day") {
    const out: Array<{ key: string; date: string; label: string }> = [];
    for (let date = range.from; date <= range.to; date = shiftDateOnly(date, 1)) {
      out.push({ key: date, date, label: date });
    }
    return out;
  }

  if (bucket === "week") {
    const out: Array<{ key: string; date: string; label: string }> = [];
    for (let date = range.from; date <= range.to; date = shiftDateOnly(date, 7)) {
      out.push({ key: date, date, label: date });
    }
    return out;
  }

  const out: Array<{ key: string; date: string; label: string }> = [];
  for (let date = range.from; date <= range.to; date = firstOfNextMonth(date)) {
    out.push({ key: date, date, label: date.slice(0, 7) });
  }
  return out;
}

function activityTrendBucketKey(
  day: string,
  ms: number,
  range: TimeRange,
  bucket: ActivityTrendBucket,
  tz: string,
): string {
  if (bucket === "hour") return `${day}T${padHour(zonedHour(ms, tz))}`;
  if (bucket === "day") return day;
  if (bucket === "week") {
    const bucketOffset = Math.floor(daysBetween(range.from, day) / 7) * 7;
    return shiftDateOnly(range.from, bucketOffset);
  }
  return monthBucketStart(day, range.from);
}

// Smooth a per-bucket count series into plottable points: a centered moving
// average (the line) carried alongside the raw count (the dots), using a wider
// window for the denser daily bucket. Shared by every trend line so the
// aggregate and per-kind series are smoothed identically.
function smoothTrendSeries(
  buckets: Array<{ key: string; date: string; label: string }>,
  countByKey: ReadonlyMap<string, number>,
  bucket: ActivityTrendBucket,
): { points: ActivityTrendPoint[]; maxCount: number; maxAverage: number } {
  const raw = buckets.map((point) => ({ ...point, count: countByKey.get(point.key) ?? 0 }));
  let maxCount = 0;
  let maxAverage = 0;
  const radius = bucket === "day" ? 2 : 1;
  const points = raw.map((point, index) => {
    maxCount = Math.max(maxCount, point.count);
    const start = Math.max(0, index - radius);
    const end = Math.min(raw.length, index + radius + 1);
    const sum = raw.slice(start, end).reduce((acc, next) => acc + next.count, 0);
    const average = raw.length > 1 ? sum / (end - start) : point.count;
    maxAverage = Math.max(maxAverage, average);
    return { date: point.date, label: point.label, count: point.count, average };
  });
  return { points, maxCount, maxAverage };
}

export function buildActivityTrend(
  activities: readonly ActivityDTO[],
  range: TimeRange,
  tz: string = DEFAULT_TIMEZONE,
): ActivityTrend {
  const normalized = normalizeTimeRange(range);
  if (!normalized) {
    return {
      from: range.from,
      to: range.to,
      bucket: "day",
      points: [],
      total: 0,
      activeDays: 0,
      dayCount: 0,
      maxCount: 0,
      maxAverage: 0,
      busiest: null,
      byKind: [],
      byRepo: [],
      series: [],
    };
  }

  const days = daysBetween(normalized.from, normalized.to) + 1;
  // Weekly buckets stretch through the 1y preset (366 covers a leap-year span);
  // month is only for custom multi-year ranges.
  const bucket: ActivityTrendBucket = days <= 1 ? "hour" : days <= 31 ? "day" : days <= 366 ? "week" : "month";
  const buckets = activityTrendBuckets(normalized, bucket);
  const countByKey = new Map<string, number>();
  const chartTotalCountByKey = new Map<string, number>();
  // Per-kind bucket counts, so each kind can be plotted as its own line.
  const countByKeyByKind = new Map<string, Map<string, number>>();
  const chartTotalKinds = new Set<string>(ACTIVITY_SUMMARY_KINDS);
  const kindCounts = new Map<string, number>();
  const repoCounts = new Map<string, ActivityTrendRepoCount>();
  const activeDayKeys = new Set<string>();
  let total = 0;
  let chartTotal = 0;
  for (const a of activities) {
    const ms = timestampMs(a.occurred_at);
    if (ms === null) continue;
    const day = zonedDateOnly(ms, tz);
    if (day < normalized.from || day > normalized.to) continue;
    activeDayKeys.add(day);
    const key = activityTrendBucketKey(day, ms, normalized, bucket, tz);
    countByKey.set(key, (countByKey.get(key) ?? 0) + 1);
    if (chartTotalKinds.has(a.kind)) {
      chartTotalCountByKey.set(key, (chartTotalCountByKey.get(key) ?? 0) + 1);
      chartTotal += 1;
    }
    let kindKeys = countByKeyByKind.get(a.kind);
    if (!kindKeys) {
      kindKeys = new Map<string, number>();
      countByKeyByKind.set(a.kind, kindKeys);
    }
    kindKeys.set(key, (kindKeys.get(key) ?? 0) + 1);
    kindCounts.set(a.kind, (kindCounts.get(a.kind) ?? 0) + 1);
    const repoCountKey = repoKey(a.source_id, a.project_path);
    const repoCount = repoCounts.get(repoCountKey) ?? {
      source_id: a.source_id,
      project_path: a.project_path,
      count: 0,
    };
    repoCount.count += 1;
    repoCounts.set(repoCountKey, repoCount);
    total += 1;
  }

  const aggregate = smoothTrendSeries(buckets, countByKey, bucket);
  const points = aggregate.points;
  const maxCount = aggregate.maxCount;
  const maxAverage = aggregate.maxAverage;

  let busiest: ActivityTrendBusiest | null = null;
  for (const point of points) {
    if (point.count > (busiest?.count ?? 0)) {
      busiest = { date: point.date, label: point.label, count: point.count };
    }
  }

  const byKind = [...kindCounts.entries()]
    .map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));

  const byRepo = [...repoCounts.values()].sort(
    (a, b) =>
      b.count - a.count ||
      (a.project_path ?? "").localeCompare(b.project_path ?? "") ||
      a.source_id.localeCompare(b.source_id),
  );

  // The aggregate line first, then one line per kind in `byKind` (descending)
  // order so the legend and overlay share a stable, count-ranked sequence.
  const chartAggregate = smoothTrendSeries(buckets, chartTotalCountByKey, bucket);
  const series: ActivityTrendSeries[] = [
    {
      kind: "total",
      total: chartTotal,
      maxCount: chartAggregate.maxCount,
      maxAverage: chartAggregate.maxAverage,
      points: chartAggregate.points,
    },
    ...byKind.map(({ kind, count }) => {
      const smoothed = smoothTrendSeries(buckets, countByKeyByKind.get(kind) ?? new Map(), bucket);
      return { kind, total: count, maxCount: smoothed.maxCount, maxAverage: smoothed.maxAverage, points: smoothed.points };
    }),
  ];

  return {
    from: normalized.from,
    to: normalized.to,
    bucket,
    points,
    total,
    activeDays: activeDayKeys.size,
    dayCount: days,
    maxCount,
    maxAverage,
    busiest,
    byKind,
    byRepo,
    series,
  };
}

// The feed rows are virtualized at a FIXED height and clip their overflow, so
// these numbers are the budget the row's content has to fit inside — they are not
// cosmetic. A row is two lines, like a commit row: the title line, then the meta
// line with its chips inline. A phone row gives the title a second line. (It was
// 118px for a two-line title and a separate chip row, which left most rows half
// empty.) render-smoke measures the rendered content against the box so an
// under-budget value fails rather than silently clipping the meta off the bottom.
export const ACTIVITY_ROW_HEIGHT_PX = 60;
export const ACTIVITY_MOBILE_ROW_HEIGHT_PX = 82;
export const ACTIVITY_ROW_GAP_PX = 6;
export const ACTIVITY_OVERSCAN_ROWS = 8;
export const ACTIVITY_DEFAULT_VIEWPORT_PX = 640;
// The narrow-viewport breakpoint shared by the pages that swap a side-by-side
// layout for a segmented single-pane toggle on mobile: the Activity page (feed
// vs overview, and its taller feed rows) and the Graph page (list vs canvas).
// This one is genuinely about WIDTH — whether two panes fit beside each other —
// so it re-exports the narrow tier rather than the width-or-height compact tier.
// layout-tier.ts owns the number; re-exported here so existing consumers keep
// importing "where mobile begins" from one place. NOTE: this re-export is what
// pulls layout-tier.ts into the repo-root type-check program (via
// test/graph-neighborhood.test.ts), which has no DOM lib — which is why that
// module must stay DOM-free. Both ends of that coupling are labelled.
export { NARROW_VIEWPORT_QUERY as MOBILE_VIEWPORT_QUERY } from "./layout-tier.ts";

export interface ActivityVirtualRange {
  start: number;
  end: number;
  visibleCount: number;
  totalHeightPx: number;
}

export function activityVirtualRange({
  count,
  scrollTop,
  viewportHeight,
  rowHeight = ACTIVITY_ROW_HEIGHT_PX,
  rowGap = ACTIVITY_ROW_GAP_PX,
  overscan = ACTIVITY_OVERSCAN_ROWS,
}: {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight?: number;
  rowGap?: number;
  overscan?: number;
}): ActivityVirtualRange {
  const safeCount = Math.max(0, Math.trunc(Number.isFinite(count) ? count : 0));
  const safeRowHeight = Math.max(1, Number.isFinite(rowHeight) ? rowHeight : ACTIVITY_ROW_HEIGHT_PX);
  const safeRowGap = Math.max(0, Number.isFinite(rowGap) ? rowGap : ACTIVITY_ROW_GAP_PX);
  const rowStride = safeRowHeight + safeRowGap;
  const totalHeightPx = safeCount === 0 ? 0 : safeCount * rowStride - safeRowGap;
  if (safeCount === 0) {
    return { start: 0, end: 0, visibleCount: 0, totalHeightPx };
  }

  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewportHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : safeRowHeight);
  const safeOverscan = Math.max(0, Math.trunc(Number.isFinite(overscan) ? overscan : ACTIVITY_OVERSCAN_ROWS));
  const firstVisible = Math.min(safeCount - 1, Math.floor(safeScrollTop / rowStride));
  const viewportRows = Math.max(1, Math.ceil(safeViewportHeight / rowStride) + 1);
  const start = Math.max(0, firstVisible - safeOverscan);
  const end = Math.min(safeCount, firstVisible + viewportRows + safeOverscan);
  return { start, end, visibleCount: end - start, totalHeightPx };
}

// --- Commit timeline virtualization ---
// The commit log is variable-height: a row grows for a "Commits on <date>"
// separator and again when its body is expanded, so it can't use the fixed
// stride `activityVirtualRange` above. `buildCommitRows` lays out every row's
// offset/height once (replayable, pure), and `commitVirtualRange` walks that
// layout to pick the visible slice. The CommitTimeline component renders the
// slice; this is the pure math, kept here so it is testable and beside its
// fixed-height sibling.
export const COMMIT_ROW_BODY_HEIGHT_PX = 70;
// Narrow/portrait stacks the row (1-2 line title, wrapped meta with a branch
// chip, then the SHA + action buttons), so row height varies with content. The
// timeline measures each rendered row and uses the real height; this constant is
// only the estimate reserved for a narrow row until it is measured (a typical
// single-line-title card), kept close to the common case to minimize reflow.
export const COMMIT_ROW_BODY_HEIGHT_NARROW_PX = 124;
const COMMIT_DATE_SLOT_HEIGHT_PX = 22;
const COMMIT_ROW_GAP_PX = 8;
const COMMIT_EXPANDED_PANEL_CHROME_PX = 18;
const COMMIT_EXPANDED_PANEL_LINE_HEIGHT_PX = 18;
const COMMIT_EXPANDED_PANEL_MAIN_GAP_PX = 6;
export const COMMIT_DEFAULT_VIEWPORT_PX = 680;
const COMMIT_OVERSCAN_ROWS = 8;

// A row's calendar day and hour in a zone, remembered on the row. The Commits page
// reads them in up to eight passes over the same rows -- the list layout, per-day
// counts, a day-by-hour grid, a series per author -- and the rows are the
// contract's own objects, which outlive a render and a page switch.
//
// Keyed weakly, so a replaced contract takes its entries with it, and by zone,
// so changing the zone recomputes instead of returning yesterday's bucket.
type DayAndHour = ReturnType<typeof zonedDayAndHour>;
const activityDays = new WeakMap<ActivityDTO, { tz: string; parts: DayAndHour }>();

export function activityDayAndHour(a: ActivityDTO, tz: string): DayAndHour {
  let cached = activityDays.get(a);
  if (cached?.tz !== tz) activityDays.set(a, (cached = { tz, parts: zonedDayAndHour(a.occurred_at, tz) }));
  return cached.parts;
}

export interface CommitVirtualRow {
  commit: ActivityDTO;
  index: number;
  offset: number;
  height: number;
  showDate: boolean;
  body: string | null;
  expanded: boolean;
}

function estimateCommitBodyPanelHeight(body: string, narrow: boolean): number {
  const wrapWidth = narrow ? 44 : 96;
  const estimatedLines = body
    .split(/\r\n|\r|\n/)
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / wrapWidth)), 0);
  return COMMIT_EXPANDED_PANEL_CHROME_PX + estimatedLines * COMMIT_EXPANDED_PANEL_LINE_HEIGHT_PX;
}

export function buildCommitRows({
  commits,
  rowBodyHeight,
  expandedBodyId,
  measuredBodyHeights,
  timezone,
}: {
  commits: ActivityDTO[];
  rowBodyHeight: number;
  expandedBodyId: string | null;
  // Measured natural body height per commit id. The narrow/portrait layout
  // stacks variable content (1-2 line title, wrapped meta, branch chip, actions),
  // so the timeline measures each rendered row and feeds the real height back
  // here; `rowBodyHeight` is only the estimate used until a row is measured.
  // Desktop rows are uniform single-line, so the map stays empty there and the
  // fixed `rowBodyHeight` is used as-is.
  measuredBodyHeights: ReadonlyMap<string, number>;
  timezone: string;
}): { rows: CommitVirtualRow[]; totalHeightPx: number } {
  const rows: CommitVirtualRow[] = [];
  let offset = 0;
  let previousDateKey: string | null = null;
  const narrow = rowBodyHeight > COMMIT_ROW_BODY_HEIGHT_PX;

  commits.forEach((commit, index) => {
    const key = activityDayAndHour(commit, timezone)?.date ?? "unknown";
    // A TRANSITION marker, not a group header: the first row has no previous day
    // to differ from, so it carries none. Giving it one made the opening row 22px
    // taller than every other and pushed the whole list down against the digest
    // rail beside it -- the only thing misaligning the two columns. It was also
    // the least informative of the separators, since the range control above the
    // list already names the first day.
    const showDate = previousDateKey !== null && previousDateKey !== key;
    const body = commitBody(commit);
    const id = activityKey(commit);
    const expanded = body !== null && id === expandedBodyId;
    // A measured height wins for any row (collapsed or expanded). Until a row is
    // measured, estimate: expanded rows add the body panel; collapsed rows fall
    // back to the per-layout row-body height.
    const bodyHeight =
      measuredBodyHeights.get(id) ??
      (expanded
        ? rowBodyHeight + estimateCommitBodyPanelHeight(body, narrow) + COMMIT_EXPANDED_PANEL_MAIN_GAP_PX
        : rowBodyHeight);
    const height = bodyHeight + (showDate ? COMMIT_DATE_SLOT_HEIGHT_PX : 0) + COMMIT_ROW_GAP_PX;
    rows.push({ commit, index, offset, height, showDate, body, expanded });
    offset += height;
    previousDateKey = key;
  });

  return { rows, totalHeightPx: offset };
}

export function commitVirtualRange({
  rows,
  totalHeightPx,
  scrollTop,
  viewportHeight,
}: {
  // Only the geometry is read, so the Items list shares this.
  rows: readonly { offset: number; height: number }[];
  totalHeightPx: number;
  scrollTop: number;
  viewportHeight: number;
}): { start: number; end: number; totalHeightPx: number } {
  if (rows.length === 0) return { start: 0, end: 0, totalHeightPx: 0 };

  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewportHeight = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : COMMIT_DEFAULT_VIEWPORT_PX);
  const viewportBottom = safeScrollTop + safeViewportHeight;

  let firstVisible = 0;
  while (firstVisible < rows.length - 1 && rows[firstVisible]!.offset + rows[firstVisible]!.height <= safeScrollTop) {
    firstVisible += 1;
  }

  let endVisible = firstVisible;
  while (endVisible < rows.length && rows[endVisible]!.offset < viewportBottom) {
    endVisible += 1;
  }

  const start = Math.max(0, firstVisible - COMMIT_OVERSCAN_ROWS);
  const end = Math.min(rows.length, Math.max(endVisible, firstVisible + 1) + COMMIT_OVERSCAN_ROWS);
  return { start, end, totalHeightPx };
}

// --- Items list virtualization ---
// Item cards wrap, so every height is content-dependent. The page measures each
// card it renders; a card not rendered yet reserves this typical height.
export const ITEM_ROW_ESTIMATE_PX = 200;
export const ITEM_ROW_GAP_PX = 8;

// Every card's offset and height (its trailing gap included), in list order.
// `commitVirtualRange` picks the visible slice from it.
export function buildItemRows(
  items: readonly Pick<ItemDTO, "id">[],
  measuredHeights: ReadonlyMap<string, number>,
): { rows: { offset: number; height: number }[]; totalHeightPx: number } {
  let offset = 0;
  const rows = items.map((item) => {
    const row = { offset, height: (measuredHeights.get(item.id) ?? ITEM_ROW_ESTIMATE_PX) + ITEM_ROW_GAP_PX };
    offset += row.height;
    return row;
  });
  return { rows, totalHeightPx: offset };
}

function cleanText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function detailText(details: ActivityDTO["details"], key: string): string | null {
  if (!details || typeof details !== "object") return null;
  return cleanText(details[key]);
}

// A whole non-negative count from an activity's open `details` object. Anything
// else — a float, a negative, a numeric string, a missing key — is not a count
// the producer wrote, and coercing it would invent a number.
function detailCount(details: ActivityDTO["details"], key: string): number | null {
  if (!details || typeof details !== "object") return null;
  const value = details[key];
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function detailTextList(details: ActivityDTO["details"], key: string): string[] {
  if (!details || typeof details !== "object") return [];
  const value = details[key];
  if (Array.isArray(value)) return value.map(cleanText).filter((part): part is string => part !== null);
  const single = cleanText(value);
  return single ? [single] : [];
}

function shortSha(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed;
}

function shortRef(value: string | null): string | null {
  const ref = cleanText(value);
  return ref?.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "") ?? null;
}

export function displayKind(kind: string | null | undefined): string | null {
  const k = cleanText(kind);
  if (!k) return null;
  if (k === "change_request") return "change request";
  return k.replace(/_/g, " ");
}

// Short label for a change_request's review-thread state, or null when there is
// nothing to show (no threads, or count unavailable). A glanceable summary, NOT
// a per-event fact — it reflects the target item's state as of its last sync.
export function reviewThreadsLabel(threads: ReviewThreadsDTO | null | undefined): string | null {
  if (!threads || threads.total <= 0) return null;
  return threads.open > 0 ? `${threads.open} open thread${threads.open === 1 ? "" : "s"}` : "threads resolved";
}

function validInstant(value: string | null | undefined): { value: string; ms: number } | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? { value, ms } : null;
}

function reviewThreadCommentInstant(comment: ReviewThreadDTO["comments"][number]): { value: string; ms: number } | null {
  return validInstant(comment.updated_at) ?? validInstant(comment.created_at);
}

export function reviewThreadDisplayTime(thread: ReviewThreadDTO): string | null {
  // `last_comment_at` is the source-captured TRUE newest-comment instant — it is
  // independent of the `comments` preview, which holds only the OLDEST
  // `comments_total` rows and so omits the newest comment of a long thread. Seed
  // the recency key with it (the primary signal), then still let a preview
  // comment raise it (e.g. an in-preview comment edited after that instant).
  // Falls back to scanning the preview, then the sync-observation `last_seen_at`,
  // for a pre-4.3.0 payload that carries no `last_comment_at`.
  let latest = validInstant(thread.last_comment_at);
  for (const comment of thread.comments) {
    const candidate = reviewThreadCommentInstant(comment);
    if (candidate && (!latest || candidate.ms > latest.ms)) latest = candidate;
  }
  return latest?.value ?? thread.last_seen_at;
}

// --- Reviews list order -----------------------------------------------------
//
// The Reviews inbox sorts two ways. "recent" (the default) orders strictly by
// latest comment time across every source, so GitHub and GitLab interleave by
// recency — what a reviewer scanning "what happened lately" expects, and what
// every other list view already does. "grouped" keeps the legacy grouped layout:
// unresolved-first, then bucketed by repo and the change request each thread hangs off.
// The buckets only LOOK chronological within one repo (higher item iid ≈ newer
// item) — a correlation that breaks the moment two repos or two sources mix.
export type ReviewSort = "recent" | "grouped";

export const DEFAULT_REVIEW_SORT: ReviewSort = "recent";

// Normalize the ?reviewSort route token. Only "grouped" leaves the default, so
// an absent / empty / unknown value (and the explicit "recent") all land on
// recency — keeping the URL clean for the common case.
export function reviewSortFromRoute(value: string | null | undefined): ReviewSort {
  return value === "grouped" ? "grouped" : "recent";
}

// Recency order: newest synced comment first, GLOBALLY across sources. Ties
// (e.g. two threads that both fall back to a last_seen_at from the same sweep)
// break on a stable, deterministic chain — repo, then item iid, then thread id —
// so the list never wobbles between renders. Unresolved-vs-resolved is NOT a
// sort key here: it is a visible filter (the review lens) and a row accent, so
// recency stays the single ordering axis.
export function compareReviewThreadsRecent(a: ReviewThreadDTO, b: ReviewThreadDTO): number {
  const aMs = reviewThreadTimeMs(a);
  const bMs = reviewThreadTimeMs(b);
  if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
  if (aMs !== null && bMs === null) return -1;
  if (aMs === null && bMs !== null) return 1;
  const repo = (a.project_path ?? "").localeCompare(b.project_path ?? "");
  if (repo !== 0) return repo;
  const target = (b.target_iid ?? 0) - (a.target_iid ?? 0);
  if (target !== 0) return target;
  return a.id.localeCompare(b.id);
}

function reviewThreadTimeMs(thread: ReviewThreadDTO): number | null {
  return timestampMs(reviewThreadDisplayTime(thread));
}

function compareReviewThreadTimesDesc(aMs: number | null, bMs: number | null): number {
  if (aMs !== null && bMs !== null && aMs !== bMs) return bMs - aMs;
  if (aMs !== null && bMs === null) return -1;
  if (aMs === null && bMs !== null) return 1;
  return 0;
}

function reviewThreadGroupKey(thread: ReviewThreadDTO): string {
  return thread.target_ref;
}

function reviewThreadGroupRecency(threads: readonly ReviewThreadDTO[]): Map<string, number | null> {
  const recency = new Map<string, number | null>();
  for (const thread of threads) {
    const key = reviewThreadGroupKey(thread);
    const ms = reviewThreadTimeMs(thread);
    if (!recency.has(key)) {
      recency.set(key, ms);
      continue;
    }
    const prev = recency.get(key);
    if (ms !== null && (prev == null || ms > prev)) {
      recency.set(key, ms);
    }
  }
  return recency;
}

function compareReviewThreadsGroupedWithRecency(a: ReviewThreadDTO, b: ReviewThreadDTO, groupRecency?: ReadonlyMap<string, number | null>): number {
  if (a.is_resolved !== b.is_resolved) return a.is_resolved ? 1 : -1;
  const recency = compareReviewThreadTimesDesc(
    groupRecency?.get(reviewThreadGroupKey(a)) ?? reviewThreadTimeMs(a),
    groupRecency?.get(reviewThreadGroupKey(b)) ?? reviewThreadTimeMs(b),
  );
  if (recency !== 0) return recency;
  const source = a.source_id.localeCompare(b.source_id);
  if (source !== 0) return source;
  const repo = (a.project_path ?? "").localeCompare(b.project_path ?? "");
  if (repo !== 0) return repo;
  const target = (b.target_iid ?? 0) - (a.target_iid ?? 0);
  if (target !== 0) return target;
  const path = (a.path ?? "").localeCompare(b.path ?? "");
  if (path !== 0) return path;
  const threadTime = compareReviewThreadTimesDesc(reviewThreadTimeMs(a), reviewThreadTimeMs(b));
  if (threadTime !== 0) return threadTime;
  return a.id.localeCompare(b.id);
}

// Grouped order fallback for individual thread comparisons. Passing the visible
// thread collection to `reviewThreadComparator("grouped", threads)` enables the
// full target-group recency behavior; this direct comparator falls back to each
// thread's own recency when no collection is available.
export function compareReviewThreadsGrouped(a: ReviewThreadDTO, b: ReviewThreadDTO): number {
  return compareReviewThreadsGroupedWithRecency(a, b);
}

export function reviewThreadComparator(sort: ReviewSort, threads?: readonly ReviewThreadDTO[]): (a: ReviewThreadDTO, b: ReviewThreadDTO) => number {
  if (sort !== "grouped") return compareReviewThreadsRecent;
  if (!threads) return compareReviewThreadsGrouped;
  const groupRecency = reviewThreadGroupRecency(threads);
  return (a, b) => compareReviewThreadsGroupedWithRecency(a, b, groupRecency);
}

export interface ReviewResolution {
  by: string | null; // resolver login, or null when the contract didn't capture one
  outdated: boolean; // resolved on a since-changed diff (the thread is stale)
  label: string; // ready-to-render text, echoing the resolver when known
}

// The resolution state to echo at the END of a thread's comment chain (mirroring
// the providers' "X marked this conversation as resolved" trailing event). Returns
// null for an open thread, so the detail renders no row. The contract carries no
// resolved_at, so this is intentionally timeless — it names who resolved it, not
// when. Pairs with the detail header, which shows the same resolver up top.
export function reviewResolution(thread: ReviewThreadDTO): ReviewResolution | null {
  if (!thread.is_resolved) return null;
  const trimmed = thread.resolved_by?.trim();
  const by = trimmed ? trimmed : null;
  return {
    by,
    outdated: thread.is_outdated === true,
    label: by ? `Resolved by @${by}` : "Marked as resolved",
  };
}

// Stable composite key for an activity row (React keys, expanded-row tracking).
// Reconstructs the `source_id|external_id` identity that the contract dropped as
// a redundant `id` field in 4.0.0 (source_id never contains '|', external_id is
// unique per source — so the pair is globally unique).
export function activityKey(a: Pick<ActivityDTO, "source_id" | "external_id">): string {
  return `${a.source_id}|${a.external_id}`;
}

// Does an item satisfy the review-thread lens? "threads" = has any resolvable
// review thread; "unresolved" = at least one still open. OR across the selected
// values (empty set = no constraint). A point-in-time, change_request-level
// signal — issues and unreported rows carry no review_threads, so never match.
export function itemReviewMatches(it: ItemDTO, reviews: ReadonlySet<string>): boolean {
  if (reviews.size === 0) return true;
  const rt = it.review_threads;
  if (!rt) return false;
  if (reviews.has("threads") && rt.total > 0) return true;
  if (reviews.has("unresolved") && rt.open > 0) return true;
  return false;
}

// Is this a review activity whose TARGET change_request still has open review
// threads? Resolved against the current item set, so it reflects the change request's
// state as of the last sync (not the moment of the review event). Backs the
// Activity "unresolved only" toggle.
export function reviewActivityIsUnresolved(a: ActivityDTO, itemsById: ReadonlyMap<string, ItemDTO>): boolean {
  if (a.kind !== "review" || !a.target_ref) return false;
  const rt = itemsById.get(a.target_ref)?.review_threads;
  return !!rt && rt.open > 0;
}

const wholeQueryWorkItemNumber = (query: string): string | null => /^(\d+)$/.exec(query)?.[1] ?? null;

export function itemMatches(it: ItemDTO, f: Filters): boolean {
  if (f.sources.size && !f.sources.has(it.source_id)) return false;
  if (f.states.size && !f.states.has(it.state)) return false;
  if (f.kinds.size && !f.kinds.has(it.kind)) return false;
  if (f.repos.size && !(it.project_path != null && f.repos.has(it.project_path))) return false;
  if (!itemReviewMatches(it, f.reviews)) return false;
  const q = f.search.trim().toLowerCase();
  if (q) {
    const wholeQueryNumber = wholeQueryWorkItemNumber(q);
    if (wholeQueryNumber !== null) return it.iid != null && String(it.iid) === wholeQueryNumber;
    // iid is intentionally NOT in the hay — it is matched ONLY via the exact
    // whole-query number above or explicit #number term below. Putting it in
    // the hay would reintroduce substring collisions between identifiers.
    const hay = [it.title, it.author, it.project_path, it.external_id, ...it.labels.map((l) => l.name)]
      .filter((s): s is string => !!s)
      .join(" ")
      .toLowerCase();
    // AND across whitespace-separated terms. A number term is an explicit work
    // item number — matched EXACTLY against iid; every other term is a
    // case-insensitive substring of the hay. This lets a hand-typed repo+number
    // search pin exactly one item, while staying backward compatible for a plain
    // single-word search.
    for (const term of q.split(/\s+/)) {
      const num = /^#(\d+)$/.exec(term);
      if (num) {
        if (it.iid == null || String(it.iid) !== num[1]) return false;
      } else if (!hay.includes(term)) {
        return false;
      }
    }
  }
  return true;
}

export function activityMatches(a: ActivityDTO, f: Filters): boolean {
  if (f.sources.size && !f.sources.has(a.source_id)) return false;
  if (f.kinds.size && !f.kinds.has(a.kind)) return false;
  const q = f.search.trim().toLowerCase();
  if (q) {
    const wholeQueryNumber = wholeQueryWorkItemNumber(q);
    if (wholeQueryNumber !== null) return a.target_iid != null && String(a.target_iid) === wholeQueryNumber;
    const details = a.details ? JSON.stringify(a.details) : "";
    // action/kind are included so action-only terms ("approved", "merged",
    // "force pushed") still match after 4.0.0 dropped `summary`, which used to
    // carry that prose. The query is term-by-term substring, so "force pushed"
    // matches "force_pushed" (both "force" and "pushed" are substrings).
    const hay = [a.title, a.actor, a.project_path, a.target_kind, a.target_ref, a.action, a.kind, details]
      .filter((s): s is string => !!s)
      .join(" ")
      .toLowerCase();
    for (const term of q.split(/\s+/)) {
      const num = /^#(\d+)$/.exec(term);
      if (num) {
        if (a.target_iid == null || String(a.target_iid) !== num[1]) return false;
      } else if (!hay.includes(term)) {
        return false;
      }
    }
  }
  return true;
}

// Split a route field into a SET of trimmed values. A drill-down link may carry
// one value ("review") or a comma list ("closed,merged"); the Activity content
// filter AND its facet chips both read through here, so a single drill-down
// value and a multi-select chip set parse identically. `nav.ts` owns the
// dim<->route-field mapping that produces and consumes these fields.
export function routeList(value: string | null): Set<string> {
  return new Set((value ?? "").split(",").map((part) => part.trim()).filter(Boolean));
}

export function activityRouteMatches(a: ActivityDTO, route: Pick<HashRoute, "source" | "repo" | "kind" | "action">): boolean {
  const sources = routeList(route.source);
  if (sources.size && !sources.has(a.source_id)) return false;
  const repos = routeList(route.repo);
  if (repos.size && !(a.project_path != null && repos.has(a.project_path))) return false;
  const kinds = routeList(route.kind);
  if (kinds.size && !kinds.has(a.kind)) return false;
  const actions = routeList(route.action);
  if (actions.size && !actions.has(a.action)) return false;
  return true;
}

// The Commits page is a focused SCM log over the Activity feed's `commit`
// records. Commit linking, the short SHA, message, author, and repo already ride
// on ActivityDTO, so the UI can render a provider-neutral log without a new
// contract surface.
export function isCommitActivity(a: ActivityDTO): boolean {
  return a.kind === "commit";
}

export function commitSha(activity: ActivityDTO): string | null {
  return detailText(activity.details, "sha");
}

export function commitShortSha(activity: ActivityDTO): string | null {
  return shortSha(commitSha(activity));
}

export function commitMessage(activity: ActivityDTO): string {
  return cleanText(activity.title) ?? detailText(activity.details, "message") ?? "Untitled commit";
}

export function commitBody(activity: ActivityDTO): string | null {
  return detailText(activity.details, "body");
}

export interface CommitStats {
  additions: number;
  deletions: number;
}

// The commit's line counts, or null when the row does not carry them.
//
// Null is the common case and means UNKNOWN, not "changed nothing": the
// producer emits the pair only when it could read it, and never for a merge
// commit (whose counts are measured against the first parent, so summing a
// range would double-count the merged branch — see docs/CONTRACT.md). Callers
// render nothing for null rather than `+0 −0`.
//
// The pair is all-or-nothing here too: a payload carrying only one half is
// treated as no counts, so a caller never has to reason about half a diffstat.
export function commitStats(activity: ActivityDTO): CommitStats | null {
  const additions = detailCount(activity.details, "additions");
  const deletions = detailCount(activity.details, "deletions");
  return additions === null || deletions === null ? null : { additions, deletions };
}

// Branch/ref membership is optional contract detail. Producers may emit the
// default commit feed branch as `ref`/`branch`; fixtures and future richer
// producers can carry `refs`/`branches` for multi-branch membership.
// The keys a commit's branch membership can arrive under. commitBranches reads
// them as a literal spread rather than mapping over this list: it runs once per
// row for every branch ranking, and the mapped form measured a third slower at
// 25,000 rows. commitOnDefaultBranch loops over the list, where an early exit
// is the point.
const COMMIT_REF_KEYS = ["ref", "refs", "branch", "branches"] as const;

const branchesByCommit = new WeakMap<ActivityDTO, readonly string[]>();

// Remembered on the row like its day: the filters, the rail, the overview and the
// links each ask for every commit's branches when the Commits page opens (#951).
export function commitBranches(activity: ActivityDTO): readonly string[] {
  let branches = branchesByCommit.get(activity);
  if (!branches) branchesByCommit.set(activity, (branches = readCommitBranches(activity)));
  return branches;
}

function readCommitBranches(activity: ActivityDTO): string[] {
  const refs = [
    ...detailTextList(activity.details, "ref"),
    ...detailTextList(activity.details, "refs"),
    ...detailTextList(activity.details, "branch"),
    ...detailTextList(activity.details, "branches"),
  ];
  const out: string[] = [];
  for (const raw of refs) {
    const ref = shortRef(raw);
    if (ref && !out.includes(ref)) out.push(ref);
  }
  return out.sort();
}

// Whether the commit is a merge (more than one parent). The producer writes
// `details.merge: true` for those and omits the key otherwise (contract 4.8.1),
// so only the literal `true` counts: an older producer's row is simply "not
// known to be a merge", and nothing else in a `details` bag is a claim.
export function commitIsMerge(activity: ActivityDTO): boolean {
  return activity.details?.merge === true;
}

// The repository's default branch as the producer read it (contract 4.8.1), or
// null when the row does not say. `details.branch` cannot stand in for it: that
// is the commit's PRIMARY branch, which for a commit that lives only on a side
// branch is the side branch.
export function commitDefaultBranch(activity: ActivityDTO): string | null {
  return shortRef(detailText(activity.details, "default_branch"));
}

// Three answers, not two: on the default branch, off it, or — for a row that
// names no default branch — unknown. Callers that count a share leave the
// unknown rows out of the base rather than filing them under "side branch".
//
// A membership test with an early exit, not `commitBranches(...).includes`:
// this runs once per row for the landing share and the branch split, and
// building, de-duplicating and sorting every row's branch list to look one name
// up cost three times as much at 25,000 rows.
export function commitOnDefaultBranch(activity: ActivityDTO): boolean | null {
  const defaultBranch = commitDefaultBranch(activity);
  if (defaultBranch === null) return null;
  const details = activity.details;
  if (!details || typeof details !== "object") return false;
  for (const key of COMMIT_REF_KEYS) {
    const value = details[key];
    if (Array.isArray(value)) {
      for (const entry of value) if (shortRef(typeof entry === "string" ? entry : null) === defaultBranch) return true;
    } else if (typeof value === "string" && shortRef(value) === defaultBranch) {
      return true;
    }
  }
  return false;
}

// The change request (PR/MR) a commit belongs to, as the producer reports it
// (contract 4.8.2). Three answers, and the difference matters: a link, `null`
// for "the producer looked and there is none", and `undefined` for "the
// producer could not look" -- a row from an older producer, a failed lookup, or
// a provider that can only resolve the commits a change request landed as. A
// pane that counts commits WITHOUT a change request counts the nulls and leaves
// the undefineds out; treating them alike would call every unknown a direct
// push.
//
// `ref` is the item's immutable identity and is what makes it a link; `iid` is
// only the number to show, so a link with no usable number is still a link.
export interface CommitChangeRequestLink {
  ref: string;
  iid: number | null;
}

export function commitChangeRequest(activity: ActivityDTO): CommitChangeRequestLink | null | undefined {
  const details = activity.details;
  if (!details || typeof details !== "object" || !("change_request" in details)) return undefined;
  const link = details.change_request;
  if (link === null) return null;
  if (typeof link !== "object" || Array.isArray(link)) return undefined;
  const { ref, iid } = link as { ref?: unknown; iid?: unknown };
  if (typeof ref !== "string" || ref.length === 0) return undefined;
  return { ref, iid: typeof iid === "number" && Number.isInteger(iid) && iid > 0 ? iid : null };
}

// A commit's change request as a pane can draw it: the link joined with the
// item, when the item is in the loaded window. Nothing about the item is
// invented when it is not -- the number is then all there is, and `state` stays
// null rather than defaulting to something that reads as a fact.
export interface ChangeRequestView {
  ref: string;
  // The link's number, or the item's when the link carried none.
  iid: number | null;
  // "#749" on GitHub, "!12" on GitLab; "change request" when no number is known.
  label: string;
  title: string | null;
  state: ItemDTO["state"] | null;
  draft: boolean;
  reviewState: ItemDTO["review_state"];
  ciState: ItemDTO["ci_state"];
  createdAt: string | null;
  mergedAt: string | null;
  // The provider page, when the item is loaded.
  url: string | null;
  // Whether the item is one of the Items page's own rows. A support row (an
  // item emitted only because a commit points at it) is loaded, so its title
  // and state are known, but the Items page does not list it.
  primary: boolean;
}

// A change request ready to draw: the view, where its number leads, and whether
// that is off-site. One shape for the row chip, the detail row and the pane, so
// the three cannot drift apart. Built by nav.changeRequestDestination.
export interface ResolvedChangeRequest {
  view: ChangeRequestView;
  href: string | null;
  external: boolean;
}

export function changeRequestView(link: CommitChangeRequestLink, item: ItemDTO | undefined, providerKind: string | undefined): ChangeRequestView {
  const number = link.iid ?? item?.iid ?? null;
  return {
    ref: link.ref,
    iid: number,
    label: number === null ? "change request" : `${providerKind === "gitlab" ? "!" : "#"}${number}`,
    title: cleanText(item?.title),
    state: item?.state ?? null,
    draft: item?.is_draft === true,
    reviewState: item?.review_state ?? null,
    ciState: item?.ci_state ?? null,
    createdAt: item?.created_at ?? null,
    mergedAt: item?.merged_at ?? null,
    url: cleanText(item?.url),
    primary: item ? itemIsPrimaryWindow(item) : false,
  };
}

// How long something took, in its largest whole unit: "42m", "6h", "2d". Null
// for an unusable or backwards pair, so a caller shows nothing rather than a
// negative span.
export function spanLabel(fromIso: string | null | undefined, toIso: string | null | undefined): string | null {
  const from = fromIso ? Date.parse(fromIso) : NaN;
  const to = toIso ? Date.parse(toIso) : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
  const minutes = Math.floor((to - from) / 60_000);
  if (minutes < 1) return "under 1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export interface CommitRef {
  name: string;
  isDefault: boolean;
}

// A commit's branches for display: the default branch first and marked, the
// rest alphabetical. commitBranches is alphabetical throughout, which suits a
// filter's option list but put `main` behind every `feat/*` on a row that only
// has room to show two.
export function commitRefs(activity: ActivityDTO): CommitRef[] {
  const defaultBranch = commitDefaultBranch(activity);
  const refs = commitBranches(activity).map((name) => ({ name, isDefault: name === defaultBranch }));
  return [...refs.filter((ref) => ref.isDefault), ...refs.filter((ref) => !ref.isDefault)];
}

// The Commits page filters by repo and, when the contract carries branch refs,
// by exact branch. Repo and branch are exact matches because both controls offer
// closed option sets; a stale URL value intentionally narrows to zero rows.
// `author` joined them when the digest rail made the author list clickable, and
// follows the same exact-match rule for the same reason: the rail only ever
// offers authors it counted from the loaded rows.
//
// Facets are named rather than positional. They were positional while there were
// two; at four, every call site that skips one reads as a run of bare `null`s and
// the reader has to count argument positions to see which facet each blanks.
export type CommitFilter = {
  repo?: string | null;
  branch?: string | null;
  source?: string | null;
  author?: string | null;
  // Every raw `actor` string the selected author covers, when the contract's
  // actor directory (4.7.0+) resolved `author` to a merged identity. `author`
  // stays the canonical display name — it is what the URL carries and what the
  // rail row is labeled — but the feed stores raw strings, so one identity has
  // to match several of them. Absent/empty falls back to exact `author`
  // equality, which is the pre-4.7.0 behavior and what an unmerged name needs.
  authorActors?: readonly string[] | null;
  // Leave merge commits out. A view preference rather than a facet: it applies
  // to the list and to every facet source alike, because a merge is not a
  // place to go — it is a kind of row the reader has asked not to see.
  hideMerges?: boolean;
};

export function filterCommits(activities: ActivityDTO[], filter: CommitFilter = {}): ActivityDTO[] {
  const repo = filter.repo?.trim() || null;
  const branch = filter.branch?.trim() || null;
  const source = filter.source?.trim() || null;
  const author = filter.author?.trim() || null;
  const authorActors = filter.authorActors?.length ? new Set(filter.authorActors) : null;
  const hideMerges = filter.hideMerges === true;
  return activities.filter(
    (a) =>
      isCommitActivity(a) &&
      (!hideMerges || !commitIsMerge(a)) &&
      (source === null || a.source_id === source) &&
      (repo === null || a.project_path === repo) &&
      (branch === null || commitBranches(a).includes(branch)) &&
      // Trimmed on BOTH sides. The rail ranks and labels authors on the trimmed
      // actor, so comparing against the raw field here made a padded actor rank
      // in Top authors and then filter to nothing when clicked.
      (author === null ||
        (authorActors ? authorActors.has(a.actor?.trim() ?? "") : (a.actor?.trim() ?? null) === author)),
  );
}

// The repo options the Commits page's typeahead suggests: only repos that
// actually have a commit in the loaded window (so we never suggest an empty
// repo), each with its commit count and source for the option label. Sorted by
// count desc, then path, so the busiest repo is the first suggestion.
export interface CommitRepoOption {
  project_path: string;
  source_id: string;
  count: number;
}

export interface CommitBranchOption {
  branch: string;
  count: number;
}

export function commitRepoOptions(commits: ActivityDTO[]): CommitRepoOption[] {
  const byPath = new Map<string, CommitRepoOption>();
  for (const c of commits) {
    if (!isCommitActivity(c) || !c.project_path) continue;
    const key = repoKey(c.source_id, c.project_path);
    const existing = byPath.get(key);
    if (existing) existing.count += 1;
    else byPath.set(key, { project_path: c.project_path, source_id: c.source_id, count: 1 });
  }
  return [...byPath.values()].sort((a, b) => b.count - a.count || a.project_path.localeCompare(b.project_path) || a.source_id.localeCompare(b.source_id));
}

export function commitBranchOptions(commits: ActivityDTO[]): CommitBranchOption[] {
  const byBranch = new Map<string, CommitBranchOption>();
  for (const c of commits) {
    if (!isCommitActivity(c)) continue;
    for (const branch of commitBranches(c)) {
      const existing = byBranch.get(branch);
      if (existing) existing.count += 1;
      else byBranch.set(branch, { branch, count: 1 });
    }
  }
  return [...byBranch.values()].sort((a, b) => b.count - a.count || a.branch.localeCompare(b.branch));
}

export interface ResolvedEdge {
  edge: EdgeDTO;
  from: ItemDTO | null; // null = endpoint in an untracked project (cross-repo)
  to: ItemDTO | null;
}

export interface GraphNeighborhoodNode {
  ref: string;
  hop: number;
  item: ItemDTO | null;
}

export type GraphNeighborhoodLimitReason = "depth" | "nodes" | "edges";

export interface GraphNeighborhoodResponse {
  schema: "symphony-board-graph-neighborhood/1";
  generated_at: string;
  focus_ref: string;
  requested_depth: number;
  reached_depth: number;
  complete: boolean;
  limit_reasons: GraphNeighborhoodLimitReason[];
  limits: { max_depth: number; max_nodes: number; max_edges: number };
  counts: { nodes: number; edges: number };
  nodes: GraphNeighborhoodNode[];
  edges: EdgeDTO[];
}

export function focusNeighborhoodNodes(
  nodes: readonly GraphNeighborhoodNode[],
  focusRef: string,
  filteredEdges: readonly ResolvedEdge[],
): GraphNeighborhoodNode[] {
  const retained = new Set<string>([focusRef]);
  for (const { edge } of filteredEdges) {
    retained.add(edge.from);
    retained.add(edge.to);
  }
  return nodes.filter((node) => retained.has(node.ref));
}

// Whether these edges make `ref` a program tracker: it has a `parent` edge to
// another item (the rule program.ts builds a rollup from). Read over edges the
// viewer can see, it is the one test behind both loading a program scope and
// drawing a program view, so the two cannot disagree.
export function graphFocusIsTracker(edges: Iterable<EdgeDTO>, ref: string): boolean {
  for (const edge of edges) if (edge.type === "parent" && edge.from === ref && edge.to !== ref) return true;
  return false;
}

// A focus response under the persistent visibility choices: an item in a hidden
// repo or source leaves with its edges. The focus itself and untracked
// endpoints always stay.
export function visibleGraphNeighborhood(
  response: GraphNeighborhoodResponse,
  hiddenRepos: ReadonlySet<string>,
  hiddenSources: ReadonlySet<string> = new Set(),
): { nodes: GraphNeighborhoodNode[]; edges: ResolvedEdge[] } {
  const nodes = response.nodes.filter((node) => {
    if (node.ref === response.focus_ref || node.item === null) return true;
    return !hiddenSources.has(node.item.source_id) && !hiddenRepos.has(repoKey(node.item.source_id, node.item.project_path));
  });
  const trackedIds = new Set(response.nodes.filter((node) => node.item !== null).map((node) => node.ref));
  const visibleItems = nodes.map((node) => node.item).filter((item): item is ItemDTO => item !== null);
  const byId = new Map(visibleItems.map((item) => [item.id, item]));
  const edges = resolveEdgeList(response.edges, byId).filter((re) => {
    if (trackedIds.has(re.edge.from) && !byId.has(re.edge.from)) return false;
    if (trackedIds.has(re.edge.to) && !byId.has(re.edge.to)) return false;
    return true;
  });
  return { nodes, edges };
}

// graphFocusIsTracker for a server response: its focus, over the edges the
// viewer can see. A tracker whose children are all in hidden repos or sources
// is not one here, whatever the response holds.
export function graphResponseIsTracker(
  response: GraphNeighborhoodResponse,
  hiddenRepos: ReadonlySet<string>,
  hiddenSources: ReadonlySet<string> = new Set(),
): boolean {
  const visible = visibleGraphNeighborhood(response, hiddenRepos, hiddenSources);
  return graphFocusIsTracker(visible.edges.map((re) => re.edge), response.focus_ref);
}

export interface GraphFocusRequest {
  // The view the route asks for; only a tracker has a program to show.
  scope: GraphFocusScope;
  // The loaded window already shows the focus as a tracker.
  loadedTracker: boolean;
  // graphResponseIsTracker under the viewer's visibility choices.
  isTracker: (response: GraphNeighborhoodResponse) => boolean;
}

// What a focused item's server load came to. `scope` is the scope `result` was
// loaded for (a response does not say so itself). A `fallback` carries the
// message the focus view shows: without a result the view is drawn from loaded
// items, with one from a neighbourhood that stands in for the program.
export interface GraphFocusLoad {
  scope: GraphFocusScope;
  result: GraphNeighborhoodResponse | null;
  status: "ready" | "fallback";
  message: string | null;
}

// Load a focused item's Graph data through `fetchScope`. A tracker loads its
// program scope: in one request when the loaded window already shows its
// children, else after its neighbourhood shows them. A program response with no
// visible child counts as a failed request, so a held program can always be
// drawn. Never rejects; a caller that aborted the fetch ignores the outcome.
export async function loadGraphFocus(
  request: GraphFocusRequest,
  fetchScope: (scope: GraphFocusScope) => Promise<GraphNeighborhoodResponse>,
): Promise<GraphFocusLoad> {
  const wantsProgram = request.scope === "program";
  const reason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
  const ready = (scope: GraphFocusScope, result: GraphNeighborhoodResponse): GraphFocusLoad => ({ scope, result, status: "ready", message: null });
  const fetchProgram = async (): Promise<GraphNeighborhoodResponse> => {
    const program = await fetchScope("program");
    if (!request.isTracker(program)) throw new Error("graph program: no children returned");
    return program;
  };
  try {
    if (wantsProgram && request.loadedTracker) return ready("program", await fetchProgram());
    const neighborhood = await fetchScope("neighborhood");
    if (!wantsProgram || !request.isTracker(neighborhood)) return ready("neighborhood", neighborhood);
    try {
      return ready("program", await fetchProgram());
    } catch (cause) {
      // A server that predates the program scope ends here. Its neighbourhood
      // answer holds the children, but not every edge that decides their status.
      return {
        scope: "neighborhood",
        result: neighborhood,
        status: "fallback",
        message: `Could not load the program (${reason(cause)}); showing it from the loaded neighborhood, which may miss what blocks or closes a child.`,
      };
    }
  } catch (cause) {
    return {
      scope: "neighborhood",
      result: null,
      status: "fallback",
      message: `Could not load full relationship history (${reason(cause)}); showing ${wantsProgram && request.loadedTracker ? "the program from loaded items" : "loaded direct relations"}.`,
    };
  }
}

export function resolveEdgeList(edges: readonly EdgeDTO[], byId: ReadonlyMap<string, ItemDTO>): ResolvedEdge[] {
  return edges.map((edge) => ({
    edge,
    from: byId.get(edge.from) ?? null,
    to: byId.get(edge.to) ?? null,
  }));
}

export function resolveEdges(env: ContractEnvelope, byId: Map<string, ItemDTO>): ResolvedEdge[] {
  return resolveEdgeList(env.edges, byId);
}

// An edge passes the filter if either resolved endpoint passes (so a cross-repo
// link whose tracked side matches still shows). An edge with both endpoints
// untracked always shows (we cannot filter what we cannot resolve).
export function edgeMatches(re: ResolvedEdge, f: Filters): boolean {
  const ends = [re.from, re.to].filter((x): x is ItemDTO => x !== null);
  if (ends.length === 0) return true;
  return ends.some((it) => itemMatches(it, f));
}

// --- repo visibility (Settings page) ------------------------------------
//
// A persistent, repo-level PRE-FILTER applied before the transient facet
// filters above. The unit is a repo = (source_id, project_path); the Settings
// page persists the choice in localStorage. We track HIDDEN keys (not the
// visible set) so a repo that first appears in a later sync defaults to visible
// — "everything visible" stays the default as the data grows.

export interface RepoOption {
  key: string; // stable id, also the localStorage unit
  source_id: string;
  project_path: string | null;
  count: number; // items in this repo
  // Latest activity instant for the repo (from repo_metrics.data_quality), or
  // null when no activity row carries a parseable timestamp / no metric exists.
  last_activity_at: string | null;
}

// Stable key for a repo — used both to dedupe rows and as the localStorage unit.
// Encoded as a JSON tuple so two distinct (source_id, project_path) pairs can
// never collide, whatever characters either field contains (and a null path
// stays distinct from an empty-string path).
export const repoKey = (source_id: string, project_path: string | null): string =>
  JSON.stringify([source_id, project_path]);

// Distinct repos present in the contract's items, with counts, sorted by source
// then path — the rows the Settings page renders. Derived over the FULL item
// set so a hidden repo still appears and can be re-enabled.
export function deriveRepos(items: ItemDTO[]): RepoOption[] {
  const byKey = new Map<string, RepoOption>();
  for (const it of items) {
    const key = repoKey(it.source_id, it.project_path);
    const cur = byKey.get(key);
    if (cur) cur.count++;
    else byKey.set(key, { key, source_id: it.source_id, project_path: it.project_path, count: 1, last_activity_at: null });
  }
  return [...byKey.values()].sort(
    (a, b) => a.source_id.localeCompare(b.source_id) || (a.project_path ?? "").localeCompare(b.project_path ?? ""),
  );
}

export function deriveRepoOptions(env: ContractEnvelope): RepoOption[] {
  const byKey = new Map<string, RepoOption>();
  // Work-item repos: prefer the full repo_stats projection (count = item total),
  // otherwise derive from the loaded items.
  const stats = env.repo_stats;
  const itemRepos =
    stats && stats.length > 0
      ? stats.map((repo) => ({
          key: repoKey(repo.source_id, repo.project_path),
          source_id: repo.source_id,
          project_path: repo.project_path,
          count: repo.items,
          last_activity_at: null,
        }))
      : deriveRepos(env.items);
  for (const repo of itemRepos) byKey.set(repo.key, repo);
  // repo_metrics carries the per-repo activity projection. Use it for two
  // things: (1) surface commit-only repos — present here (they have commit
  // activity) but absent from repo_stats (no work-items) — with a 0 item count
  // so the source filter lists every tracked repo that has items OR commits; and
  // (2) stamp each repo's last-activity instant onto its option.
  for (const metric of env.repo_metrics ?? []) {
    const key = repoKey(metric.source_id, metric.project_path);
    const last_activity_at = metric.data_quality?.last_activity_at ?? null;
    const existing = byKey.get(key);
    if (existing) existing.last_activity_at = last_activity_at;
    else byKey.set(key, { key, source_id: metric.source_id, project_path: metric.project_path, count: 0, last_activity_at });
  }
  return [...byKey.values()].sort(
    (a, b) => a.source_id.localeCompare(b.source_id) || (a.project_path ?? "").localeCompare(b.project_path ?? ""),
  );
}

export function itemIsPrimaryWindow(item: ItemDTO): boolean {
  return item.window_reasons === undefined || item.window_reasons.includes("primary");
}

// An open program tracker the producer emits whatever the date range (window
// reason `program_tracker`, contract 4.8.0) that is NOT in the primary window.
// It is a Trackers-lane card only: the status columns, the stats, and the other
// lanes keep to primary-window items.
export function itemIsPinnedTracker(item: ItemDTO): boolean {
  return !itemIsPrimaryWindow(item) && (item.window_reasons?.includes("program_tracker") ?? false);
}

// The pinned trackers a Board shows: the item facets and the search apply to
// them like to any card. Pass visibility-filtered items (see applyVisibility).
export function pinnedTrackerItems(items: readonly ItemDTO[], filters: Filters): ItemDTO[] {
  return items.filter((item) => itemIsPinnedTracker(item) && itemMatches(item, filters));
}

// Apply the visibility pre-filter, returning a contract VIEW with hidden items
// AND any edge touching them removed (an edge belongs to a repo if a resolvable
// endpoint does). Two INDEPENDENT layers gate an item: its source can be hidden
// (hiddenSources, by source_id) and/or its repo can be hidden (hiddenRepos, by
// repoKey) — effective-hidden = source hidden OR repo hidden. They are kept
// separate so toggling a source never mutates the remembered per-repo choices.
// An untracked endpoint cannot be hidden (no repo known), so an edge between
// visible/untracked ends survives. Returns env unchanged when nothing is hidden.
export function applyVisibility(
  env: ContractEnvelope,
  hiddenRepos: ReadonlySet<string>,
  hiddenSources: ReadonlySet<string> = new Set(),
): ContractEnvelope {
  if (hiddenRepos.size === 0 && hiddenSources.size === 0) return env;
  const isHidden = (it: ItemDTO) =>
    hiddenSources.has(it.source_id) || hiddenRepos.has(repoKey(it.source_id, it.project_path));
  const byId = indexItems(env);
  const items = env.items.filter((it) => !isHidden(it));
  const activities = (env.activities ?? []).filter(
    (a) => !hiddenSources.has(a.source_id) && !hiddenRepos.has(repoKey(a.source_id, a.project_path)),
  );
  const review_threads = (env.review_threads ?? []).filter(
    (thread) => !hiddenSources.has(thread.source_id) && !hiddenRepos.has(repoKey(thread.source_id, thread.project_path)),
  );
  const repo_metrics = (env.repo_metrics ?? []).filter(
    (m) => !hiddenSources.has(m.source_id) && !hiddenRepos.has(repoKey(m.source_id, m.project_path)),
  );
  const edges = env.edges.filter((e) => {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    return !(from && isHidden(from)) && !(to && isHidden(to));
  });
  const next: ContractEnvelope = { ...env, items, edges, activities, review_threads };
  return env.repo_metrics ? { ...next, repo_metrics } : next;
}

export function repoMetricKey(source_id: string, project_path: string | null): string {
  return repoKey(source_id, project_path);
}

export function sourceDisplayName(sourceId: string | null | undefined): string {
  const raw = sourceId?.trim();
  if (!raw) return "";
  const sep = raw.indexOf(":");
  if (sep === -1) return raw;
  const host = raw.slice(sep + 1).trim();
  return host || raw;
}

export function visibleHeaderSources(sources: readonly SourceDTO[], hiddenSources: ReadonlySet<string>): readonly SourceDTO[] {
  if (hiddenSources.size === 0) return sources;
  return sources.filter((source) => !hiddenSources.has(source.source_id));
}

export function repoMetricMatches(metric: RepoMetricDTO, f: Filters): boolean {
  if (f.sources.size && !f.sources.has(metric.source_id)) return false;
  if (f.states.size && ![...f.states].some((state) => (metric.totals.by_item_state[state] ?? 0) > 0)) return false;
  if (f.kinds.size && ![...f.kinds].some((kind) => (metric.totals.by_item_kind[kind] ?? 0) > 0)) return false;
  // The exact-repo lens (irepo) is a per-repo bucket, so it maps directly onto a
  // repo metric: keep only the pinned project_path(s). Without this the board
  // drill-down would pin a clearable repo chip while the metrics table still
  // listed every repo in the source.
  if (f.repos.size && !(metric.project_path != null && f.repos.has(metric.project_path))) return false;
  const q = f.search.trim().toLowerCase();
  if (!q) return true;
  const hay = [
    metric.source_id,
    metric.project_path,
    ...Object.keys(metric.totals.by_item_state),
    ...Object.keys(metric.totals.by_item_kind),
    ...Object.keys(metric.totals.by_activity_kind),
    ...Object.keys(metric.totals.by_activity_action),
    ...Object.keys(metric.totals.by_label_scope),
    ...(metric.top_actors ?? []).flatMap((actor) => [actor.display_name, ...(actor.aliases ?? [])]),
    ...metric.data_quality.notes,
  ]
    .filter((part): part is string => !!part)
    .join(" ")
    .toLowerCase();
  return q.split(/\s+/).every((term) => hay.includes(term));
}

export function sortRepoMetrics(metrics: readonly RepoMetricDTO[]): RepoMetricDTO[] {
  return [...metrics].sort(
    (a, b) =>
      (b.totals.activity_score ?? 0) - (a.totals.activity_score ?? 0) ||
      b.totals.commits - a.totals.commits ||
      b.totals.change_requests_merged - a.totals.change_requests_merged ||
      b.totals.items_active - a.totals.items_active ||
      (a.project_path ?? "").localeCompare(b.project_path ?? "") ||
      a.source_id.localeCompare(b.source_id),
  );
}

// How completely a repo metric row's window is backed by observed activity. The
// Repo Analytics "Quality" badge renders this so a window with no in-range
// activity is not painted as healthy "activity":
//   no_activity — no activity rows observed at all; commit/push/comment/review
//                 metrics are unreliable (only item lifecycle is trustworthy).
//   stale       — activity coverage exists but the latest observed activity
//                 predates the window, so the in-window zeros are real dormancy.
//   partial     — the earliest observed activity falls inside the window, so
//                 counts before it are missing data, not true zero.
//   ok          — observed activity spans the window start.
// observed_since / last_activity_at are the repo's all-time bounds (the producer
// computes them across every activity row, not just the window), which is why
// they can sit outside metric.window.
export type RepoCoverage = "ok" | "partial" | "stale" | "no_activity";

export function repoCoverage(metric: RepoMetricDTO): RepoCoverage {
  const dq = metric.data_quality;
  if (!dq.activity_available) return "no_activity";
  const from = Date.parse(metric.window.from);
  if (Number.isNaN(from)) return "ok";
  const last = dq.last_activity_at ? Date.parse(dq.last_activity_at) : Number.NaN;
  if (!Number.isNaN(last) && last < from) return "stale";
  const since = dq.observed_since ? Date.parse(dq.observed_since) : Number.NaN;
  if (!Number.isNaN(since) && since > from) return "partial";
  return "ok";
}

// --- repo activity sparkline (Repo Analytics TREND column) --------------
//
// The TREND cell draws each window bucket's activity_score as a bar scaled to
// the window's busiest bucket, with a 10% floor so a small non-zero bucket
// still shows. An idle / no-activity repo (every bucket zero, or no buckets at
// all) has nothing to scale: rendering 16 floor-height bars reads as a broken
// row of dashes — a blank-looking gap. So that case collapses to `flat`, which
// the cell renders as one continuous baseline line instead.
const REPO_TREND_BUCKETS = 16;
const REPO_TREND_MIN_HEIGHT = 10;

export interface RepoTrendBar {
  value: number; // the bucket's activity score, for the per-bar tooltip
  height: number; // bar height as an integer percentage (REPO_TREND_MIN_HEIGHT..100)
}

export interface RepoTrend {
  // True when the repo had no activity across the window (idle / no buckets) —
  // render a flat baseline; `bars` is empty. Otherwise `bars` holds the trailing
  // buckets to draw.
  flat: boolean;
  bars: RepoTrendBar[];
}

export function repoTrend(series: readonly RepoMetricSeriesPointDTO[]): RepoTrend {
  const values = series.map((point) => point.stats.activity_score ?? 0);
  const visible = values.slice(-REPO_TREND_BUCKETS);
  if (!visible.some((value) => value > 0)) return { flat: true, bars: [] };
  const max = Math.max(1, ...values);
  const bars = visible.map((value) => ({
    value,
    height: Math.max(REPO_TREND_MIN_HEIGHT, Math.round((value / max) * 100)),
  }));
  return { flat: false, bars };
}

// --- highlight color (Settings page + board/graph rendering) ------------
//
// A repo/source can carry a highlight color so it stands out. Resolution, most
// specific first: a per-repo UI OVERRIDE (localStorage, this viewer) beats the
// configured REPO color (contract repos[]) beats the configured SOURCE color
// (contract sources[].color). null = no highlight. The config layers ride in on
// the contract; the override layer is supplied by the caller (the Settings page
// owns it). Only the override exists at repo granularity in the UI — a source's
// color is changed in config, not overridden per-viewer.

// A color is used in a CSS sink (the card bar, the node outline, a swatch), so
// the UI validates the format before trusting it — even though config colors are
// checked at emit, a hand-edited localStorage override or a malicious/old
// contract could carry anything. #rgb / #rrggbb only; everything else is dropped
// (no highlight) rather than injected into CSS.
const HEX_COLOR = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
export const isHexColor = (c: unknown): c is string => typeof c === "string" && HEX_COLOR.test(c);

export interface ColorIndex {
  repo: Map<string, string>; // repoKey -> configured repo color
  source: Map<string, string>; // source_id -> configured source color
}

export function buildColorIndex(env: ContractEnvelope): ColorIndex {
  const repo = new Map<string, string>();
  for (const r of env.repos ?? []) {
    if (!isHexColor(r.color)) continue;
    repo.set(repoKey(r.source_id, r.project_path), r.color);
    // Case-insensitive fallback key: a GitLab item's project_path is the queried
    // config path verbatim, but GitHub returns the canonical nameWithOwner — so a
    // config path that differs only in case would otherwise miss the join.
    repo.set(repoKey(r.source_id, r.project_path.toLowerCase()), r.color);
  }
  const source = new Map<string, string>();
  for (const s of env.sources ?? []) if (isHexColor(s.color)) source.set(s.source_id, s.color);
  return { repo, source };
}

// The per-item color lookup the views call (board cards, graph nodes/list). A
// component closes over the ColorIndex + override map and passes this down.
export type ColorOf = (source_id: string, project_path: string | null) => string | null;

export function resolveRepoColor(
  source_id: string,
  project_path: string | null,
  index: ColorIndex,
  override: ReadonlyMap<string, string>,
): string | null {
  const key = repoKey(source_id, project_path);
  const ov = override.get(key);
  if (ov) return ov;
  const repoColor =
    index.repo.get(key) ?? (project_path !== null ? index.repo.get(repoKey(source_id, project_path.toLowerCase())) : undefined);
  if (repoColor) return repoColor;
  return index.source.get(source_id) ?? null;
}

// --- relationship graph (Graph page) ------------------------------------

export interface GraphNode {
  id: string; // the endpoint ref (item id; may be an untracked, unresolved ref)
  item?: ItemDTO | null; // resolved item payload, when this endpoint belongs to a tracked item
  label: string; // item title (or the bare ref tail when untracked)
  repo: string | null; // project_path, so a node shows which repo it belongs to
  iid: number | null;
  kind: string; // issue | change_request | unknown (untracked)
  state: string; // open | closed | merged | unknown
  url: string | null;
  author: string | null; // item author, for the list-card-style counts row (@author)
  color: string; // node accent (state colour)
  demand: number | null; // comments + reactions; drives node size on the graph
  created_at: string | null; // ISO; rendered (relative) on the node card
  updated_at: string | null; // ISO; rendered (relative) on the node card
  untracked: boolean;
  accentColor?: string | null; // repo/source highlight, resolved + attached by the page (not buildGraph)
  related?: RelationCount | null; // FULL relation count (chain-link chip) from the page's adjacency, attached by the page (not buildGraph)
  relatedDrawn?: number; // distinct neighbours drawn in the CURRENT canvas view — the windowed overview may draw fewer than `related.total`
  programStatus?: ProgramChildStatus; // program view only: the child's status from program.ts
  attachedTo?: string; // program view only: the child this delivering change request sits under
}
export interface GraphLink {
  id: string;
  source: string;
  target: string;
  type: string;
  lifecycle: string | null;
  color: string; // stroke, by lifecycle
}
export interface GraphData {
  nodes: GraphNode[];
  links: GraphLink[];
}

// Tooltip for a node's relation count: the per-type breakdown, plus an explicit
// callout when the CURRENT view draws fewer neighbours than the item has (the
// overview is time-windowed and filtered by relation type; the count is not) — the cue
// that focusing the node reveals more than the visible lines suggest. A program
// child gets no callout: its view leaves out the tracker and the implied
// `blocks` links by design, not by window or filter.
export function graphNodeRelatedTitle(d: GraphNode): string {
  const rel = d.related!;
  const parts = rel.byType.map((t) => `${t.type} ${t.count}`).join(" · ");
  const drawn = d.relatedDrawn ?? 0;
  return drawn < rel.total && d.programStatus === undefined
    ? `${parts} — ${drawn} of ${rel.total} drawn in this view (time window / relation filters); focus the node to see all`
    : parts;
}

export type GraphMentionTarget = "all" | "issue" | "change_request";
// The overview's relation filter. `mentions` has its own switch (off by
// default) and target sub-filter; every other type is drawn unless it is in
// `hiddenTypes`.
export interface GraphOverviewOptions {
  showMentions: boolean;
  mentionTarget: GraphMentionTarget;
  hiddenTypes?: ReadonlySet<string>;
}
export interface GraphOverviewVisibility {
  candidateEdges: ResolvedEdge[];
  drawnEdges: ResolvedEdge[];
  candidateIds: Set<string>;
  drawnIds: Set<string>;
}

// Graph nodes/edges are styled inline by React Flow, but CSS custom properties
// still resolve there. Keep these semantic so the selected UI theme owns the
// actual palette.
const NODE_FILL: Record<string, string> = { open: "var(--open)", closed: "var(--closed)", merged: "var(--merged)", unknown: "var(--muted)" };
const EDGE_STROKE: Record<string, string> = { declared: "var(--declared)", fulfilled: "var(--fulfilled)", broken: "var(--broken)", other: "var(--muted)" };

// ISO cutoff for "N days ago" (browser-side; now is injectable for tests).
export function cutoffIso(days: number, now: number = Date.now()): string {
  return new Date(now - days * 86_400_000).toISOString();
}

export function graphEdgeInTimeRange(re: ResolvedEdge, range: TimeRange, tz: string = DEFAULT_TIMEZONE): boolean {
  const ends = [re.from, re.to];
  const within = ends.some((it) => it && timestampInTimeRange(it.updated_at, range, tz));
  const bothUntracked = !re.from && !re.to;
  return within || bothUntracked;
}

export function graphWindowEdgesInRange(edges: ResolvedEdge[], range: TimeRange, tz: string = DEFAULT_TIMEZONE): ResolvedEdge[] {
  return edges.filter((re) => graphEdgeInTimeRange(re, range, tz));
}

function endpointIds(edges: ResolvedEdge[]): Set<string> {
  const ids = new Set<string>();
  for (const re of edges) {
    ids.add(re.edge.from);
    ids.add(re.edge.to);
  }
  return ids;
}

function graphMentionVisible(re: ResolvedEdge, mentionTarget: GraphMentionTarget): boolean {
  if (re.edge.type !== "mentions") return true;
  return mentionTarget === "all" || re.to?.kind === mentionTarget;
}

export function graphOverviewVisibility(
  edges: ResolvedEdge[],
  range: TimeRange,
  tz: string = DEFAULT_TIMEZONE,
  opts: GraphOverviewOptions = { showMentions: false, mentionTarget: "all" },
): GraphOverviewVisibility {
  const candidateEdges = graphWindowEdgesInRange(edges, range, tz);
  const drawnEdges = candidateEdges.filter((re) =>
    re.edge.type === "mentions"
      ? opts.showMentions && graphMentionVisible(re, opts.mentionTarget)
      : !opts.hiddenTypes?.has(re.edge.type),
  );
  return {
    candidateEdges,
    drawnEdges,
    candidateIds: endpointIds(candidateEdges),
    drawnIds: endpointIds(drawnEdges),
  };
}

// What the Graph's focus reset compares from one render to the next: the
// focus, the viewer's lens (graphFocusLens), and the overview candidates.
export type GraphFocusResetState = { focus: string | null; lens: string; candidateIds: ReadonlySet<string> };

// The route fields a viewer edits to change which items the Graph overview
// lists: the range and the shared item facets.
export function graphFocusLens(route: Pick<HashRoute, "from" | "to" | "isource" | "istate" | "ikind" | "ireview" | "irepo">): string {
  return JSON.stringify([route.from, route.to, route.isource, route.istate, route.ikind, route.ireview, route.irepo]);
}

// Drop the focus when the viewer changed the range or an item facet under the
// same focus and that changed which items the overview lists. The app's own
// loads — the cold start's range re-anchored to the contract's generated_at, a
// background refresh — change the candidates without touching the lens, and a
// focus that arrives with the route (link, reload, back/forward, click) starts
// a new baseline, so neither drops it (#761). Candidates are compared by
// content: a reload rebuilds every set with the same ids.
export function graphFocusDropped(prev: GraphFocusResetState, next: GraphFocusResetState): boolean {
  if (next.focus === null || prev.focus !== next.focus || prev.lens === next.lens) return false;
  return !(prev.candidateIds.size === next.candidateIds.size && [...next.candidateIds].every((id) => prev.candidateIds.has(id)));
}

// Why the OVERVIEW canvas is empty while the side list still lists candidates —
// the diagnosis that turns the dead-end "No relationships are drawn" message
// into a one-click recovery. `hiddenLinks` is how many in-range relationships
// the edge filter is currently suppressing.
export type GraphCanvasEmptyReason =
  | { kind: "mentions-hidden"; hiddenLinks: number } // mentions toggle off, every candidate is a mention
  | { kind: "mention-target-filtered"; mentionTarget: Exclude<GraphMentionTarget, "all">; hiddenLinks: number } // mentions on, but the target filter drops them all (never "all" — that draws every candidate)
  | { kind: "filtered"; hiddenLinks: number }; // another relation type is switched off too, so no single flip recovers the canvas

// Returns null when there is nothing actionable to explain: the canvas already
// has edges to draw, or there are no candidates at all (the outer "No
// relationships in this range." state owns the latter). Only meaningful for the
// overview canvas — a focus subgraph draws every edge type regardless.
export function graphCanvasEmptyReason(
  overview: GraphOverviewVisibility,
  opts: GraphOverviewOptions,
): GraphCanvasEmptyReason | null {
  if (overview.drawnEdges.length > 0) return null; // canvas has content
  if (overview.candidateEdges.length === 0) return null; // outer empty state
  const hiddenLinks = overview.candidateEdges.length;
  if (overview.candidateEdges.some((re) => re.edge.type !== "mentions")) return { kind: "filtered", hiddenLinks };
  if (!opts.showMentions) return { kind: "mentions-hidden", hiddenLinks };
  if (opts.mentionTarget !== "all") return { kind: "mention-target-filtered", mentionTarget: opts.mentionTarget, hiddenLinks };
  return { kind: "filtered", hiddenLinks };
}

// Build a relationship graph from already-windowed resolved edges, keeping only
// nodes that take part in an edge (no isolated-dot sea).
export function buildGraph(edges: ResolvedEdge[], extraNodes: readonly GraphNeighborhoodNode[] = []): GraphData {
  const nodes = new Map<string, GraphNode>();
  const links: GraphLink[] = [];
  const ensure = (it: ItemDTO | null, ref: string) => {
    if (!nodes.has(ref)) nodes.set(ref, graphNodeOf(it, ref));
  };
  for (const node of extraNodes) ensure(node.item, node.ref);
  for (const re of edges) {
    ensure(re.from, re.edge.from);
    ensure(re.to, re.edge.to);
    links.push(graphLinkOf(re.edge, links.length));
  }
  return { nodes: [...nodes.values()], links };
}

function graphNodeOf(it: ItemDTO | null, ref: string): GraphNode {
  return it
    ? { id: ref, item: it, label: it.title ?? ref, repo: it.project_path ?? null, iid: it.iid ?? null, kind: it.kind, state: it.state, url: it.url ?? null, author: it.author ?? null, color: NODE_FILL[it.state] ?? "var(--muted)", demand: it.demand ?? null, created_at: it.created_at ?? null, updated_at: it.updated_at ?? null, untracked: false }
    : { id: ref, item: null, label: ref.split("|").pop() ?? ref, repo: null, iid: null, kind: "unknown", state: "unknown", url: null, author: null, color: "var(--muted)", demand: null, created_at: null, updated_at: null, untracked: true };
}

function graphLinkOf(edge: EdgeDTO, index: number): GraphLink {
  return {
    id: `g${index}`,
    source: edge.from,
    target: edge.to,
    type: edge.type,
    lifecycle: edge.lifecycle ?? null,
    color: EDGE_STROKE[edge.lifecycle ?? "other"] ?? "var(--muted)",
  };
}

// Partition a graph into deterministic connected components. Overview layout
// uses this to simulate each island independently, so unrelated work does not
// repel every other island across an oversized canvas. Isolated focus nodes are
// retained as one-node components.
export function graphConnectedComponents(graph: GraphData): GraphData[] {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const adjacency = new Map<string, Set<string>>(graph.nodes.map((node) => [node.id, new Set<string>()]));
  for (const link of graph.links) {
    if (!nodeById.has(link.source) || !nodeById.has(link.target)) continue;
    adjacency.get(link.source)?.add(link.target);
    adjacency.get(link.target)?.add(link.source);
  }

  const remaining = new Set([...nodeById.keys()].sort());
  const components: GraphData[] = [];
  const componentIndexByNode = new Map<string, number>();
  while (remaining.size > 0) {
    const start = remaining.values().next().value as string;
    const queue = [start];
    let queueIndex = 0;
    const ids = new Set<string>();
    remaining.delete(start);
    while (queueIndex < queue.length) {
      const id = queue[queueIndex++]!;
      ids.add(id);
      for (const neighbour of [...(adjacency.get(id) ?? [])].sort()) {
        if (!remaining.delete(neighbour)) continue;
        queue.push(neighbour);
      }
    }

    const sortedIds = [...ids].sort();
    const componentIndex = components.length;
    for (const id of sortedIds) componentIndexByNode.set(id, componentIndex);
    components.push({
      nodes: sortedIds.map((id) => nodeById.get(id)!),
      links: [],
    });
  }
  for (const link of graph.links) {
    const componentIndex = componentIndexByNode.get(link.source);
    if (componentIndex === undefined || componentIndex !== componentIndexByNode.get(link.target)) continue;
    components[componentIndex]!.links.push(link);
  }
  return components;
}

export interface GraphLayoutPoint {
  x: number;
  y: number;
}

export interface GraphComponentLayout {
  key: string;
  positions: ReadonlyMap<string, GraphLayoutPoint>;
}

// Pack independently laid-out components into deterministic shelf rows. Bounds
// include each node's rendered dimensions; normalising the component origin
// means force and hierarchy layouts can both feed the same packer.
export function packGraphComponentLayouts(
  layouts: readonly GraphComponentLayout[],
  sizeOf: (id: string) => { w: number; h: number },
  gap = 72,
): Map<string, GraphLayoutPoint> {
  const bounded = layouts
    .map((layout) => {
      const entries = [...layout.positions.entries()];
      if (entries.length === 0) return null;
      const minX = Math.min(...entries.map(([, point]) => point.x));
      const minY = Math.min(...entries.map(([, point]) => point.y));
      const maxX = Math.max(...entries.map(([id, point]) => point.x + sizeOf(id).w));
      const maxY = Math.max(...entries.map(([id, point]) => point.y + sizeOf(id).h));
      return { ...layout, entries, minX, minY, width: maxX - minX, height: maxY - minY };
    })
    .filter((layout): layout is NonNullable<typeof layout> => layout !== null)
    .sort((a, b) => a.key.localeCompare(b.key));

  if (bounded.length === 0) return new Map();
  const totalPaddedArea = bounded.reduce((sum, component) => sum + (component.width + gap) * (component.height + gap), 0);
  const targetRowWidth = Math.max(...bounded.map((component) => component.width), Math.sqrt(totalPaddedArea) * 1.35);
  const packed = new Map<string, GraphLayoutPoint>();
  let cursorX = 0;
  let cursorY = 0;
  let rowHeight = 0;

  for (const component of bounded) {
    if (cursorX > 0 && cursorX + component.width > targetRowWidth) {
      cursorX = 0;
      cursorY += rowHeight + gap;
      rowHeight = 0;
    }
    for (const [id, point] of component.entries) {
      packed.set(id, { x: cursorX + point.x - component.minX, y: cursorY + point.y - component.minY });
    }
    cursorX += component.width + gap;
    rowHeight = Math.max(rowHeight, component.height);
  }
  return packed;
}

// React Flow owns local drag/layout state, so the parent remount key must
// identify the actual topology rather than merely its node count. Include the
// expansion mode because fallback and canonical focus views can otherwise
// carry identical counts while representing different neighborhoods.
export function graphTopologyKey(graph: GraphData, expanded: boolean): string {
  const nodes = graph.nodes.map((node) => node.id).sort();
  const links = graph.links
    .map((link) => [link.source, link.target, link.type, link.lifecycle ?? ""])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return JSON.stringify([expanded, nodes, links]);
}

// d3-force ticks synchronously. Preserve the high-quality small-graph layout,
// then reduce work as the safety caps are approached so a 200-node response
// cannot monopolize the main thread for hundreds of ticks.
export function graphForceLayoutTicks(nodeCount: number): number {
  if (nodeCount <= 24) return 320;
  if (nodeCount <= 80) return 220;
  if (nodeCount <= 150) return 140;
  return 96;
}

// Disconnected components are simulated independently, but they still share
// one synchronous overview-work budget. Giving every tiny island its standalone
// 320-tick budget would bypass the 200-node safety tier; cap each non-trivial
// component at the tick tier selected by the full overview. Because each node
// belongs to exactly one component, weighted simulation work stays at or below
// `total nodes * overview ticks` while a genuinely small graph keeps its fuller
// convergence budget. Isolated nodes need no simulation at all.
export function graphForceLayoutTickBudgets(componentNodeCounts: readonly number[]): number[] {
  const totalNodeCount = componentNodeCounts.reduce((total, count) => total + count, 0);
  const overviewTicks = graphForceLayoutTicks(totalNodeCount);
  return componentNodeCounts.map((count) => (count <= 1 ? 0 : Math.min(graphForceLayoutTicks(count), overviewTicks)));
}

// Graph side-list ordering: actionable state first, then newest-created.
// Bucket 0 = `open` (still actionable); bucket 1 = everything else (closed /
// merged / unknown). Within a bucket, `created_at` DESC so the newest item is
// first; a node without a `created_at` (e.g. an untracked cross-repo ref) sorts
// after the dated ones; ties break stably on label then id. Demand is no longer
// the primary sort — it stays as node size / metadata only.
export function compareGraphNodes(a: GraphNode, b: GraphNode): number {
  const bucket = (a.state === "open" ? 0 : 1) - (b.state === "open" ? 0 : 1);
  if (bucket !== 0) return bucket;
  if (a.created_at && b.created_at) {
    if (a.created_at !== b.created_at) return b.created_at.localeCompare(a.created_at); // newest first
  } else if (a.created_at) return -1; // a dated, b not -> a first
  else if (b.created_at) return 1; //  b dated, a not -> b first
  return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
}

// A related endpoint of an item, for the graph side list's focus view: the other
// end of an edge, the edge type, and which way it points (out = this -> other,
// in = other -> this). Built from the full resolved edge set so focusing an item
// can surface every relation available in the loaded/range payload. Deduped on
// (ref, type, direction).
export interface RelatedRef {
  ref: string;
  type: string;
  direction: "out" | "in";
}

export function buildAdjacency(edges: ResolvedEdge[]): Map<string, RelatedRef[]> {
  return dtoAdjacency(edges.map((re) => re.edge));
}

// The adjacency loop over bare DTOs — shared by buildAdjacency (graph focus,
// resolved edges) and relationCounts (board cards, which never need resolution).
function dtoAdjacency(edges: EdgeDTO[]): Map<string, RelatedRef[]> {
  const adj = new Map<string, RelatedRef[]>();
  const add = (self: string, other: string, type: string, direction: "out" | "in") => {
    const list = adj.get(self);
    if (!list) {
      adj.set(self, [{ ref: other, type, direction }]);
    } else if (!list.some((r) => r.ref === other && r.type === type && r.direction === direction)) {
      list.push({ ref: other, type, direction });
    }
  };
  for (const e of edges) {
    add(e.from, e.to, e.type, "out");
    add(e.to, e.from, e.type, "in");
  }
  return adj;
}

// How one relation type is drawn, shared by the canvas and the legend. The five
// known types differ by dash pattern or weight, never by colour alone: `closes`
// is the default line and the other four have their own. A type the UI does not
// know draws with the default line too, so shape alone does not tell it from
// `closes`. A null stroke means the edge's lifecycle colour (`closes`; muted
// for a type without one).
export interface GraphEdgeStyle {
  stroke: string | null;
  width: number;
  dash: string | null;
}

const GRAPH_EDGE_STYLE: Record<string, GraphEdgeStyle> = {
  blocks: { stroke: "var(--graph-blocks)", width: 2.75, dash: null },
  parent: { stroke: "var(--graph-parent)", width: 1.25, dash: "9 3 2 3" },
  mentions: { stroke: "var(--graph-mention)", width: 1, dash: "4 3" },
  relates: { stroke: null, width: 1.5, dash: "10 4" },
};
const GRAPH_EDGE_STYLE_DEFAULT: GraphEdgeStyle = { stroke: null, width: 1.5, dash: null };

export function graphEdgeStyle(type: string): GraphEdgeStyle {
  return GRAPH_EDGE_STYLE[type] ?? GRAPH_EDGE_STYLE_DEFAULT;
}

// The distinct relation types in a list, strongest first — the order of the
// Graph page's per-type toggles and legend key. A type the UI has never heard
// of is listed like any other.
export function graphRelationTypes(types: Iterable<string>): string[] {
  return [...new Set(types)].sort((a, b) => relationRank(a) - relationRank(b) || a.localeCompare(b));
}

export function graphEdgeTypes(edges: readonly ResolvedEdge[]): string[] {
  return graphRelationTypes(edges.map((re) => re.edge.type));
}

// The transitive reduction of a directed graph: an edge implied by a longer
// path is dropped. Kept edges stay in input order; self edges and repeats are
// ignored. A graph with a cycle has no unique reduction, so it comes back whole
// with `cyclic` set.
export function transitiveReduction(edges: ReadonlyArray<readonly [string, string]>): { edges: Array<[string, string]>; cyclic: boolean } {
  const successors = new Map<string, Set<string>>();
  const unique: Array<[string, string]> = [];
  for (const [from, to] of edges) {
    if (from === to || successors.get(from)?.has(to)) continue;
    if (!successors.has(from)) successors.set(from, new Set());
    if (!successors.has(to)) successors.set(to, new Set());
    successors.get(from)!.add(to);
    unique.push([from, to]);
  }

  // Everything reachable from a node, filled in depth-first post-order; meeting
  // a node that is still open means a cycle.
  const reachable = new Map<string, Set<string>>();
  const open = new Set<string>();
  const visit = (node: string): boolean => {
    if (reachable.has(node)) return true;
    if (open.has(node)) return false;
    open.add(node);
    const reached = new Set<string>();
    for (const next of successors.get(node)!) {
      if (!visit(next)) return false;
      reached.add(next);
      for (const further of reachable.get(next)!) reached.add(further);
    }
    open.delete(node);
    reachable.set(node, reached);
    return true;
  };
  for (const node of successors.keys()) if (!visit(node)) return { edges: unique, cyclic: true };

  const implied = ([from, to]: [string, string]): boolean =>
    [...successors.get(from)!].some((via) => via !== to && reachable.get(via)!.has(to));
  return { edges: unique.filter((pair) => !implied(pair)), cyclic: false };
}

// A tracker's program scope over loaded edges — what the server's
// `scope=program` read returns: the `parent` edges to its children, every
// `blocks` edge into a child, and every `closes` edge into a child. A blocker
// outside the program is kept because it decides a child's status.
export function programScopeEdges(edges: readonly ResolvedEdge[], trackerId: string): ResolvedEdge[] {
  const children = new Set<string>();
  for (const { edge } of edges) if (edge.type === "parent" && edge.from === trackerId && edge.to !== trackerId) children.add(edge.to);
  return edges.filter(({ edge }) =>
    edge.type === "parent"
      ? edge.from === trackerId && children.has(edge.to)
      : (edge.type === "blocks" || edge.type === "closes") && children.has(edge.to) && edge.from !== edge.to,
  );
}

// The Graph page's program view of one tracker: its children as nodes, in
// program order and carrying their program.ts status; the transitive reduction
// of the `blocks` edges among them (all of them when they form a cycle); and
// each child's delivering change requests, attached by `closes`. The tracker is
// the view's header, not a node, so its `parent` edges are implied and an item
// that blocks a child from outside the program changes that child's status
// without being drawn.
export interface GraphProgramView {
  graph: GraphData;
  /** child ref -> the change requests laid out under it, in edge order. */
  attached: Map<string, string[]>;
  /** `blocks` edges among the children: drawn after reduction, and in total. */
  blocks: { drawn: number; total: number; cyclic: boolean };
}

export function graphProgramView(edges: readonly ResolvedEdge[], trackerId: string, rollup: ProgramRollup): GraphProgramView {
  const nodes = new Map<string, GraphNode>();
  for (const child of rollup.children) {
    nodes.set(child.id, { ...graphNodeOf(child.item, child.id), label: programChildName(child), programStatus: child.status });
  }
  const isChild = (ref: string): boolean => nodes.get(ref)?.programStatus !== undefined;
  const scope = programScopeEdges(edges, trackerId);

  const pairKey = (edge: EdgeDTO): string => JSON.stringify([edge.from, edge.to]);
  const blocks = scope.filter(({ edge }) => edge.type === "blocks" && isChild(edge.from));
  const reduced = transitiveReduction(blocks.map(({ edge }) => [edge.from, edge.to]));
  const kept = new Set(reduced.edges.map(([from, to]) => JSON.stringify([from, to])));
  const links: GraphLink[] = [];
  for (const { edge } of blocks) {
    // `delete` so a repeated edge is drawn once.
    if (kept.delete(pairKey(edge))) links.push(graphLinkOf(edge, links.length));
  }
  const blocksDrawn = links.length;

  const attached = new Map<string, string[]>();
  const closes = scope.filter(({ edge }) => edge.type === "closes" && edge.from !== trackerId);
  for (const child of rollup.children) {
    for (const re of closes) {
      if (re.edge.to !== child.id) continue;
      if (!nodes.has(re.edge.from)) {
        nodes.set(re.edge.from, { ...graphNodeOf(re.from, re.edge.from), attachedTo: child.id });
        attached.set(child.id, [...(attached.get(child.id) ?? []), re.edge.from]);
      }
      links.push(graphLinkOf(re.edge, links.length));
    }
  }
  return {
    graph: { nodes: [...nodes.values()], links },
    attached,
    blocks: { drawn: blocksDrawn, total: new Set(blocks.map(({ edge }) => pairKey(edge))).size, cyclic: reduced.cyclic },
  };
}

// The program view's columns, left to right: a child sits one column after its
// last prerequisite among the drawn `blocks` links, so a child with none is in
// the first column. Children keep their program order within a column. Where
// the links form a cycle, the one that closes it is not counted.
export function programLayers(program: GraphProgramView): string[][] {
  const children = program.graph.nodes.filter((node) => node.programStatus !== undefined).map((node) => node.id);
  const prerequisites = new Map<string, string[]>(children.map((id) => [id, []]));
  for (const link of program.graph.links) if (link.type === "blocks") prerequisites.get(link.target)?.push(link.source);

  const column = new Map<string, number>();
  const open = new Set<string>();
  const columnOf = (id: string): number => {
    const known = column.get(id);
    if (known !== undefined) return known;
    if (open.has(id)) return -1;
    open.add(id);
    const at = Math.max(-1, ...prerequisites.get(id)!.map(columnOf)) + 1;
    open.delete(id);
    column.set(id, at);
    return at;
  };
  const layers: string[][] = [];
  for (const id of children) (layers[columnOf(id)] ??= []).push(id);
  return layers;
}

// Build the focus-view subgraph for the Graph page's canvas: the focused item +
// its DIRECT neighbours (the other end of every edge touching it) and EVERY edge
// among that set (the focus's own edges PLUS neighbour-neighbour links). It is
// built from the full resolved edge set with mentions INCLUDED, on
// purpose: a focus view exists to inspect ONE item's relationships, so it should
// show all of them — every relation type — independent of the overview
// graph's range and relation type toggles (those declutter the
// whole-graph view, not a single item's neighbourhood). Returns an empty graph
// when the focus has no edges, so the caller can fall back to the full graph.
// Pure: same inputs -> same GraphData, so it is unit-testable.
export function focusSubgraph(edges: ResolvedEdge[], focusId: string): GraphData {
  const keep = new Set<string>([focusId]);
  for (const re of edges) {
    if (re.edge.from === focusId) keep.add(re.edge.to);
    else if (re.edge.to === focusId) keep.add(re.edge.from);
  }
  const sub = edges.filter((re) => keep.has(re.edge.from) && keep.has(re.edge.to));
  return buildGraph(sub);
}

// A related item for DISPLAY: ONE card per related ref. buildAdjacency's
// per-direction entries are collapsed two ways here:
//   1. mutual edges (A mentions B AND B mentions A — reciprocal mentions are
//      common) merge their out + in into direction "both" instead of listing the
//      neighbour twice;
//   2. when an item relates via several edge TYPES, the strongest one wins
//      (closes > blocks > parent > mentions > relates) — a PR that both closes
//      and mentions an issue shows once as "closes", since the mention is
//      redundant with the close.
export interface RelatedItem {
  ref: string;
  type: string;
  direction: "out" | "in" | "both";
}

// Lower rank = stronger / more lifecycle-meaningful. Unknown types sit between
// mentions and relates so a future edge type still ranks deterministically.
const RELATION_RANK: Record<string, number> = { closes: 0, blocks: 1, parent: 2, mentions: 3, relates: 4 };
const relationRank = (type: string): number => RELATION_RANK[type] ?? 3.5;

export function relatedItems(refs: RelatedRef[]): RelatedItem[] {
  const byRef = new Map<string, { ref: string; type: string; dirs: Set<"out" | "in"> }>();
  for (const r of refs) {
    const cur = byRef.get(r.ref);
    if (!cur) {
      byRef.set(r.ref, { ref: r.ref, type: r.type, dirs: new Set([r.direction]) });
    } else if (relationRank(r.type) < relationRank(cur.type)) {
      cur.type = r.type; // a stronger type takes over; restart its direction set
      cur.dirs = new Set([r.direction]);
    } else if (r.type === cur.type) {
      cur.dirs.add(r.direction); // same (winning) type, other direction -> mutual
    }
    // a weaker type for an already-seen ref is dropped
  }
  return [...byRef.values()].map((e) => ({
    ref: e.ref,
    type: e.type,
    direction: e.dirs.has("out") && e.dirs.has("in") ? "both" : e.dirs.has("out") ? "out" : "in",
  }));
}

export interface Stats {
  items: number;
  byState: Record<string, number>;
  byKind: Record<string, number>;
  byLifecycle: Record<string, number>;
}

export const VIEW_SCOPES = ["global", "boardWindow", "graphWindow", "focus"] as const satisfies ReadonlyArray<AggregateScope>;
export type ViewScope = AggregateScope;

export const VIEW_SCOPE_LABEL: Record<ViewScope, string> = {
  global: "global",
  boardWindow: "board window",
  graphWindow: "graph window",
  focus: "focus",
};

export interface ScopedStats {
  scope: ViewScope;
  stats: Stats;
}

export interface ContractStatsRequest {
  scope: Exclude<ViewScope, "focus">;
  since: string;
  edgeFilter?: AggregateEdgeFilter | null;
}

export function computeStats(items: ItemDTO[], edges: EdgeDTO[]): Stats {
  const byState: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  for (const it of items) {
    byState[it.state] = (byState[it.state] ?? 0) + 1;
    byKind[it.kind] = (byKind[it.kind] ?? 0) + 1;
  }
  const byLifecycle: Record<string, number> = {};
  for (const e of edges) {
    const k = e.lifecycle ?? "other";
    byLifecycle[k] = (byLifecycle[k] ?? 0) + 1;
  }
  return { items: items.length, byState, byKind, byLifecycle };
}

export function computeGlobalStats(items: ItemDTO[], edges: EdgeDTO[]): ScopedStats {
  return { scope: "global", stats: computeStats(items, edges) };
}

export function aggregateToScopedStats(aggregate: AggregateDTO): ScopedStats {
  return {
    scope: aggregate.scope,
    stats: {
      items: aggregate.stats.items,
      byState: aggregate.stats.by_state,
      byKind: aggregate.stats.by_kind,
      byLifecycle: aggregate.stats.by_lifecycle,
    },
  };
}

export function findContractScopedStats(
  aggregates: readonly AggregateDTO[] | undefined,
  request: ContractStatsRequest,
): ScopedStats | null {
  const edgeFilter = request.edgeFilter ?? null;
  const kind = request.since === "" ? "full" : "active_since";
  const aggregate = (aggregates ?? []).find((candidate) => {
    if (candidate.scope !== request.scope) return false;
    if (candidate.window.kind !== kind) return false;
    if ((candidate.window.edge_filter ?? null) !== edgeFilter) return false;
    if (kind === "full") return candidate.window.since === null;
    return candidate.window.since?.slice(0, 10) === request.since;
  });
  return aggregate ? aggregateToScopedStats(aggregate) : null;
}

export function boardWindowEdges(items: ItemDTO[], edges: EdgeDTO[]): EdgeDTO[] {
  const ids = new Set(items.map((it) => it.id));
  return edges.filter((edge) => ids.has(edge.from) || ids.has(edge.to));
}

export function computeBoardWindowStats(items: ItemDTO[], edges: EdgeDTO[]): ScopedStats {
  return { scope: "boardWindow", stats: computeStats(items, boardWindowEdges(items, edges)) };
}

export function computeGraphStats(graph: GraphData, scope: Extract<ViewScope, "graphWindow" | "focus">): ScopedStats {
  const byState: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  for (const node of graph.nodes) {
    byState[node.state] = (byState[node.state] ?? 0) + 1;
    byKind[node.kind] = (byKind[node.kind] ?? 0) + 1;
  }
  const byLifecycle: Record<string, number> = {};
  for (const link of graph.links) {
    const k = link.lifecycle ?? "other";
    byLifecycle[k] = (byLifecycle[k] ?? 0) + 1;
  }
  return { scope, stats: { items: graph.nodes.length, byState, byKind, byLifecycle } };
}

// --- UI-triggered manual sync control plane ---
// The board daemon owns the writer; the UI is a thin client over its control
// surface (see docs/DESIGN.md). These mirror the daemon's status JSON. The UI
// stays liberal in what it accepts (it never re-validates the shapes).

export type SyncMode = "incremental" | "full";
// "skipped": the daemon refused the run because another live writer held the
// store's writer lease — benign; the next scheduled tick tries again.
export type SyncRunStatusValue = "running" | "ok" | "partial" | "error" | "skipped";

export interface SyncSourceResult {
  source_id: string;
  status: string;
  items: number;
  edges: number;
  activities: number;
  soft_deleted: number;
  soft_deleted_edges: number;
  error: string | null;
}

export interface SyncRunStatus {
  run_id: string;
  trigger: "manual" | "scheduled";
  mode: SyncMode;
  dry_run: boolean;
  source_scope: string | null;
  status: SyncRunStatusValue;
  started_at: string;
  finished_at: string | null;
  emitted: boolean;
  totals: { items: number; edges: number; activities: number; soft_deleted: number; soft_deleted_edges: number } | null;
  sources: SyncSourceResult[];
  // While running: finished sources land in `sources` incrementally and this
  // names the source currently being fetched. Optional — an older daemon
  // without mid-run progress simply never sets it.
  active_source_id?: string | null;
  error: string | null;
}

export interface SyncSourceOption {
  source_id: string;
  display_name: string | null;
  kind: string;
  enabled?: boolean;
}

export interface PausedFull {
  run_id: string;
  source_scope: string | null;
  status: "paused";
  resume_at: string;
}

export function pauseSummary(pause?: PausedFull): string {
  if (!pause) return "";
  const scope = pause.source_scope ? ` (${pause.source_scope})` : "";
  const utc = pause.resume_at.replace("T", " ").replace(/(\.\d+)?Z$/, " UTC");
  return `Full sweep${scope} paused until ${utc}`;
}

export interface SyncControlInfo {
  paused_full?: PausedFull;
  enabled: boolean;
  sources: SyncSourceOption[];
  current: SyncRunStatus | null;
  last: SyncRunStatus | null;
  interval_seconds?: number;
  full_every?: number;
  full_interval_seconds?: number;
}

export interface SyncRunRequest {
  mode: SyncMode;
  dry_run: boolean;
  source_id: string | null;
}

export function isSyncRunActive(run: SyncRunStatus | null | undefined): boolean {
  return !!run && run.status === "running";
}

// Reload a finished non-dry run that actually published a contract. A sibling
// or final emit failure can leave an earlier valid checkpoint to reload, even
// when the aggregate run failed. Running, skipped and unpublished runs do not
// trigger a reload.
export function syncProducedFreshData(run: SyncRunStatus | null | undefined): boolean {
  return !!run && !run.dry_run && run.emitted && (run.status === "ok" || run.status === "partial" || run.status === "error");
}

// Live per-source state for a header source chip while a run is in flight:
// "syncing" for the source currently being fetched, the fresh per-source
// outcome (ok | partial | error | skipped) for a source this run already
// finished, and null when the run says nothing about the source — the chip
// then keeps the contract's last status. Per-source progress lives here, on
// the chips, so the status text line stays short.
export function liveSourceStatus(run: SyncRunStatus | null | undefined, sourceId: string): string | null {
  if (!isSyncRunActive(run)) return null;
  if (run!.active_source_id === sourceId) return "syncing";
  return run!.sources.find((s) => s.source_id === sourceId)?.status ?? null;
}

// A short, human status line for the Sync control. now is injectable for tests.
// Running copy names the trigger (a daemon-scheduled run is not the user's
// click) and ticks elapsed time, so a long full sweep visibly makes progress.
export function syncRunSummary(run: SyncRunStatus | null | undefined, now: number = Date.now()): string {
  if (!run) return "";
  const scope = run.source_scope ? ` · ${run.source_scope}` : "";
  if (run.status === "running") {
    const verb = run.trigger === "scheduled" ? "Background sync running" : "Syncing";
    return `${verb} ${run.mode}${run.dry_run ? " dry-run" : ""}${scope}${elapsedSince(run.started_at, now)}`;
  }
  const when = relativeTime(run.finished_at ?? run.started_at, now);
  if (run.dry_run) {
    return run.status === "error" ? `Dry-run failed ${when}` : `Dry-run completed ${when}${scope}`;
  }
  if (run.status === "error") return `Sync failed ${when}${run.error ? `: ${run.error}` : ""}`;
  if (run.status === "skipped") return `Sync skipped ${when} — another writer holds the store`;
  const items = run.totals?.items ?? 0;
  const reloaded = run.emitted ? " · contract reloaded" : "";
  const partial = run.status === "partial" ? " (partial)" : "";
  return `Synced ${when}${scope} · ${items} item${items === 1 ? "" : "s"}${partial}${reloaded}`;
}

// " · 12s" / " · 2m 5s" since an ISO start; empty on a bad timestamp so the
// running line degrades to no elapsed segment instead of reading NaN.
function elapsedSince(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const sec = Math.max(0, Math.round((now - t) / 1000));
  return sec < 60 ? ` · ${sec}s` : ` · ${Math.floor(sec / 60)}m ${sec % 60}s`;
}

// "3d ago" / "just now" from an ISO timestamp. now is injectable for testing.
export function relativeTime(iso: string | null, now: number = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const sec = Math.round((now - t) / 1000);
  if (sec < 45) return "just now";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.round(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.round(mo / 12)}y ago`;
}

// The cache-age phrase for the degraded-data banner: relativeTime, but clamped so
// a future generated_at (device clock skew) or an unparseable timestamp renders
// "just now" rather than a negative "-3h ago". now is injectable for testing.
export function freshnessLabel(iso: string | null, now: number = Date.now()): string {
  const ms = Date.parse(iso ?? "");
  return Number.isFinite(ms) && ms <= now ? relativeTime(iso, now) : "just now";
}

// "resets in 42m" for a FUTURE instant — the mirror of relativeTime (which only
// renders the past). Used by the Diagnostics rate-limit tab, where a GitHub
// GraphQL window always resets within the hour. A non-positive delta clamps to
// "now"; an unparseable value echoes through. now is injectable for testing.
export function resetsIn(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const sec = Math.round((t - now) / 1000);
  if (sec <= 0) return "now";
  if (sec < 60) return `in ${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `in ${min}m`;
  return `in ${Math.round(min / 60)}h`;
}

// The noun for a count: singular when exactly one, else `plural` (default the
// regular "+s"). Returns only the word — callers render the number themselves —
// so it composes both as `{n} {pluralize(n, "repo")}` and standalone. Pass an
// explicit plural for irregulars ("branch" -> "branches", "match" -> "matches").
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return count === 1 ? singular : plural;
}

// --- writer-owned config control plane (Settings -> Sources editor) ---
// The UI edits a typed subset of the producer config and round-trips every
// other field untouched (identities, exclude_actors, $comment_*, …). Server
// validation is authoritative; these types stay liberal mirrors of the
// daemon's /api/config JSON, like the sync types above.

export type ConfigAuthPolicyMode = "inherit" | "pat" | "bot" | "bot_then_pat";

export interface ConfigAuthPolicyDoc {
  mode: ConfigAuthPolicyMode;
  pat_pool?: string;
  bot_pool?: string;
}

export type ConfigProjectEntry = string | { path: string; color?: string; token_pool?: string; auth_policy?: ConfigAuthPolicyDoc };

export interface ConfigGitHubAppAuthDoc {
  name?: string;
  app_id_env: string;
  installation_id_env: string;
  private_key_env?: string;
  private_key_base64_env?: string;
  private_key_path_env?: string;
}

export interface ConfigTokenPoolDoc {
  token_env?: string;
  fallback_token_envs?: string[];
  github_app?: ConfigGitHubAppAuthDoc;
}

export type ConfigAuthPoolDoc =
  | { kind: "pat"; token_env: string; fallback_token_envs?: string[] }
  | { kind: "github_app"; strategy?: "failover" | "budget_aware" | "round_robin"; apps: ConfigGitHubAppAuthDoc[] };

export interface ConfigSourceDoc {
  source_id: string;
  kind: string;
  host: string;
  display_name?: string;
  enabled?: boolean;
  color?: string;
  token_env?: string;
  fallback_token_envs?: string[];
  github_app?: ConfigGitHubAppAuthDoc;
  token_pools?: Record<string, ConfigTokenPoolDoc>;
  auth_pools?: Record<string, ConfigAuthPoolDoc>;
  auth_policy?: ConfigAuthPolicyDoc;
  graphql_url: string;
  rest_url?: string;
  projects: ConfigProjectEntry[];
  [extra: string]: unknown;
}

export interface ConfigSyncDoc {
  interval_seconds?: number;
  full_interval_seconds?: number;
  [extra: string]: unknown;
}

export interface ConfigDocument {
  db_path: string;
  timezone?: string;
  sync?: ConfigSyncDoc;
  sources: ConfigSourceDoc[];
  [extra: string]: unknown;
}

// Every credential env-var name a source can authenticate with: PAT envs plus
// any GitHub App credential envs. Empty names are dropped. Settings renders one
// secret control per entry, and a source counts as credential-present when ANY
// of these is set (see `isSourceTokenSet`) — the daemon's `runConfiguredSync`
// will use a fallback even when the primary is absent.
export function sourceTokenEnvs(source: Pick<ConfigSourceDoc, "token_env" | "fallback_token_envs" | "github_app" | "token_pools" | "auth_pools">): string[] {
  const out: string[] = [];
  const push = (env: string | undefined): void => {
    if (typeof env !== "string") return;
    const trimmed = env.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
  };
  const pushGithubApp = (app: ConfigGitHubAppAuthDoc | undefined): void => {
    if (!app) return;
    push(app.app_id_env);
    push(app.installation_id_env);
    push(app.private_key_env);
    push(app.private_key_base64_env);
    push(app.private_key_path_env);
  };
  for (const env of [source.token_env, ...(source.fallback_token_envs ?? [])]) push(env);
  pushGithubApp(source.github_app);
  for (const pool of Object.values(source.token_pools ?? {})) {
    for (const env of [pool.token_env, ...(pool.fallback_token_envs ?? [])]) push(env);
    pushGithubApp(pool.github_app);
  }
  for (const pool of Object.values(source.auth_pools ?? {})) {
    if (pool.kind === "pat") {
      for (const env of [pool.token_env, ...(pool.fallback_token_envs ?? [])]) push(env);
    } else if (pool.kind === "github_app") {
      for (const app of pool.apps ?? []) pushGithubApp(app);
    }
  }
  return out;
}

export function sourcePatTokenEnvs(source: Pick<ConfigSourceDoc, "token_env" | "fallback_token_envs" | "token_pools" | "auth_pools">): string[] {
  const out: string[] = [];
  const push = (env: string | undefined): void => {
    if (typeof env !== "string") return;
    const trimmed = env.trim();
    if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
  };
  for (const env of [source.token_env, ...(source.fallback_token_envs ?? [])]) push(env);
  for (const pool of Object.values(source.token_pools ?? {})) {
    for (const env of [pool.token_env, ...(pool.fallback_token_envs ?? [])]) push(env);
  }
  for (const pool of Object.values(source.auth_pools ?? {})) {
    if (pool.kind !== "pat") continue;
    for (const env of [pool.token_env, ...(pool.fallback_token_envs ?? [])]) push(env);
  }
  return out;
}

export function shouldValidateSecretBeforeSave(
  source: Pick<ConfigSourceDoc, "token_env" | "fallback_token_envs" | "token_pools" | "auth_pools">,
  env: string,
  standalone: boolean,
): boolean {
  return standalone && sourcePatTokenEnvs(source).includes(env);
}

// True when ANY of a source's credential envs has a secret set.
export function isSourceTokenSet(
  source: Pick<ConfigSourceDoc, "token_env" | "fallback_token_envs" | "github_app" | "token_pools" | "auth_pools">,
  secrets: Record<string, boolean>,
): boolean {
  return sourceTokenEnvs(source).some((env) => secrets[env] === true);
}

export function configNeedsCredentialSetup(config: ConfigDocument | null, secrets: Record<string, boolean>): boolean {
  if (!config) return true;
  return config.sources.some((source) => source.enabled !== false && sourceTokenEnvs(source).length > 0 && !isSourceTokenSet(source, secrets));
}

export interface ConfigControlInfo {
  enabled: boolean;
  config: ConfigDocument | null;
  error: string | null;
}

export interface SecretsInfo {
  enabled: boolean;
  writable: boolean;
  secrets: Record<string, boolean>;
}

export function configProjectPath(entry: ConfigProjectEntry): string {
  return typeof entry === "string" ? entry : entry.path;
}

// --- diagnostics (the hidden #/debug page) ---
// Liberal mirrors of the read-only operational surfaces: GET /api/stats (store
// statistics from the api sidecar / app server) and GET /api/logs (the writer
// daemon's in-memory recent-log tail). Neither is part of the versioned
// contract; both follow the probe pattern — any failure reads as "unavailable".

export interface StoreStatsSyncRun {
  run_id: number;
  source_id: string;
  mode: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  items_seen: number;
  edges_seen: number;
  activities_seen: number;
  graphql_requests: number | null;
  graphql_cost?: number | null;
  graphql_cost_unknown?: number | null;
  error: string | null;
}

export interface StoreStats {
  generated_at: string;
  db: {
    driver?: string;
    path?: string;
    database?: string;
    schema?: string;
    size_bytes?: number;
    wal_size_bytes?: number;
    page_size?: number;
    page_count?: number;
    schema_version: number;
  };
  tables: Record<string, number>;
  items: {
    live: number;
    tombstoned: number;
    by_kind: Record<string, number>;
    by_state: Record<string, number>;
    by_source: Record<string, number>;
  };
  edges: {
    live: number;
    tombstoned: number;
    by_type: Record<string, number>;
    by_lifecycle: Record<string, number>;
  };
  activities: {
    total: number;
    by_kind: Record<string, number>;
    earliest: string | null;
    latest: string | null;
  };
  sync_runs: StoreStatsSyncRun[];
}

export interface DaemonLogEntry {
  seq: number;
  ts: string;
  level: string; // "info" | "warn" | "error" (liberal: render unknown levels as-is)
  message: string;
}

export interface DaemonLogsInfo {
  enabled: boolean;
  entries: DaemonLogEntry[];
  latest_seq: number;
  capacity: number;
}

// One configured GitHub token's GraphQL rate-limit budget, as probed on demand
// by GET /api/token-rate-limits. Identified by env-var NAME only — the token
// value never crosses this boundary. `ok: false` carries the probe `error`
// instead of the budget fields.
export interface TokenRateLimit {
  source_id: string;
  source_display: string;
  env: string;
  kind?: "pat" | "github_app";
  name?: string; // PAT viewer login or configured GitHub App display name
  strategy?: "failover" | "budget_aware" | "round_robin";
  ok: boolean;
  limit?: number;
  remaining?: number;
  used?: number;
  reset_at?: string; // ISO 8601
  error?: string;
}

export interface TokenRateLimitsInfo {
  generated_at: string | null;
  tokens: TokenRateLimit[];
  error?: string; // a config-load failure on the server (no tokens probed)
}

// --- read-side server capabilities (Settings / Diagnostics) ---
// Non-contract operational metadata from GET /api/capabilities. It contains only
// route availability, Live read status, and optional deployment-provided webhook
// setup hints. It must never contain tokens, webhook secrets, private keys, or
// raw auth material.

export type LiveCapabilityStatus = "unsupported" | "unreachable" | "empty" | "ready";

export interface ServerCapabilities {
  schema: string;
  generated_at?: string | null;
  server: {
    mode?: string;
    contract?: boolean;
    range?: boolean;
    stats?: boolean;
    activity_daily?: boolean;
    review_candidates?: boolean;
    actionable?: boolean;
    graph_neighborhood?: boolean;
  };
  live: {
    reads: boolean;
    snapshot?: boolean;
    stream?: boolean;
    transport?: string[];
    provider_webhooks?: string[];
    status?: LiveCapabilityStatus;
    latest_seq?: number | null;
    latest_event_at?: string | null;
    snapshot_generated_at?: string | null;
    webhook_setup?: {
      provider?: string;
      public_url?: string;
      events?: string[];
    };
    allowlist?: {
      enabled: boolean;
      count: number;
    };
  };
}

// --- live event stream (the #/live page) ---
// View-model mirror of the receiver's `live-event/1` record. Independent of the
// product contract: the Live page renders from these alone, with no contract
// loaded. Extra fields from the server (e.g. delivery metadata) are ignored.
export interface LiveEventActor {
  login: string | null;
  display_name?: string | null;
  avatar_url?: string | null;
  profile_url?: string | null;
}

export interface LiveEventTarget {
  kind: string;
  source_id: string;
  project_path?: string | null;
  number?: number | string | null;
  external_id?: string | null;
  title?: string | null;
  url?: string | null;
}

export interface LiveEvent {
  schema?: string;
  seq: number;
  event_id: string;
  source_id: string;
  provider: string;
  received_at: string;
  occurred_at?: string | null;
  event_type: string;
  action?: string | null;
  category: string;
  actor?: LiveEventActor | null;
  target?: LiveEventTarget | null;
  title?: string | null;
  body?: string | null;
  url?: string | null;
  review_state?: string | null;
  provider_details?: Record<string, unknown> | null;
  raw?: Record<string, unknown> | null;
}

export interface LiveDetailNavigation {
  index: number;
  position: number;
  total: number;
  previous: LiveEvent | null;
  next: LiveEvent | null;
}

export function liveEventKey(ev: Pick<LiveEvent, "source_id" | "event_id" | "seq">): string {
  return `${ev.source_id}:${ev.event_id}:${ev.seq}`;
}

export function liveWorkItemTitle(ev: Pick<LiveEvent, "target">): string | null {
  const target = ev.target;
  if (target?.kind !== "issue" && target?.kind !== "change_request") return null;
  const title = target.title?.trim();
  return title || null;
}

export function liveDetailNavigation(events: readonly LiveEvent[], current: LiveEvent | null): LiveDetailNavigation {
  const currentKey = current ? liveEventKey(current) : null;
  return detailNavigation(events, currentKey ? events.findIndex((ev) => liveEventKey(ev) === currentKey) : -1);
}

export interface LiveSnapshot {
  schema: string;
  events: LiveEvent[];
  max_seq: number;
  generated_at: string;
  // Byte-capped page (receiver): more matching rows exist than `events` carries;
  // `next_before` is the oldest seq returned, to fetch the next-older page.
  truncated?: boolean;
  next_before?: number | null;
}

const diagnosticsTextEncoder = new TextEncoder();

function jsonValueBytes(value: unknown): number {
  const text = JSON.stringify(value);
  return typeof text === "string" ? diagnosticsTextEncoder.encode(text).length : 0;
}

export function contractTopLevelCounts(env: ContractEnvelope): Record<string, number> {
  return {
    sources: env.sources.length,
    items: env.items.length,
    edges: env.edges.length,
    activities: (env.activities ?? []).length,
    activity_daily_days: env.activity_daily?.days.length ?? 0,
    repos: (env.repos ?? []).length,
    aggregates: (env.aggregates ?? []).length,
    repo_stats: (env.repo_stats ?? []).length,
    repo_metrics: (env.repo_metrics ?? []).length,
  };
}

export interface ContractSectionSize {
  key: string;
  label: string;
  bytes: number;
  rows: number | null;
}

export function contractSectionSizes(env: ContractEnvelope): ContractSectionSize[] {
  const sections: Array<{ key: string; label: string; value: unknown; rows: number | null }> = [
    { key: "sources", label: "sources", value: env.sources, rows: env.sources.length },
    { key: "items", label: "items", value: env.items, rows: env.items.length },
    { key: "edges", label: "edges", value: env.edges, rows: env.edges.length },
    { key: "activities", label: "activities", value: env.activities ?? [], rows: (env.activities ?? []).length },
    { key: "activity_daily", label: "activity daily", value: env.activity_daily, rows: env.activity_daily?.days.length ?? null },
    { key: "repos", label: "repos", value: env.repos ?? [], rows: (env.repos ?? []).length },
    { key: "aggregates", label: "aggregates", value: env.aggregates ?? [], rows: (env.aggregates ?? []).length },
    { key: "item_window", label: "item window", value: env.item_window, rows: null },
    { key: "repo_stats", label: "repo stats", value: env.repo_stats ?? [], rows: (env.repo_stats ?? []).length },
    { key: "repo_metrics", label: "repo metrics", value: env.repo_metrics ?? [], rows: (env.repo_metrics ?? []).length },
    { key: "range_query", label: "range query", value: env.range_query, rows: null },
  ];
  return sections
    .filter((section) => section.value !== undefined)
    .map((section) => ({
      key: section.key,
      label: section.label,
      bytes: jsonValueBytes(section.value),
      rows: section.rows,
    }))
    .sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));
}

export interface ContractSourceHealth {
  statusCounts: Record<string, number>;
  oldestSuccessAt: string | null;
  latestSuccessAt: string | null;
}

export function contractSourceHealth(env: ContractEnvelope): ContractSourceHealth {
  const statusCounts = new Map<string, number>();
  const successTimes: string[] = [];
  for (const source of env.sources) {
    const status = source.last_status ?? "unknown";
    statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
    if (source.last_success_at) successTimes.push(source.last_success_at);
  }
  successTimes.sort();
  return {
    statusCounts: Object.fromEntries([...statusCounts].sort(([a], [b]) => a.localeCompare(b))),
    oldestSuccessAt: successTimes[0] ?? null,
    latestSuccessAt: successTimes.at(-1) ?? null,
  };
}

// "53.2 MiB" from a byte count, for the Diagnostics store-size pills.
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  let v = n;
  for (const unit of ["KiB", "MiB", "GiB", "TiB"]) {
    v /= 1024;
    if (v < 1024) return `${v >= 100 ? Math.round(v).toString() : v.toFixed(1)} ${unit}`;
  }
  return `${Math.round(v)} PiB`;
}

// "12s" / "3m 20s" between a sync run's start and finish ("—" while running).
export function runDuration(startedAt: string, finishedAt: string | null): string {
  if (!finishedAt) return "—";
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

// db_path seeded into a config created in-app. Relative to the daemon's
// working directory — the standalone data dir — matching the shipped template.
export const NEW_CONFIG_DB_PATH = "data/symphony.db";
export const STANDALONE_DEFAULT_PROJECT = "sympoies/symphony-board";
export const STANDALONE_DEFAULT_SYNC_INTERVAL_SECONDS = 600;
export const STANDALONE_DEFAULT_FULL_SYNC_INTERVAL_SECONDS = 86400;

export type ConfigSourceKind = "github" | "gitlab";

// Field defaults when adding a source in the editor: canonical hosts get the
// conventional token env names and API endpoints; self-hosted instances get
// the provider's standard URL shapes and a host-derived env name.
export function suggestSourceDefaults(
  kind: ConfigSourceKind,
  hostRaw: string,
): Pick<ConfigSourceDoc, "source_id" | "kind" | "host" | "token_env" | "graphql_url" | "rest_url"> {
  const host = hostRaw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const hostSlug = host.replace(/[^a-z0-9]+/g, "_").toUpperCase();
  if (kind === "github") {
    const canonical = host === "github.com";
    return {
      source_id: `github:${host}`,
      kind,
      host,
      token_env: canonical ? "GITHUB_TOKEN" : `GITHUB_TOKEN_${hostSlug}`,
      graphql_url: canonical ? "https://api.github.com/graphql" : `https://${host}/api/graphql`,
      rest_url: canonical ? "https://api.github.com" : `https://${host}/api/v3`,
    };
  }
  const canonical = host === "gitlab.com";
  return {
    source_id: `gitlab:${host}`,
    kind,
    host,
    token_env: canonical ? "GITLAB_TOKEN" : `GITLAB_TOKEN_${hostSlug}`,
    graphql_url: `https://${host}/api/graphql`,
    rest_url: `https://${host}/api/v4`,
  };
}

export function standaloneDefaultConfig(): ConfigDocument {
  return {
    db_path: NEW_CONFIG_DB_PATH,
    sync: {
      interval_seconds: STANDALONE_DEFAULT_SYNC_INTERVAL_SECONDS,
      full_interval_seconds: STANDALONE_DEFAULT_FULL_SYNC_INTERVAL_SECONDS,
    },
    sources: [
      {
        ...suggestSourceDefaults("github", "github.com"),
        display_name: "GitHub",
        projects: [STANDALONE_DEFAULT_PROJECT],
      },
    ],
  };
}

// Immutable draft mutations for the Sources editor. Each returns a new
// document and leaves fields the editor does not own untouched.

export function configWithSyncCadence(doc: ConfigDocument, patch: Partial<ConfigSyncDoc>): ConfigDocument {
  return {
    ...doc,
    sync: {
      ...(doc.sync ?? {}),
      ...patch,
    },
  };
}

export function configWithSource(doc: ConfigDocument | null, source: ConfigSourceDoc): ConfigDocument {
  const base = doc ?? { db_path: NEW_CONFIG_DB_PATH, sources: [] };
  if (base.sources.some((s) => s.source_id === source.source_id)) return base;
  return { ...base, sources: [...base.sources, source] };
}

export function configWithoutSource(doc: ConfigDocument, sourceId: string): ConfigDocument {
  return { ...doc, sources: doc.sources.filter((s) => s.source_id !== sourceId) };
}

export function configWithSourcePatch(doc: ConfigDocument, sourceId: string, patch: Partial<ConfigSourceDoc>): ConfigDocument {
  return { ...doc, sources: doc.sources.map((s) => (s.source_id === sourceId ? { ...s, ...patch } : s)) };
}

export function configWithProject(doc: ConfigDocument, sourceId: string, pathRaw: string): ConfigDocument {
  const path = pathRaw.trim();
  if (!path) return doc;
  return {
    ...doc,
    sources: doc.sources.map((s) => {
      if (s.source_id !== sourceId) return s;
      if (s.projects.some((p) => configProjectPath(p) === path)) return s;
      return { ...s, projects: [...s.projects, path] };
    }),
  };
}

export function configWithoutProject(doc: ConfigDocument, sourceId: string, path: string): ConfigDocument {
  return {
    ...doc,
    sources: doc.sources.map((s) => (s.source_id === sourceId ? { ...s, projects: s.projects.filter((p) => configProjectPath(p) !== path) } : s)),
  };
}

// Sources whose project set grew between two documents (or are entirely new):
// after a save these need a first (full) sync before their data shows up, so
// the editor offers a source-scoped run for each.
export function sourcesNeedingSync(prev: ConfigDocument | null, next: ConfigDocument | null): string[] {
  if (!next) return [];
  const prevProjects = new Map((prev?.sources ?? []).map((s) => [s.source_id, new Set(s.projects.map(configProjectPath))]));
  const prevEnabled = new Map((prev?.sources ?? []).map((s) => [s.source_id, s.enabled !== false]));
  const out: string[] = [];
  for (const s of next.sources) {
    if (s.enabled === false) continue;
    const before = prevProjects.get(s.source_id);
    if (!before) {
      out.push(s.source_id);
      continue;
    }
    if (prevEnabled.get(s.source_id) === false) {
      out.push(s.source_id);
      continue;
    }
    if (s.projects.some((p) => !before.has(configProjectPath(p)))) out.push(s.source_id);
  }
  return out;
}

// One header status for the narrow tier, where the per-source chips and the sync
// line move behind a popover. A run in flight wins; otherwise the worst source
// status decides, so a single failing source is never hidden by a healthy one.
// `runFailed` is a failed start or a last run that ended in error: the run line
// that reports it sits in the popover, so the button must carry it too.
export function headerSyncState(statuses: readonly string[], running: boolean, runFailed = false): { label: string; tone: string } {
  if (running) return { label: "Syncing", tone: "syncing" };
  if (runFailed || statuses.includes("error")) return { label: "Sync error", tone: "error" };
  if (statuses.includes("partial")) return { label: "Partial", tone: "partial" };
  if (statuses.length > 0 && statuses.every((status) => status === "ok")) return { label: "Synced", tone: "ok" };
  return { label: "Not synced", tone: "unknown" };
}

// The Graph stats disclosure headline on narrow viewports. In focus mode it
// carries the neighborhood summary ("depth 1 · 5 nodes · 5 links · limited by
// depth") that otherwise takes a row of its own above the stats row.
export function graphStatsHeadline({ items, edges, depth, limit }: { items: number; edges: number; depth: string | null; limit: string | null }): string {
  const parts = [...(depth ? [depth.includes("/") || /^\d+$/.test(depth) ? `depth ${depth}` : depth] : []), `${items} nodes`];
  if (edges > 0) parts.push(`${edges} links`);
  if (depth) parts.push(limit ? `limited by ${limit}` : "complete");
  return parts.join(" · ");
}
