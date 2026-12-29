import { RankEntityLabel } from "./ExternalLink.tsx";
import { actorDestinations, branchDestinations } from "../entity-links.ts";
import { Fragment } from "react";
import { ActorLink, EntityLink } from "./ExternalLink.tsx";
import { ExternalLink, NavigationLink } from "./ExternalLink.tsx";
import { DetailNav } from "./DetailNav.tsx";
import { CheckIcon, CopyIcon } from "./icons.tsx";
import { copyText } from "../clipboard.ts";
import { detailNavigation } from "../detail-navigation.ts";
import { useDetailSwipe } from "../useDetailSwipe.ts";
import { ControlDisclosure, MobileControlSheet } from "./ControlDisclosure.tsx";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { ActivityDTO, ActivityDailyDTO, CommitFileStatsDTO } from "@symphony-board/contract";
import { RepoCombobox } from "./RepoCombobox.tsx";
import { SourceRepo } from "./SourceRepo.tsx";
import { CommitsRail } from "./CommitsRail.tsx";
import { DiffStat } from "./DiffStat.tsx";
import { CommitsOverview } from "./CommitsOverview.tsx";
import type { ResolveChangeRequest } from "./ChangeRequests.tsx";
import { CommitDetail } from "./CommitDetail.tsx";
import { useListViewport } from "../useListViewport.ts";
import { useScrollbarGutter } from "../useScrollbarGutter.ts";
import { useContentPaneHeight } from "../useContentPaneHeight.ts";
import { useCommitFileStats } from "../useCommitFileStats.ts";
import { COMMIT_COMPACT_SPLIT_QUERY, COMMITS_PANES_QUERY, COMMITS_STACK_QUERY, NARROW_VIEWPORT_QUERY, type CommitsPanes } from "../layout-tier.ts";
import { useMediaQuery } from "../useMediaQuery.ts";
import { commitScopeIsWhole, sourceDisplayName } from "../model.ts";
import { EMPTY_ACTOR_INDEX, commitsTouching, hotPaths, shortPathLabel, type ActorIndex, type CommitAuthorOption } from "../rail-stats.ts";
import {
  buildCommitRows,
  activityKey,
  commitChangeRequest,
  commitIsMerge,
  commitMessage,
  commitRefs,
  commitSha,
  commitShortSha,
  commitStats,
  commitVirtualRange,
  relativeTime,
  pluralize,
  COMMIT_DEFAULT_VIEWPORT_PX,
  COMMIT_ROW_BODY_HEIGHT_PX,
  COMMIT_ROW_BODY_HEIGHT_NARROW_PX,
  type ColorOf,
  type CommitBranchOption,
  type CommitChangeRequestLink,
  type ResolvedChangeRequest,
  type CommitRepoOption,
  type TimeRange,
} from "../model.ts";

// A cross-provider commit log over ActivityDTO commit rows. Only fields the
// contract carries for EVERY provider appear here, which is why there are no
// GitHub-only badges such as Verified or check counts — and why the `+`/`-`
// line counts do belong, since both providers report them (and the row simply
// shows none where they are unknown, see DiffStat). The row-layout /
// visible-window math lives in model.ts (buildCommitRows / commitVirtualRange);
// this file owns the rendering and the DOM measurement.

// GitHub's `ellipsis` octicon: a rounded box with three cut-out dots, used as the
// "show more / expand description" affordance on a commit row.
function EllipsisIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M0 5.75C0 4.784.784 4 1.75 4h12.5c.966 0 1.75.784 1.75 1.75v4.5A1.75 1.75 0 0 1 14.25 12H1.75A1.75 1.75 0 0 1 0 10.25Zm12 .75a1 1 0 1 0 0 2 1 1 0 0 0 0-2M8 6.5a1 1 0 1 0 0 2 1 1 0 0 0 0-2M5 7.5a1 1 0 1 0-2 0 1 1 0 0 0 2 0" />
    </svg>
  );
}

function CodeIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <path d="m5.7 4-3.5 4 3.5 4" />
      <path d="m10.3 4 3.5 4-3.5 4" />
    </svg>
  );
}

function BranchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <circle cx="4" cy="3.6" r="1.6" />
      <circle cx="12" cy="12.4" r="1.6" />
      <circle cx="4" cy="12.4" r="1.6" />
      <path d="M4 5.2v5.6" />
      <path d="M5.6 3.6h2.8A3.6 3.6 0 0 1 12 7.2v3.6" />
    </svg>
  );
}

function AuthorIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
      <circle cx="8" cy="5.2" r="2.6" />
      <path d="M2.8 13.4a5.2 5.2 0 0 1 10.4 0" />
    </svg>
  );
}

function dateLabel(iso: string, tz: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "unknown date";
  // Pin to en-US so the label reads the same on every viewer's device instead
  // of inheriting the runtime locale (e.g. a zh-TW phone rendered "2026年7月7日").
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: tz }).format(parsed);
}

// Resolves a commit's change request for display. Built by App from the item
// index; `sourceId` is the commit's source, which decides `#` or `!` when the
// item is not loaded.
export type ChangeRequestLinkResolver = (link: CommitChangeRequestLink, sourceId: string) => ResolvedChangeRequest;

function CommitTimeline({
  commits,
  sourceKind,
  colorOf,
  empty,
  timezone,
  selectedKey,
  onSelect,
  resolveChangeRequestLink,
}: {
  commits: ActivityDTO[];
  sourceKind: ReadonlyMap<string, string>;
  colorOf: ColorOf;
  // Empty-state node rendered when there are no rows; falls back to a plain line.
  empty?: ReactNode;
  timezone: string;
  // Selection drives the detail pane in the rail slot. Kept as the activity key
  // rather than an index so it survives a re-filter that moves the row.
  selectedKey: string | null;
  onSelect: (commit: ActivityDTO) => void;
  resolveChangeRequestLink?: ChangeRequestLinkResolver;
}) {
  const [rowBodyHeight, setRowBodyHeight] = useState(COMMIT_ROW_BODY_HEIGHT_PX);
  const [measuredBodyHeights, setMeasuredBodyHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [expandedBodyId, setExpandedBodyId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // Desktop rows are uniform single-line, so they keep the fixed row-body height
  // and skip per-row measurement; the narrow/portrait layout stacks variable
  // content and is measured so each card sizes to its content.
  const narrow = rowBodyHeight > COMMIT_ROW_BODY_HEIGHT_PX;

  // Scroll position, viewport height, and the scroll-to-top reset are shared
  // with the Activity feed. The commit list also derives its row-body height
  // from the container width (narrow = stacked layout) on every measure.
  const { listRef, scrollTop, viewportHeight, handleScroll } = useListViewport<HTMLDivElement>({
    defaultViewportPx: COMMIT_DEFAULT_VIEWPORT_PX,
    resetKey: commits,
    onMeasure: (el) =>
      setRowBodyHeight(el.clientWidth <= 760 ? COMMIT_ROW_BODY_HEIGHT_NARROW_PX : COMMIT_ROW_BODY_HEIGHT_PX),
  });
  // An empty result renders a paragraph instead of the list, so the element
  // this measures mounts late.
  const scrollbarPx = useScrollbarGutter(listRef, [commits.length === 0]);

  // A new `commits` array collapses any expanded body and drops measured row
  // heights (the hook above handles the scroll reset on the same trigger).
  useEffect(() => {
    setExpandedBodyId(null);
    setMeasuredBodyHeights(new Map());
  }, [commits]);

  // Width breakpoint flips the row layout, so any heights measured at the old
  // width no longer apply.
  useEffect(() => {
    setMeasuredBodyHeights(new Map());
  }, [rowBodyHeight]);

  useEffect(() => {
    if (!copiedId) return;
    const timeout = window.setTimeout(() => setCopiedId(null), 1200);
    return () => window.clearTimeout(timeout);
  }, [copiedId]);

  const layout = useMemo(
    () => buildCommitRows({ commits, rowBodyHeight, expandedBodyId, measuredBodyHeights, timezone }),
    [commits, expandedBodyId, measuredBodyHeights, rowBodyHeight, timezone],
  );
  const virtual = useMemo(
    () => commitVirtualRange({
      rows: layout.rows,
      totalHeightPx: layout.totalHeightPx,
      scrollTop,
      viewportHeight,
    }),
    [layout, scrollTop, viewportHeight],
  );
  const visibleRows = useMemo(() => layout.rows.slice(virtual.start, virtual.end), [layout.rows, virtual.start, virtual.end]);

  // Measure each rendered narrow row's natural body height and feed it back into
  // the layout so cards size to content (no fixed blank space) while the list
  // stays virtualized. Desktop keeps the fixed height. Measurement is driven by
  // a ResizeObserver whose callback runs ASYNCHRONOUSLY — crucially decoupled
  // from the render cycle, so updating heights never re-enters a layout effect
  // and loops (React error #185). The functional update returns the previous map
  // unchanged when nothing moved, so the observer goes quiet once it settles.
  const measureObserverRef = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const list = listRef.current;
      if (!list) return;
      const bodies = list.querySelectorAll<HTMLElement>(".commit-row-body[data-commit-id]");
      setMeasuredBodyHeights((previous) => {
        let next: Map<string, number> | null = null;
        bodies.forEach((el) => {
          const id = el.dataset.commitId;
          if (!id) return;
          const height = Math.ceil(el.getBoundingClientRect().height);
          if (height <= 0 || previous.get(id) === height) return;
          if (!next) next = new Map(previous);
          next.set(id, height);
        });
        return next ?? previous;
      });
    });
    measureObserverRef.current = observer;
    return () => {
      observer.disconnect();
      measureObserverRef.current = null;
    };
  }, [listRef]);

  // (Re)observe the currently rendered row bodies whenever the visible set
  // changes. This only sets up observation — it never calls setState — so it
  // cannot feed back into itself; the observer's async callback owns the height
  // updates. `disconnect()` first drops bodies that scrolled out (no leak).
  useLayoutEffect(() => {
    const observer = measureObserverRef.current;
    const list = listRef.current;
    if (!narrow || !observer || !list) return;
    observer.disconnect();
    list.querySelectorAll<HTMLElement>(".commit-row-body[data-commit-id]").forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [narrow, visibleRows, expandedBodyId, listRef]);

  if (commits.length === 0) return <>{empty ?? <p className="empty">No commits.</p>}</>;

  return (
    <div
      ref={listRef}
      className="commit-list"
      // The row HEIGHT is chosen from this container's width (onMeasure above),
      // so the layout that fills that height has to be chosen the same way. It
      // used to be a viewport media query, which disagreed with the measurement
      // at exactly the size the Commits column lands on in a desktop window: a
      // ~730px list inside a ~1900px viewport reserved the tall card and then
      // drew the one-line desktop meta into it, leaving ~56px of dead space
      // under three ellipsized facts.
      data-row-layout={narrow ? "stacked" : "inline"}
      role="list"
      aria-label="Commits"
      onScroll={handleScroll}
      style={
        {
          "--commit-row-body-height": `${rowBodyHeight}px`,
          // What the stylesheet pulls back out of the track so the gap beside
          // this list matches every other pane gap. See --list-scrollbar in
          // styles.css.
          "--list-scrollbar": `${scrollbarPx}px`,
        } as CSSProperties
      }
    >
      {/* Offset the window once. Its rows flow at their natural heights even
          before the observer has measured a wrapped title. */}
      <div
        className="commit-virtual-space"
        style={{ height: virtual.totalHeightPx, paddingTop: visibleRows[0]?.offset }}
      >
        {visibleRows.map((row) => {
          const { commit, index, showDate, body, expanded } = row;
          const sha = commitSha(commit);
          const short = commitShortSha(commit);
          // Stable identity for this commit row (the contract dropped the redundant
          // activity `id` in 4.0.0; reconstruct it from source_id|external_id).
          const rowKey = activityKey(commit);
          const copied = copiedId === rowKey;
          const refs = commitRefs(commit);
          const merge = commitIsMerge(commit);
          // Only a link draws anything: "none" and "unknown" both leave the row
          // as it was, since a row is no place to tell them apart.
          const link = resolveChangeRequestLink ? commitChangeRequest(commit) : undefined;
          const changeRequest = link && resolveChangeRequestLink ? resolveChangeRequestLink(link, commit.source_id) : null;
          const accentColor = colorOf(commit.source_id, commit.project_path);
          const actor = commit.actor ? `@${commit.actor}` : "unknown author";
          return (
            <article
              key={rowKey}
              className={`commit-row${showDate ? " commit-row-has-date" : ""}${expanded ? " commit-row-expanded" : ""}${accentColor ? " commit-row-accent" : ""}${rowKey === selectedKey ? " commit-row-selected" : ""}`}
              role="listitem"
              aria-posinset={index + 1}
              aria-setsize={commits.length}
              aria-current={rowKey === selectedKey ? "true" : undefined}
              // Selecting from the row background. The controls inside the row
              // (sha copy, provider link, body expander) each stop propagation,
              // so one click still does exactly one thing.
              //
              // The row carries tabIndex + Enter/Space itself rather than being
              // wrapped in a button: the detail pane is the only way to read a
              // full commit message, so a mouse-only path would put that behind
              // a pointer, and a <button> wrapper here would nest the row's own
              // interactive controls inside a button.
              tabIndex={0}
              onClick={() => onSelect(commit)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key !== "Enter" && e.key !== " ") return;
                e.preventDefault();
                onSelect(commit);
              }}
              style={
                {
                  "--commit-row-height": `${row.height}px`,
                  "--repo-color": accentColor ?? undefined,
                } as CSSProperties
              }
            >
              {showDate ? (
                <div className="commit-date-slot">
                  <span>Commits on {dateLabel(commit.occurred_at, timezone)}</span>
                </div>
              ) : null}
              <div className="commit-row-body" data-commit-id={rowKey}>
                <div className="commit-row-main">
                  <div className="commit-title-line">
                    {commit.url ? (
                      <ExternalLink className="commit-message-link" href={commit.url} target="_blank" rel="noopener noreferrer">
                        {commitMessage(commit)}
                      </ExternalLink>
                    ) : (
                      <span className="commit-message-link commit-message-text">{commitMessage(commit)}</span>
                    )}
                    {body ? (
                      <button
                        type="button"
                        className="commit-body-toggle"
                        aria-label={`${expanded ? "Hide" : "Show"} commit body ${short ?? index + 1}`}
                        aria-expanded={expanded}
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedBodyId(expanded ? null : rowKey);
                        }}
                      >
                        <EllipsisIcon />
                      </button>
                    ) : null}
                  </div>
                  <div className="commit-row-meta">
                    {/* Grouped so the stacked layout can give each FACT its own
                        line: the provider mark belongs to the repo path, not to
                        whatever follows it. */}
                    <span className="commit-meta-repo">
                      <SourceRepo sourceId={commit.source_id} kind={sourceKind.get(commit.source_id)} repo={commit.project_path} />
                    </span>
                    <span className="commit-meta-who"><ActorLink sourceId={commit.source_id} name={commit.actor} url={typeof commit.details?.actor_profile_url === "string" ? commit.details.actor_profile_url : null}>{actor}</ActorLink> committed {relativeTime(commit.occurred_at)}</span>
                    {/* Before the branch chips, which are what gets clipped when
                        the meta line runs out of room. */}
                    {changeRequest ? (
                      changeRequest.href ? (
                        <NavigationLink
                          className="commit-cr-chip"
                          href={changeRequest.href}
                          title={changeRequest.view.title ?? "Change request"}
                          onClick={(e) => e.stopPropagation()}
                          {...(changeRequest.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                        >
                          {changeRequest.view.label}
                        </NavigationLink>
                      ) : (
                        <span className="commit-cr-chip" title={changeRequest.view.title ?? "Change request"}>
                          {changeRequest.view.label}
                        </span>
                      )
                    ) : null}
                    {changeRequest ? <EntityLink sourceId={commit.source_id} entity={{ kind: "change_request", projectPath: commit.project_path, iid: changeRequest.view.iid, url: changeRequest.view.url }} aria-label={`Open ${changeRequest.view.label} on provider`}>↗</EntityLink> : null}
                    {/* Default branch first (commitRefs), since the row has room for
                        two: a commit on `main` and three feature branches should
                        say `main`. */}
                    {refs.slice(0, 2).map((ref) => (
                      <span
                        key={ref.name}
                        className="commit-ref-chip"
                        data-default={ref.isDefault ? "true" : undefined}
                        title={ref.isDefault ? `${ref.name} · default branch` : undefined}
                      >
                        <EntityLink sourceId={commit.source_id} entity={{ kind: "branch", projectPath: commit.project_path, ref: ref.name }}>{ref.name}</EntityLink>
                      </span>
                    ))}
                  </div>
                  {expanded && body ? (
                    <div className="commit-body-panel">
                      <pre>{body}</pre>
                    </div>
                  ) : null}
                </div>
                <div className="commit-row-actions">
                  {/* A merge has no line counts by design. Saying so is what
                      separates it from a commit whose counts are unknown, which
                      shows nothing here. */}
                  {merge ? (
                    <span className="commit-merge-tag" title="Merge commit: its lines are counted in the commits it brought in">
                      merge
                    </span>
                  ) : (
                    <DiffStat stats={commitStats(commit)} />
                  )}
                  {short ? <ExternalLink href={commit.url}><code className="commit-sha">{short}</code></ExternalLink> : null}
                  <button
                    type="button"
                    className={`commit-icon-button commit-copy-button${copied ? " is-copied" : ""}`}
                    aria-label={sha ? `Copy commit hash ${short ?? sha}` : "Commit hash unavailable"}
                    title={sha ? "Copy commit hash" : "Commit hash unavailable"}
                    disabled={!sha}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!sha) return;
                      void copyText(sha).then(() => setCopiedId(rowKey), () => {});
                    }}
                  >
                    {copied ? <CheckIcon /> : <CopyIcon />}
                    {copied ? <span className="commit-copy-tooltip" role="status">Copied!</span> : null}
                  </button>
                  {commit.url ? (
                    <ExternalLink
                      className="commit-icon-button"
                      href={commit.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="Open commit"
                      title="Open commit"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <CodeIcon />
                    </ExternalLink>
                  ) : null}
                </div>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

export function CommitsPage({
  actorAvatars,
  detailRouteOpen, onOpenDetailRoute, onCloseDetailRoute, onClearDetailRoute,
  commits: routeCommits,
  windowTotal,
  totalCommits,
  repoOptions,
  branchOptions,
  authorOptions,
  selectedSource,
  selectedRepo,
  selectedBranch,
  selectedAuthor,
  railRepoSource: routeRepoSource,
  railAuthorSource: routeAuthorSource,
  railBranchSource: routeBranchSource,
  sourceOptions,
  activityDaily,
  fileAggregate = null,
  actorIndex = EMPTY_ACTOR_INDEX,
  followLatest,
  onFollowLatest,
  fileStats,
  resolveChangeRequestLink,
  mergeCount = 0,
  hideMerges = false,
  onHideMerges,
  hiddenRepos = 0,
  hiddenSources = 0,
  onRepo,
  onBranch,
  onAuthor,
  onSource,
  range,
  timezone,
  sourceKind,
  colorOf,
  emptyState,
}: {
  actorAvatars?: ReadonlyMap<string, string>;
  detailRouteOpen: boolean;
  onOpenDetailRoute: () => void;
  onCloseDetailRoute: () => void;
  onClearDetailRoute: () => void;
  commits: ActivityDTO[];
  windowTotal: number;
  totalCommits: number;
  repoOptions: CommitRepoOption[];
  branchOptions: CommitBranchOption[];
  // Author options for the toolbar filter: the author facet source, merged
  // through the contract actor directory. Bots are kept — see
  // rail-stats.commitAuthorOptions.
  authorOptions: CommitAuthorOption[];
  selectedSource: string | null;
  selectedRepo: string | null;
  selectedBranch: string | null;
  selectedAuthor: string | null;
  // Facet sources for the digest rail: each already has every filter applied
  // except the one its own list drives.
  railRepoSource: ActivityDTO[];
  railAuthorSource: ActivityDTO[];
  railBranchSource: ActivityDTO[];
  // Every source id with a commit in the loaded window, for the source chips.
  // Commits filter on ONE source at a time (filterCommits compares source_id by
  // equality, and a repo pin carries its own source), so the chips select rather
  // than multi-select — unlike Activity's, which are a true facet set.
  sourceOptions: string[];
  // Full-history per-day/per-kind counts, for the trailing-12-month rhythm
  // calendar. The emitted activities[] is windowed and cannot reach that far.
  activityDaily: ActivityDailyDTO | null;
  // The contract's per-repository file aggregate (`commit_file_stats`, 4.9.0),
  // or null on a payload without one or whose commit window is not the rows
  // on screen. Not to be confused with `fileStats` below, the opt-in that
  // reads ONE opened commit's files on demand.
  fileAggregate?: CommitFileStatsDTO | null;
  // Contract actor directory as lookups, for the author ranking and count.
  actorIndex?: ActorIndex;
  followLatest: boolean;
  onFollowLatest: () => void;
  // Settings opt-in: ask the server for the selected commit's per-file
  // diffstat, rendered at the head of the digest rail. Off by default, because
  // it is one provider read per commit the pane shows.
  fileStats: boolean;
  // Joins a commit's change request (contract 4.8.2) with its item and a way
  // to open it. Absent on a board with no item index, where the row chip, the
  // detail row and the pane are simply not drawn.
  resolveChangeRequestLink?: ChangeRequestLinkResolver;
  // Merge commits in the loaded window (before the preference applies), and the
  // device preference that leaves them out of the page. The control is offered
  // only while there is a merge to hide or the preference is already on.
  mergeCount?: number;
  hideMerges?: boolean;
  onHideMerges?: (hide: boolean) => void;
  // How many repositories and sources Settings hides. `commits` already has
  // them removed; the page only needs to know THAT something is, because the
  // full-history aggregate it compares against does not.
  hiddenRepos?: number;
  hiddenSources?: number;
  onRepo: (repo: CommitRepoOption | null) => void;
  onBranch: (branch: string | null) => void;
  onAuthor: (author: string | null) => void;
  onSource: (source: string | null) => void;
  range: TimeRange;
  timezone: string;
  sourceKind: ReadonlyMap<string, string>;
  colorOf: ColorOf;
  // Shared empty-state node, rendered in place of the timeline when empty.
  emptyState?: ReactNode;
}) {
  // ---- hot path filter -------------------------------------------------------
  // A row of the Hot files pane narrows the page to the commits that touched
  // that path. Page-local, like the selection: it is a way of reading this
  // range, and the aggregate it comes from changes with the range.
  //
  // The aggregate is per repository and pre-computed, so it can be re-ranked
  // across the repositories on screen but not for a subset of one repository's
  // commits. Under an author or branch filter it is therefore withheld
  // altogether rather than shown describing commits that are not on screen.
  const [pathKey, setPathKey] = useState<string | null>(null);
  const fileRepoKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const c of routeCommits) if (c.project_path) keys.add(`${c.source_id}|${c.project_path}`);
    return keys;
  }, [routeCommits]);
  const usableAggregate = fileAggregate && !selectedAuthor && !selectedBranch ? fileAggregate : null;
  // Looked up again on every change rather than stored: the row the key names
  // may be gone after a range change, and then the filter is simply off.
  const activePath = useMemo(() => {
    if (!pathKey || !usableAggregate) return null;
    for (const kind of ["files", "dirs"] as const) {
      const match = hotPaths(usableAggregate, fileRepoKeys, kind, 0)?.rows.find((row) => row.key === pathKey);
      if (match) return match;
    }
    return null;
  }, [pathKey, usableAggregate, fileRepoKeys]);
  // The list AND the three facet sources, so every pane still describes the
  // rows the list renders.
  const commits = useMemo(() => (activePath ? commitsTouching(routeCommits, activePath) : routeCommits), [routeCommits, activePath]);
  const railRepoSource = useMemo(() => (activePath ? commitsTouching(routeRepoSource, activePath) : routeRepoSource), [routeRepoSource, activePath]);
  const railAuthorSource = useMemo(() => (activePath ? commitsTouching(routeAuthorSource, activePath) : routeAuthorSource), [routeAuthorSource, activePath]);
  const railBranchSource = useMemo(() => (activePath ? commitsTouching(routeBranchSource, activePath) : routeBranchSource), [routeBranchSource, activePath]);
  // Coverage for the overview's "files changed" tile, over the same
  // repositories the pane ranks.
  const fileCoverage = useMemo(() => hotPaths(usableAggregate, fileRepoKeys, "files", 1), [usableAggregate, fileRepoKeys]);

  // Selection lives in the page, not the route: a commit is a transient thing to
  // read, unlike the repo/branch/author filters, which are shareable state. The
  // mode is explicit so clicking a row can pin it even while the device preference
  // remains enabled; only the release control returns the pane to auto-follow.
  const [detailMode, setDetailMode] = useState<
    | { kind: "closed" }
    | { kind: "hidden-following"; latestKey: string | null }
    | { kind: "following" }
    | { kind: "pinned"; key: string }
  >(() => (followLatest ? { kind: "following" } : { kind: "closed" }));
  const isNarrow = useMediaQuery(NARROW_VIEWPORT_QUERY);
  const isCompactSplit = useMediaQuery(COMMIT_COMPACT_SPLIT_QUERY);
  // The pane tiers: from the laptop tier both supporting columns carry the full
  // set of panes, stacked; from the wide tier they lay them out two-up. Decided
  // here, once, so the two columns can never disagree about which layout they
  // are in. See layout-tier.ts.
  const widePanes = useMediaQuery(COMMITS_PANES_QUERY);
  const stackPanes = useMediaQuery(COMMITS_STACK_QUERY);
  const panes: CommitsPanes | null = widePanes ? "wide" : stackPanes ? "stack" : null;
  const [mobilePane, setMobilePane] = useState<"info" | "files">("info");
  const mobileDetailOpen = isNarrow && detailRouteOpen;
  useEffect(() => {
    if (!isNarrow) {
      if (detailRouteOpen) onClearDetailRoute();
      setMobilePane("info");
    }
  }, [isNarrow, detailRouteOpen, onClearDetailRoute]);
  const previousFollowLatest = useRef(followLatest);
  useEffect(() => {
    const previous = previousFollowLatest.current;
    previousFollowLatest.current = followLatest;
    if (previous === followLatest) return;
    setDetailMode((current) => {
      if (followLatest) {
        return current.kind === "closed" || current.kind === "hidden-following"
          ? { kind: "following" }
          : current;
      }
      if (current.kind === "hidden-following") return { kind: "closed" };
      if (current.kind !== "following") return current;
      const latest = commits[0];
      return latest ? { kind: "pinned", key: activityKey(latest) } : { kind: "closed" };
    });
  }, [commits, followLatest]);
  // A pin is valid only while its row remains visible. If a filter removes it,
  // resume the configured mode instead of retaining a stale hidden selection.
  useEffect(() => {
    if (detailMode.kind !== "pinned") return;
    if (commits.some((commit) => activityKey(commit) === detailMode.key)) return;
    setDetailMode(followLatest && commits.length > 0 ? { kind: "following" } : { kind: "closed" });
  }, [commits, detailMode, followLatest]);
  // Closing the pane hides it without cancelling the enabled preference. A new
  // first row (new data or a changed filter) makes that retained intent visible
  // again, matching the pre-pin follow behavior without reopening immediately.
  useEffect(() => {
    if (detailMode.kind !== "hidden-following" || !followLatest) return;
    const latest = commits[0];
    const latestKey = latest ? activityKey(latest) : null;
    if (latestKey !== detailMode.latestKey) {
      setDetailMode(latest ? { kind: "following" } : { kind: "hidden-following", latestKey: null });
    }
  }, [commits, detailMode, followLatest]);
  const selectedCommit = useMemo(() => {
    if (detailMode.kind === "following") return commits[0] ?? null;
    if (detailMode.kind === "pinned") {
      return commits.find((commit) => activityKey(commit) === detailMode.key) ?? null;
    }
    return null;
  }, [commits, detailMode]);
  const selectedKey = selectedCommit ? activityKey(selectedCommit) : null;
  // The selected commit's change request: a resolved link, `null` for "the
  // producer looked and there is none", `undefined` for "no answer". The detail
  // pane has room to say which, unlike a list row.
  const selectedChangeRequest = useMemo(() => {
    if (!selectedCommit || !resolveChangeRequestLink) return undefined;
    const link = commitChangeRequest(selectedCommit);
    return link ? resolveChangeRequestLink(link, selectedCommit.source_id) : link;
  }, [selectedCommit, resolveChangeRequestLink]);
  // Stable while the resolver is, so the memoized pane does not redraw when a
  // commit is selected.
  const resolveChangeRequestGroup = useMemo<ResolveChangeRequest | undefined>(
    () =>
      resolveChangeRequestLink
        ? (group) => resolveChangeRequestLink({ ref: group.ref, iid: group.iid }, group.sourceId)
        : undefined,
    [resolveChangeRequestLink],
  );
  const selectedIndex = commits.findIndex((commit) => activityKey(commit) === selectedKey);
  const detailNav = detailNavigation(commits, selectedIndex);
  const navigateDetail = (direction: "previous" | "next") => {
    const commit = direction === "next" ? detailNav.next : detailNav.previous;
    if (commit) setDetailMode({ kind: "pinned", key: activityKey(commit) });
  };
  const { handleDetailTouchStart, handleDetailTouchEnd, handleDetailTouchCancel } = useDetailSwipe(
    selectedKey, navigateDetail, (target) => mobileDetailOpen ||
      (!target.closest(".commits-overview") && Boolean(target.closest(".commits-context, .commits-compact-support, .commit-files"))),
  );
  useEffect(() => {
    if (!selectedCommit && detailRouteOpen) onClearDetailRoute();
  }, [selectedCommit, detailRouteOpen, onClearDetailRoute]);
  // Phone taps and the visible compact detail column include changed files.
  // Compact follow mode keeps those files in sync with its selected commit;
  // wider desktop rails still require the Settings opt-in.
  const changedFiles = useCommitFileStats(
    fileStats || mobileDetailOpen || (isCompactSplit && !!selectedCommit),
    selectedCommit?.source_id ?? null,
    selectedCommit?.project_path ?? null,
    selectedCommit ? commitSha(selectedCommit) : null,
  );
  const releasePin = () => {
    setDetailMode(commits.length > 0 ? { kind: "following" } : { kind: "closed" });
    onFollowLatest();
  };
  const closeDetail = () => {
    if (mobileDetailOpen) onCloseDetailRoute();
    setMobilePane("info");
    const latest = commits[0];
    setDetailMode(
      followLatest
        ? { kind: "hidden-following", latestKey: latest ? activityKey(latest) : null }
        : { kind: "closed" },
    );
  };
  const countLabel =
    commits.length === windowTotal ? `${commits.length} in range` : `${commits.length} of ${windowTotal}`;

  // The source, repo and branch SCM filters are rarely changed, so on
  // narrow/portrait they collapse behind a summary disclosure (same pattern as
  // the date range) and the commit feed gets the first screen. Desktop always
  // shows them. Foldable screens expand the inline toolbar on demand.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterSheetTab, setFilterSheetTab] = useState<"repo" | "branch" | "author">("repo");
  const activeFilterCount =
    (selectedRepo ? 1 : 0) + (selectedBranch ? 1 : 0) + (selectedSource ? 1 : 0) + (selectedAuthor ? 1 : 0) + (hideMerges ? 1 : 0) + (activePath ? 1 : 0);
  // The summary has to name every filter the count counts, or a pinned source
  // reads as "1 active" over the words "all repos · all branches".
  const filtersSummary =
    activeFilterCount === 0
      ? "all repos · all branches · all authors"
      : [
          selectedSource ? sourceDisplayName(selectedSource) : null,
          selectedRepo ?? "all repos",
          selectedBranch ?? "all branches",
          selectedAuthor ?? "all authors",
          hideMerges ? "no merges" : null,
          activePath ? shortPathLabel(activePath.path) : null,
        ]
          .filter(Boolean)
          .join(" · ");
  const closeFiltersOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") setFiltersOpen(false);
  };
  const selectedRepoKey = selectedRepo ? `${selectedSource ?? ""}|${selectedRepo}` : null;
  // The commit list is the page's content pane: it fills the viewport below the
  // split instead of taking a fixed 74dvh, which on a 4K panel ran its last row
  // past the viewport bottom. Published on the split because its top is the
  // list's top; only .commit-list reads the var. See pane-height.ts.
  const { paneRef: splitPaneRef, paneHeightStyle } = useContentPaneHeight<HTMLDivElement>([
    commits.length,
    selectedKey,
  ]);
  useLayoutEffect(() => {
    if (isCompactSplit) {
      document.querySelector<HTMLElement>(".commits-compact-support")?.scrollTo(0, 0);
    }
    if (!mobileDetailOpen) return;
    const split = document.querySelector<HTMLElement>(".commits-split[data-mobile-detail-open='true']");
    split?.querySelector<HTMLElement>(".commits-context")?.scrollTo(0, 0);
    split?.querySelector<HTMLElement>(":scope > .commits-rail")?.scrollTo(0, 0);
    split?.querySelector<HTMLButtonElement>(".commit-mobile-back")?.focus({ preventScroll: true });
  }, [isCompactSplit, mobileDetailOpen, selectedKey]);
  // The same chip row Activity uses for its source facet, so switching tabs does
  // not switch filter idioms. Hidden when there is nothing to choose between
  // (a single-source board) unless one is already pinned by a drill-down, which
  // must stay visible and clearable.
  const sourceChips =
    sourceOptions.length > 1 || selectedSource ? (
      <div className="toggle-group commits-source-group">
        <span className="toggle-label">source</span>
        {[...new Set([...sourceOptions, ...(selectedSource ? [selectedSource] : [])])].map((id) => (
          <Fragment key={id}><button
            type="button"
            className={`toggle${id === selectedSource ? " toggle-on" : ""}`}
            onClick={() => onSource(id === selectedSource ? null : id)}
            title={id}
          >
            {sourceDisplayName(id)}
          </button><EntityLink sourceId={id} entity={{ kind: "source" }} aria-label={`Open ${sourceDisplayName(id)} on provider`}>↗</EntityLink></Fragment>
        ))}
      </div>
    ) : null;
  // A pressed button rather than a checkbox, like the source chips beside it:
  // the toolbar's other controls are all "what am I looking at", and this is
  // one more of those.
  const mergeToggle =
    onHideMerges && (mergeCount > 0 || hideMerges) ? (
      <button
        type="button"
        className={`toggle commits-merge-toggle${hideMerges ? " toggle-on" : ""}`}
        aria-pressed={hideMerges}
        title={`${mergeCount.toLocaleString("en-US")} merge ${pluralize(mergeCount, "commit")} in range`}
        onClick={() => onHideMerges(!hideMerges)}
      >
        hide merges
      </button>
    ) : null;
  // The path the page is narrowed to, as a chip that clears it. It is set from
  // the Hot files pane, which a filter sheet or a narrower tier does not show,
  // so the way out has to be here.
  const pathChip = activePath ? (
    <button
      type="button"
      className="toggle toggle-on commits-path-chip"
      title={`Only commits that touched ${activePath.path} in ${activePath.projectPath}. Select to clear.`}
      onClick={() => setPathKey(null)}
    >
      {`path: ${shortPathLabel(activePath.path)} ×`}
    </button>
  ) : null;
  const filterBody = () => (
    <div className="commits-toolbar commits-toolbar-inline">
      {sourceChips}
      <div className="commits-filter">
        <RepoCombobox options={repoOptions} selectedSource={selectedSource} value={selectedRepo} onChange={onRepo} sourceKind={sourceKind} />
        <span className="muted commits-filter-hint">
          {repoOptions.length} {pluralize(repoOptions.length, "repo")} with commits
          {branchOptions.length > 0 ? ` · ${branchOptions.length} ${pluralize(branchOptions.length, "branch", "branches")}` : ""}
        </span>
      </div>
      <label className="commit-branch-select">
        <BranchIcon />
        <select
          aria-label="Filter commits by branch"
          value={selectedBranch ?? ""}
          disabled={branchOptions.length === 0}
          onChange={(event) => onBranch(event.target.value || null)}
        >
          <option value="">All branches</option>
          {selectedBranch && !branchOptions.some((option) => option.branch === selectedBranch) ? (
            <option value={selectedBranch}>{selectedBranch}</option>
          ) : null}
          {branchOptions.map((option) => (
            <option key={option.branch} value={option.branch}>
              {option.branch} ({option.count})
            </option>
          ))}
        </select>
      </label>
      {selectedBranch ? <RankEntityLabel label={selectedBranch} entities={branchDestinations(railBranchSource, selectedBranch)}>↗</RankEntityLabel> : null}
      {/* Author, the third SCM filter the route has always carried. Until now
          only the digest rail could set it, which left it unreachable wherever
          the rail is a sheet — and unfindable even on desktop, since nothing
          named it. Same shape as the branch select so the two read as a pair. */}
      <label className="commit-author-select">
        <AuthorIcon />
        <select
          aria-label="Filter commits by author"
          value={selectedAuthor ?? ""}
          // Never disabled while an author is pinned. The options are the facet
          // source, and a repo pin can empty it of the very author being
          // filtered on — disabling then would strand the filter with no way to
          // clear it from the control that shows it.
          disabled={authorOptions.length === 0 && !selectedAuthor}
          onChange={(event) => onAuthor(event.target.value || null)}
        >
          <option value="">All authors</option>
          {/* A route can name an author the current facet source no longer
              contains (a shared link, or a repo pin that excludes them). Keep
              it selectable so the control still shows what is being filtered
              instead of silently snapping back to "All authors". */}
          {selectedAuthor && !authorOptions.some((option) => option.author === selectedAuthor) ? (
            <option value={selectedAuthor}>{selectedAuthor}</option>
          ) : null}
          {authorOptions.map((option) => (
            <option key={option.author} value={option.author}>
              {option.author} ({option.count})
            </option>
          ))}
        </select>
      </label>
      {selectedAuthor ? <RankEntityLabel label={selectedAuthor} entities={actorDestinations(railAuthorSource, selectedAuthor, actorIndex)}>↗</RankEntityLabel> : null}
      {mergeToggle}
      {pathChip}
    </div>
  );
  const repoFilterSection = () => (
    <div className="commit-filter-section" data-panel="repo">
      <div className="commit-filter-section-head">
        <strong>Repo</strong>
        <span className="muted">
          {repoOptions.length} {pluralize(repoOptions.length, "repo")}
        </span>
      </div>
      <div className="commit-filter-option-list">
        <button
          type="button"
          className={`commit-filter-option${selectedRepo ? "" : " is-selected"}`}
          data-kind="repo-all"
          aria-pressed={!selectedRepo}
          onClick={() => onRepo(null)}
        >
          <span className="commit-filter-option-main">All repos</span>
          <span className="commit-filter-option-meta">{windowTotal} {pluralize(windowTotal, "commit")}</span>
        </button>
        {repoOptions.map((option) => {
          const key = `${option.source_id}|${option.project_path}`;
          const selected = key === selectedRepoKey;
          return (
            <Fragment key={key}><button
              type="button"
              className={`commit-filter-option${selected ? " is-selected" : ""}`}
              data-kind="repo"
              aria-pressed={selected}
              onClick={() => onRepo(option)}
            >
              <span className="commit-filter-option-main">{option.project_path}</span>
              <span className="commit-filter-option-meta">
                {option.count} {pluralize(option.count, "commit")} · {sourceKind.get(option.source_id) ?? option.source_id}
              </span>
            </button><EntityLink sourceId={option.source_id} entity={{ kind: "repo", projectPath: option.project_path }} aria-label={`Open ${option.project_path} repository`}>↗</EntityLink></Fragment>
          );
        })}
      </div>
    </div>
  );
  const branchFilterSection = () => (
    <div className="commit-filter-section commit-filter-section-branch" data-panel="branch">
      <div className="commit-filter-section-head">
        <strong>Branch</strong>
        <span className="muted">
          {branchOptions.length} {pluralize(branchOptions.length, "branch", "branches")}
        </span>
      </div>
      <div className="commit-filter-option-list">
        <button
          type="button"
          className={`commit-filter-option${selectedBranch ? "" : " is-selected"}`}
          data-kind="branch-all"
          aria-pressed={!selectedBranch}
          onClick={() => onBranch(null)}
          disabled={branchOptions.length === 0}
        >
          <span className="commit-filter-option-main">All branches</span>
          <span className="commit-filter-option-meta">{windowTotal} {pluralize(windowTotal, "commit")}</span>
        </button>
        {selectedBranch && !branchOptions.some((option) => option.branch === selectedBranch) ? (
          <button
            type="button"
            className="commit-filter-option is-selected"
            data-kind="branch"
            aria-pressed="true"
            onClick={() => onBranch(selectedBranch)}
          >
            <span className="commit-filter-option-main">{selectedBranch}</span>
            <span className="commit-filter-option-meta">selected</span>
          </button>
        ) : null}
        {branchOptions.map((option) => (
          <Fragment key={option.branch}><button
            type="button"
            className={`commit-filter-option${option.branch === selectedBranch ? " is-selected" : ""}`}
            data-kind="branch"
            aria-pressed={option.branch === selectedBranch}
            onClick={() => onBranch(option.branch)}
          >
            <span className="commit-filter-option-main">{option.branch}</span>
            <span className="commit-filter-option-meta">
              {option.count} {pluralize(option.count, "commit")}
            </span>
          </button><RankEntityLabel label={option.branch} entities={branchDestinations(railBranchSource, option.branch)}>↗</RankEntityLabel></Fragment>
        ))}
      </div>
    </div>
  );
  const authorFilterSection = () => (
    <div className="commit-filter-section commit-filter-section-author" data-panel="author">
      <div className="commit-filter-section-head">
        <strong>Author</strong>
        <span className="muted">
          {authorOptions.length} {pluralize(authorOptions.length, "author")}
        </span>
      </div>
      <div className="commit-filter-option-list">
        <button
          type="button"
          className={`commit-filter-option${selectedAuthor ? "" : " is-selected"}`}
          data-kind="author-all"
          aria-pressed={!selectedAuthor}
          onClick={() => onAuthor(null)}
          // Same reason as the toolbar select: clearing must stay reachable
          // when the facet source no longer contains the pinned author.
          disabled={authorOptions.length === 0 && !selectedAuthor}
        >
          <span className="commit-filter-option-main">All authors</span>
          <span className="commit-filter-option-meta">{windowTotal} {pluralize(windowTotal, "commit")}</span>
        </button>
        {selectedAuthor && !authorOptions.some((option) => option.author === selectedAuthor) ? (
          <button
            type="button"
            className="commit-filter-option is-selected"
            data-kind="author"
            aria-pressed="true"
            onClick={() => onAuthor(selectedAuthor)}
          >
            <span className="commit-filter-option-main">{selectedAuthor}</span>
            <span className="commit-filter-option-meta">selected</span>
          </button>
        ) : null}
        {authorOptions.map((option) => (
          <Fragment key={option.author}><button
            type="button"
            className={`commit-filter-option${option.author === selectedAuthor ? " is-selected" : ""}`}
            data-kind="author"
            aria-pressed={option.author === selectedAuthor}
            onClick={() => onAuthor(option.author)}
          >
            <span className="commit-filter-option-main">{option.author}</span>
            <span className="commit-filter-option-meta">
              {option.count} {pluralize(option.count, "commit")}
            </span>
          </button><RankEntityLabel label={option.author} entities={actorDestinations(railAuthorSource, option.author, actorIndex)}>↗</RankEntityLabel></Fragment>
        ))}
      </div>
    </div>
  );
  const filterSheetBody = () => (
    <div className="commits-filter-sheet-body" data-active-filter={filterSheetTab}>
      <div className="commit-filter-sheet-tabs" role="tablist" aria-label="Commit filters">
        {/* Repo, branch, author — the order the inline toolbar uses, and the
            order the sheet opens in. The digest rail leads with authors
            instead, because it RANKS people rather than offering filters. */}
        <button
          type="button"
          className="commit-filter-sheet-tab"
          role="tab"
          aria-selected={filterSheetTab === "repo"}
          onClick={() => setFilterSheetTab("repo")}
        >
          Repo
        </button>
        <button
          type="button"
          className="commit-filter-sheet-tab"
          role="tab"
          aria-selected={filterSheetTab === "branch"}
          onClick={() => setFilterSheetTab("branch")}
        >
          Branch
        </button>
        <button
          type="button"
          className="commit-filter-sheet-tab"
          role="tab"
          aria-selected={filterSheetTab === "author"}
          onClick={() => setFilterSheetTab("author")}
        >
          Author
        </button>
      </div>
      {sourceChips}
      {selectedAuthor ? <RankEntityLabel label={selectedAuthor} entities={actorDestinations(railAuthorSource, selectedAuthor, actorIndex)}>↗</RankEntityLabel> : null}
      {mergeToggle}
      {pathChip}
      {filterSheetTab === "repo" ? repoFilterSection() : filterSheetTab === "branch" ? branchFilterSection() : authorFilterSection()}
    </div>
  );

  const detailNavigationNode = selectedCommit ? (
    <DetailNav className="commit-detail-nav" label="Browse commits" noun="commit" chronological hideSingle={false}
      position={detailNav.position} total={detailNav.total} canPrevious={detailNav.previous !== null}
      canNext={detailNav.next !== null} onNavigate={navigateDetail} />
  ) : null;

  const supportPanes = (
    <>
        {/* Middle column. Keep the range overview mounted as the persistent
            context for the page; a selected commit is inserted before it so
            the original pane moves down intact. */}
        <div className="commits-context">
          {selectedCommit ? (
            <CommitDetail
              commit={selectedCommit}
              changeRequest={selectedChangeRequest}
              timezone={timezone}
              sourceKind={sourceKind}
              colorOf={colorOf}
              following={detailMode.kind === "following"}
              onFollowLatest={releasePin}
              onClose={closeDetail}
            />
          ) : null}
          <CommitsOverview
            commits={commits}
            activityDaily={activityDaily}
            timezone={timezone}
            range={range}
            actorIndex={actorIndex}
            panes={panes}
            // `commits` is the whole range only while nothing narrows it: no
            // route filter and nothing hidden in Settings.
            comparable={commitScopeIsWhole({
              source: selectedSource,
              repo: selectedRepo,
              branch: selectedBranch,
              author: selectedAuthor,
              hiddenRepos,
              hiddenSources,
              mergesHidden: hideMerges,
              pathFiltered: activePath !== null,
            })}
            fileCoverage={fileCoverage}
            selectedKey={selectedKey}
            // A Largest commits row pins, and never toggles: the row is a way
            // INTO a commit, and the pane it opens sits directly above the list
            // it was clicked in, where a second click closing it would read as
            // the click not having worked.
            onSelectCommit={(commit) => setDetailMode({ kind: "pinned", key: activityKey(commit) })}
            resolveChangeRequest={resolveChangeRequestGroup}
          />
        </div>
        {/* Third column: the ranked facets, always present. Unlike Activity's
            rail this is not gated on a wide breakpoint — the Commits page has
            only ever had one supporting column, so hiding it below the tier
            would take away what the page already showed; the stylesheet stacks
            it under the list instead. */}
        <CommitsRail
          avatarOf={actorAvatars}
          changedFiles={changedFiles}
          showOnlyChangedFiles={mobileDetailOpen || (isCompactSplit && !!selectedCommit)}
          commits={commits}
          repoSource={railRepoSource}
          authorSource={railAuthorSource}
          branchSource={railBranchSource}
          actorIndex={actorIndex}
          selectedRepo={selectedRepo}
          selectedSource={selectedSource}
          selectedAuthor={selectedAuthor}
          selectedBranch={selectedBranch}
          onRepo={onRepo}
          onAuthor={onAuthor}
          onBranch={onBranch}
          panes={panes}
          timezone={timezone}
          range={range}
          fileAggregate={usableAggregate}
          fileRepoKeys={fileRepoKeys}
          selectedPathKey={activePath?.key ?? null}
          onPath={(path) => setPathKey(path?.key ?? null)}
        />
    </>
  );

  return (
    <main className="commits-page">
      <div className="activity-head">
        <h2>Commits</h2>
        <span className="count">{countLabel}</span>
        <span className="muted">
          {windowTotal} window / {totalCommits} total · {range.from} to {range.to}
        </span>
      </div>
      <ControlDisclosure className="commits-filter-disclosure" open={filtersOpen}
        controls={isNarrow ? "mobile-commits-filter-panel" : "inline-commits-filter-panel"}
        label="filters" summary={filtersSummary}
        onClick={() => setFiltersOpen((open) => {
          if (!open) setFilterSheetTab("repo");
          return !open;
        })} />
      <div id="inline-commits-filter-panel" onKeyDown={closeFiltersOnEscape} hidden={isCompactSplit && !filtersOpen}>
        {filterBody()}
      </div>
      {isNarrow && filtersOpen ? (
        <MobileControlSheet id="mobile-commits-filter-panel" titleId="mobile-commits-filter-title"
          panel="commits-filters" title="Filters" closeLabel="Close commit filters" onClose={() => setFiltersOpen(false)}>
          {filterSheetBody()}
        </MobileControlSheet>
      ) : null}
      <div
        className="commits-split"
        ref={splitPaneRef}
        style={paneHeightStyle}
        data-mobile-detail-open={mobileDetailOpen}
        data-mobile-pane={mobilePane}
        onTouchStart={handleDetailTouchStart}
        onTouchEnd={handleDetailTouchEnd}
        onTouchCancel={handleDetailTouchCancel}
        role={mobileDetailOpen ? "dialog" : undefined}
        aria-modal={mobileDetailOpen ? true : undefined}
        aria-label={mobileDetailOpen ? "Commit information and changed files" : undefined}
        onKeyDown={(event) => {
          if (mobileDetailOpen && event.key === "Escape") closeDetail();
        }}
      >
        {mobileDetailOpen ? (
          <nav className="commit-mobile-pane-nav" aria-label="Commit panes">
            <button type="button" className="commit-mobile-back" onClick={closeDetail}>← Commits</button>
            <button type="button" aria-pressed={mobilePane === "info"} onClick={() => setMobilePane("info")}>Info</button>
            <button type="button" aria-pressed={mobilePane === "files"} onClick={() => setMobilePane("files")}>Files</button>
          </nav>
        ) : null}
        <CommitTimeline
          commits={commits}
          sourceKind={sourceKind}
          colorOf={colorOf}
          empty={emptyState}
          timezone={timezone}
          selectedKey={selectedKey}
          resolveChangeRequestLink={resolveChangeRequestLink}
          onSelect={(commit) => {
            const key = activityKey(commit);
            if (isNarrow) {
              if (selectedKey !== key) setDetailMode({ kind: "pinned", key });
              setMobilePane("info");
              onOpenDetailRoute();
              return;
            }
            if (isCompactSplit && detailMode.kind === "following") setDetailMode({ kind: "pinned", key });
            else if (selectedKey === key) closeDetail();
            else setDetailMode({ kind: "pinned", key });
          }}
        />
        {isCompactSplit ? <div className="commits-compact-support">{supportPanes}</div> : supportPanes}
        {mobileDetailOpen ? detailNavigationNode : null}
      </div>
    </main>
  );
}
