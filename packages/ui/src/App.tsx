import { ProviderLinks } from "./components/ExternalLink.tsx";
import { detailRouteController } from "./detail-route.ts";
import { inPageHref } from "./nav.ts";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ContractEnvelope, ActivityDailyDTO, ItemDTO, RangeViewDTO } from "@symphony-board/contract";
import { fetchContractWithMetadata, fetchRangeContractWithMetadata, fetchActivityDaily, fetchGraphNeighborhood, parseContractWithMetadata, majorOf, resolveEndpoint, endpointRequiresServerUrl, SUPPORTED_MAJOR, INIT_LOAD_PATIENT_ATTEMPTS, initLoadRetryDelayMs, contractLoadingViewVisible, classifyContractLoadError, formatContractLoadError, type ContractLoadMetadata } from "./contract.ts";
import { dismissBootSplash, setBootSplashStatus, bootSplashReady, BOOT_SPLASH_MAX_MS } from "./boot-splash.ts";
import { applyWideViewport } from "./runtime.ts";
import { PageDrawn, usePageOpenTimes } from "./page-open-times.ts";
import { useOnlineStatus } from "./online-status.ts";
import { loadCachedContract, saveCachedContract, pickColdStartEnv } from "./contract-cache.ts";
import {
  emptyFilters,
  graphFocusFilters,
  activityRouteMatches,
  activityMatches,
  filterCommits,
  commitIsMerge,
  type CommitChangeRequestLink,
  type ResolvedChangeRequest,
  commitRepoOptions,
  commitBranchOptions,
  preferredDefaultTimeRange,
  staticContractTimeRange,
  timeRangeForPreset,
  TIME_RANGE_PRESETS,
  timeRangeForDays,
  activityDailyExtent,
  activityOccurredExtent,
  boardCommitTotal,
  isBoardEmpty,
  isCommitActivity,
  filterActivitiesByRange,
  filterItemsByRange,
  indexItems,
  itemMatches,
  focusNeighborhoodNodes,
  graphFocusIsTracker,
  graphResponseIsTracker,
  loadGraphFocus,
  graphFocusLens,
  visibleGraphNeighborhood,
  reviewActivityIsUnresolved,
  repoMetricMatches,
  sortRepoMetrics,
  resolveEdges,
  edgeMatches,
  deriveStatuses,
  deriveRepoOptions,
  applyVisibility,
  itemIsPrimaryWindow,
  pinnedTrackerItems,
  buildColorIndex,
  resolveRepoColor,
  parseHashRoute,
  buildHashRoute,
  applyRouteSearch,
  relationCounts,
  GRAPH_FOCUS_DEFAULT_DEPTH,
  GRAPH_PROGRAM_DEPTH,
  graphFocusDepthPreference,
  freshnessLabel,
  routeTimeRange,
  sameTimeRange,
  timeRangeCovers,
  rangeQueryWindow,
  sourceDisplayName,
  configNeedsCredentialSetup,
  itemSortFromRoute,
  reviewSortFromRoute,
  type TimeRangePresetId,
  type TimeRange,
  type Filters,
  type ItemSort,
  type ReviewSort,
  type GraphNeighborhoodResponse,
  type GraphFocusScope,
} from "./model.ts";
import { programRollups } from "./program.ts";
import {
  activityFacets,
  toggleActivityFacet,
  activityFacetFields,
  itemFacets,
  toggleItemFacet,
  itemFacetFields,
  tabHref,
  activityView,
  activityViewTab,
  graphView,
  graphViewTab,
  graphFocusPatch,
  clearFiltersHref,
  startupRouteHash,
  startupRedirectHash,
  resolveDefaultTab,
  liveTabVisible,
  parseDebugTab,
  debugTabField,
  ITEM_REVIEW_VALUES,
  changeRequestDestination,
  workItemDestination,
  type ActivityFacetDim,
  type ActivityView,
  type GraphView,
  type ItemFacetDim,
  type Page,
  type DebugTab,
} from "./nav.ts";
import {
  loadHidden,
  saveHidden,
  loadHiddenSources,
  saveHiddenSources,
  loadCollapsedColumns,
  saveCollapsedColumns,
  loadColorOverrides,
  saveColorOverrides,
  loadDefaultRangePreset,
  saveDefaultRangePreset,
  loadColorMode,
  saveColorMode,
  resolveViewTheme,
  subscribeSystemColorScheme,
  systemPrefersDark,
  THEME_META_COLORS,
  loadLivePreviewLines,
  saveLivePreviewLines,
  loadLiveTabEnabled,
  saveLiveTabEnabled,
  loadCommitsFollowLatest,
  saveCommitsFollowLatest,
  loadCommitFileStats,
  saveCommitFileStats,
  loadCommitsHideMerges,
  saveCommitsHideMerges,
  loadBoardScope,
  saveBoardScope,
  deviceCeilingDays,
  clampRangeToCeiling,
  usesStaticContractFastPath, pageNeedsFullRange, rangeViewFor,
  isStaticDeployment,
  liveControlsDisabled,
  effectiveLiveTabEnabled,
  loadLastContractTimezone,
  saveLastContractTimezone,
  loadWideLayout,
  saveWideLayout,
  currentClientKind,
  isStandaloneClient,
  loadStandaloneSetupRedirectPending,
  saveStandaloneSetupRedirectPending,
  loadHiddenEventTypes,
  saveHiddenEventTypes,
  loadDefaultTab,
  saveDefaultTab,
  loadContentTabOrder,
  saveContentTabOrder,
  normalizeContentTabOrder,
  CONTENT_TAB_OPTIONS,
  loadServerBaseUrl,
  saveServerBaseUrl,
  normalizeServerBaseUrl,
  type BoardScope,
  type ContentTab,
  type ResolvedViewTheme,
  type ViewColorMode,
} from "./viewconfig.ts";
import { useSync } from "./useSync.ts";
import { useLive } from "./useLive.ts";
import { useConfig } from "./useConfig.ts";
import { SourcesEditor } from "./components/SourcesEditor.tsx";
import { SyncControls } from "./components/SyncControls.tsx";
import { isRefreshShortcut, isDebugShortcut } from "./shortcuts.ts";
import { setupAutoHideScrollbars } from "./autoHideScrollbars.ts";
import { BrandHeader, Header } from "./components/Header.tsx";
import { Controls, type ControlGroup } from "./components/Controls.tsx";
import { FullBoard } from "./components/FullBoard.tsx";
import { ItemsPage } from "./components/ItemsPage.tsx";
import { SettingsPage } from "./components/SettingsPage.tsx";
import { ActivityPage } from "./components/ActivityPage.tsx";
import { actorAvatarIndex, actorIndex as buildActorIndex, actorsOf, commitAuthorOptions } from "./rail-stats.ts";
import { CommitsPage } from "./components/CommitsPage.tsx";
import { ReviewsPage } from "./components/ReviewsPage.tsx";
import { RepoAnalyticsPage } from "./components/RepoAnalyticsPage.tsx";
import { DebugPage } from "./components/DebugPage.tsx";
import { LivePage } from "./components/LivePage.tsx";
import { TimeRangeControls } from "./components/TimeRangeControls.tsx";
import { itemKindLabel } from "./components/ItemKindIcon.tsx";
import { EmptyState } from "./components/EmptyState.tsx";
import { ServerConnectionForm } from "./components/ServerConnectionForm.tsx";
import { isValidTimezone } from "./tz.ts";

// The Graph page pulls in React Flow + layout libs — lazy-load it so the board
// page stays light; the chunk only loads when #/graph is opened.
const GraphPage = lazy(() => import("./components/GraphPage.tsx").then((m) => ({ default: m.GraphPage })));

const uniq = (xs: string[]): string[] => [...new Set(xs)].sort();

// Stable singletons for the review-lens chip groups (avoid new Set() per render).
const EMPTY_SET: ReadonlySet<string> = new Set();
const UNRESOLVED_ON: ReadonlySet<string> = new Set(["unresolved"]);
// Chip labels for the review lens: "threads" -> "has threads", "unresolved" as-is.
const reviewFacetLabel = (v: string): string => (v === "threads" ? "has threads" : v);
const kindFacetLabel = (v: string): string => itemKindLabel(v);
type MobileControlPanel = "search" | "filters" | "range" | null;
type EnvAuthority = "server" | "file";
type GraphNeighborhoodStatus = "idle" | "loading" | "ready" | "fallback";

const normalizeContractTimezone = (value: unknown): string | null => (isValidTimezone(value) ? value : null);

function useSystemPrefersDark(enabled: boolean): boolean {
  const [prefersDark, setPrefersDark] = useState(systemPrefersDark);

  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeSystemColorScheme(setPrefersDark);
  }, [enabled]);

  return enabled ? systemPrefersDark() : prefersDark;
}

function applyDocumentTheme(theme: ResolvedViewTheme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme === "paper" ? "light" : "dark";
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute("content", THEME_META_COLORS[theme]);
}

// Pages via a zero-dep hash route: "" (first open) defaults to Activity,
// "activity" (#/activity) is the event feed, "items" (#/items) the cross-repo
// work-item log, "commits" (#/commits) the cross-repo commit log, "reviews"
// (#/reviews) the current provider review-thread inbox, "board" (#/board) the
// full-width board, "graph" (#/graph) the relationship graph, "repo-analytics"
// (#/repo-analytics) the per-repo metrics view, and "settings" (#/settings) the
// persistent repo display filter. "debug" (#/debug) is the hidden Diagnostics
// page — not in the nav, toggled with Cmd+/ (Ctrl+/) or by typing the hash.
// The route may carry "?q=<search>" so the
// visible search box is URL-backed; graph routes may also carry "?focus=<ref>",
// written by a board-card deep-link AND by every in-graph focus change
// (setRouteFocus), and commits routes carry "?repo=<project_path>" and
// "?branch=<branch>" for the page-local SCM filters.
const readHash = (): string => (typeof location !== "undefined" ? location.hash : "");
const readStartupHash = (): string =>
  // A static, server-less deployment (the Pages demo) has no live receiver, so a
  // stored Live opt-in must NOT seed a Live landing here — the tab can never show
  // and the route would just bounce. Resolve the startup tab with Live forced off
  // there (matches App's liveTabEffectivelyEnabled); the stored preference is left
  // untouched and re-applies on a real, server-backed deployment.
  startupRouteHash(readHash(), resolveDefaultTab(loadDefaultTab(), effectiveLiveTabEnabled(loadLiveTabEnabled(), isStaticDeployment(), currentClientKind())));


export function App() {
  // Compute the cold-start hash once and seed every startup consumer from it.
  // Otherwise the normalized page route and URL-backed search could disagree for
  // one render when startupRouteHash intentionally drops transient query params.
  const startupHashRef = useRef<string | null>(null);
  if (startupHashRef.current === null) startupHashRef.current = readStartupHash();
  const initialStartupHash = startupHashRef.current;
  // The raw hash as the host restored it, captured before any navigation can
  // interleave. The mount normalization below only writes while the URL still
  // shows this hash, so a destination set after mount is never clobbered.
  const mountHashRef = useRef<string | null>(null);
  if (mountHashRef.current === null) mountHashRef.current = readHash();
  const [env, setEnv] = useState<ContractEnvelope | null>(null);
  const withProviderLinks = (children: ReactNode) => <ProviderLinks env={env}>{children}</ProviderLinks>;
  const [envAuthority, setEnvAuthority] = useState<EnvAuthority | null>(null);
  const [contractMeta, setContractMeta] = useState<ContractLoadMetadata | null>(null);
  const fileEnvAuthoritativeRef = useRef(false);
  // Full-history activity_daily for the Activity Overview, fetched independently of
  // the board window. Only populated when the primary env is itself windowed (a
  // bounded Board data scope loads a /api/range projection whose activity_daily
  // covers only the window); null otherwise, so the overview reads env.activity_daily
  // directly. See the fetch effect below and ./contract.ts fetchActivityDaily.
  const [fullActivityDaily, setFullActivityDaily] = useState<ActivityDailyDTO | null>(null);
  const [graphNeighborhood, setGraphNeighborhood] = useState<GraphNeighborhoodResponse | null>(null);
  // Which scope the held response was loaded for (it does not say so itself).
  const [graphNeighborhoodScope, setGraphNeighborhoodScope] = useState<GraphFocusScope>("neighborhood");
  const [graphNeighborhoodStatus, setGraphNeighborhoodStatus] = useState<GraphNeighborhoodStatus>("idle");
  const [graphNeighborhoodMessage, setGraphNeighborhoodMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The range whose load failed last. `error` stays set while a later range loads.
  const [failedRange, setFailedRange] = useState<TimeRange | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingData, setRefreshingData] = useState(false);
  // Cold-start init retry: a contract that is briefly unreachable at launch must
  // self-heal into a working board WITHOUT an app restart. `reloadKey` bumps to
  // re-run the init fetch; `initAttemptRef` counts consecutive failures (drives
  // the patient-window splash vs. the actionable error UI); `retrying` flags that
  // a background retry is pending; `bootDismissed` tracks whether the cold-start
  // splash has been removed yet.
  const [reloadKey, setReloadKey] = useState(0);
  // Bumps after every in-place data reload (reloadData: manual refresh / post-sync /
  // daemon fresh-data). Unlike reloadKey it does NOT re-run the init fetch — it only
  // re-triggers the side aggregates a reload must refresh but that key off neither env
  // nor reloadKey, namely the full-history Activity overlay (#409). Kept separate so a
  // reload does not pay for a full cold-start init round.
  const [dataReloadEpoch, setDataReloadEpoch] = useState(0);
  const [retrying, setRetrying] = useState(false);
  // Device connectivity (best-effort) — refines the degraded-data banner copy
  // (offline vs server-unreachable) and triggers an immediate retry on reconnect.
  const online = useOnlineStatus();
  const [bootDismissed, setBootDismissed] = useState(false);
  const initAttemptRef = useRef(0);
  const initRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Seed the search from the hash's "?q=" token if present; the URL is the source
  // of truth, so reloading/share links and Board ↔ Graph tab hops agree.
  const [filters, setFilters] = useState<Filters>(() => applyRouteSearch(emptyFilters(), parseHashRoute(initialStartupHash)));
  const [mobileControlPanel, setMobileControlPanel] = useState<MobileControlPanel>(null);
  // Graph depth / layout fold into the narrow filters sheet: the sheet's slot
  // element and the summary the collapsed disclosure appends.
  const [graphControlsSlot, setGraphControlsSlot] = useState<HTMLElement | null>(null);
  const [graphControlsSummary, setGraphControlsSummary] = useState("");
  const [hash, setHash] = useState<string>(initialStartupHash);
  // Persistent display preferences (the Settings page), loaded once from
  // localStorage and saved back on every change:
  //   • hidden        — HIDDEN repoKeys
  //   • hiddenSources — HIDDEN source_ids (an independent layer; see applyVisibility)
  //   • colorOverrides — repoKey -> hex, this viewer's per-repo highlight override
  //   • defaultRangePreset — which quick preset is used when the route has no from/to
  //   • colorMode — DEVICE-LOCAL display preference (per browser / Android WebView)
  const [hidden, setHidden] = useState<Set<string>>(loadHidden);
  const [hiddenSources, setHiddenSources] = useState<Set<string>>(loadHiddenSources);
  const [colorOverrides, setColorOverrides] = useState<Map<string, string>>(loadColorOverrides);
  const [defaultRangePreset, setDefaultRangePreset] = useState<TimeRangePresetId>(loadDefaultRangePreset);
  const [colorMode, setColorMode] = useState<ViewColorMode>(loadColorMode);
  const systemDark = useSystemPrefersDark(colorMode === "system");
  const resolvedTheme = resolveViewTheme(colorMode, systemDark);
  const [livePreviewLines, setLivePreviewLines] = useState<number>(loadLivePreviewLines);
  // Live tab is opt-in (off by default): gates the tab, the SSE/poll stream, AND
  // the snapshot probe. `hiddenEventTypes` is the persistent per-category Live
  // filter (an independent layer, like hidden sources).
  const [liveTabEnabled, setLiveTabEnabled] = useState<boolean>(loadLiveTabEnabled);
  const [commitsFollowLatest, setCommitsFollowLatest] = useState<boolean>(loadCommitsFollowLatest);
  const [commitFileStats, setCommitFileStats] = useState<boolean>(loadCommitFileStats);
  const [commitsHideMerges, setCommitsHideMerges] = useState<boolean>(loadCommitsHideMerges);
  // Whether THIS device loads contract-backed board data at all. Date range owns
  // download size; this setting only gates "full/on" vs "off/Live-only".
  const [boardScope, setBoardScope] = useState<BoardScope>(loadBoardScope);
  // Force the wide (desktop) layout on this device (Android WebView only). Persisted
  // device-local; main.tsx applies it before mount, and the effect below re-applies
  // it when toggled at runtime so the layout flips without an app restart.
  const [wideLayout, setWideLayout] = useState<boolean>(loadWideLayout);
  const [hiddenEventTypes, setHiddenEventTypes] = useState<Set<string>>(loadHiddenEventTypes);
  const [defaultTab, setDefaultTab] = useState<Page>(loadDefaultTab);
  const [contentTabOrder, setContentTabOrder] = useState<ContentTab[]>(loadContentTabOrder);
  const [serverBaseUrl, setServerBaseUrl] = useState<string | null>(loadServerBaseUrl);
  const [lastContractTimezone, setLastContractTimezone] = useState<string | null>(() => loadLastContractTimezone(loadServerBaseUrl()));
  // Board columns the viewer manually collapsed to a rail (persisted). Empty
  // columns auto-collapse without being stored here; `peekedColumns` is the
  // transient opposite — empty columns the viewer clicked open to peek inside,
  // deliberately NOT persisted so a peek reverts on reload. See
  // model.columnCollapsed for how the two combine.
  const [collapsedColumns, setCollapsedColumns] = useState<Set<string>>(loadCollapsedColumns);
  const [peekedColumns, setPeekedColumns] = useState<Set<string>>(() => new Set());

  // Scrollbars hide at rest and reveal on scroll (see autoHideScrollbars.ts and the
  // data-scrolling rules in styles.css).
  useEffect(() => setupAutoHideScrollbars(), []);

  useEffect(() => {
    const onHash = () => {
      const h = readHash();
      setHash(h);
      // A route carrying "?q=" applies its search token in the SAME update as the
      // route change (batched); absent q clears search, matching the URL.
      setFilters((prev) => applyRouteSearch(prev, parseHashRoute(h)));
    };
    window.addEventListener("hashchange", onHash);
    // A navigation during startup can dispatch hashchange before this effect.
    // Reconcile after subscribing so the tab and search match the preserved URL.
    if (readHash() !== initialStartupHash) onHash();
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const route = useMemo(() => parseHashRoute(hash), [hash]);
  const [rememberedGraphFocusDepth, setRememberedGraphFocusDepth] = useState(() =>
    graphFocusDepthPreference(parseHashRoute(initialStartupHash), GRAPH_FOCUS_DEFAULT_DEPTH),
  );
  const graphFocusDepthValue = graphFocusDepthPreference(route, rememberedGraphFocusDepth);
  // A focused program tracker opens on its program; `scope=neighborhood` is the
  // explicit way out. For any other item the scope changes nothing.
  const graphFocusScope: GraphFocusScope = route.scope === "neighborhood" ? "neighborhood" : "program";
  useEffect(() => {
    if (!route.focus) return;
    setRememberedGraphFocusDepth((previous) => graphFocusDepthPreference(route, previous));
  }, [route.focus, route.depth]);
  const page =
    route.page === "live"
      ? "live"
      : route.page === "items"
        ? "items"
      : route.page === "board"
        ? "board"
        : route.page === "graph"
          ? "graph"
          : route.page === "commits"
            ? "commits"
            : route.page === "reviews"
              ? "reviews"
              : route.page === "repo-analytics" || route.page === "repos"
                ? "repo-analytics"
                : route.page === "settings"
                  ? "settings"
                  : "activity";
  useEffect(() => {
    setMobileControlPanel(null);
  }, [page]);
  const { times: pageOpenTimes, onPageDrawn } = usePageOpenTimes(route.page === "debug" ? "debug" : page, env, contractMeta);
  // The shared item-facet lens (source/state/kind) for items / board / graph /
  // repo-analytics, read STRICTLY from the URL route (isource/istate/ikind) — the
  // single source of truth shared by the content filters AND the chips. One set
  // is shared by these work-item pages and carried across tab hops (see nav.tabHref),
  // kept distinct from the Activity feed's own source/repo/kind/action facets.
  const itemFacetState = useMemo(
    () => itemFacets(route),
    [route.isource, route.istate, route.ikind, route.ireview, route.irepo],
  );
  // A Filters view the item matchers (itemMatches / edgeMatches /
  // repoMetricMatches) consume: the route-backed item facets plus the URL-backed
  // search term. The React `filters` state now only carries `search`.
  const itemFilters = useMemo<Filters>(
    () => ({ search: filters.search, sources: itemFacetState.sources, states: itemFacetState.states, kinds: itemFacetState.kinds, reviews: itemFacetState.reviews, repos: itemFacetState.repos }),
    [filters.search, itemFacetState],
  );
  // Focus keeps the route-backed facets but suspends search. Build this from
  // itemFacetState directly so typing in the global search does not invalidate
  // the searchless edge projection on every keystroke.
  const focusedItemFilters = useMemo(
    () => graphFocusFilters({
      search: "",
      sources: itemFacetState.sources,
      states: itemFacetState.states,
      kinds: itemFacetState.kinds,
      reviews: itemFacetState.reviews,
      repos: itemFacetState.repos,
    }),
    [itemFacetState],
  );
  // The zone the contract buckets calendar days in (default UTC). Threaded into
  // every preset / range-filter / day-bucketing call so the UI's calendar days
  // match the configured timezone.
  const tz = normalizeContractTimezone(env?.timezone) ?? lastContractTimezone ?? "UTC";
  // board-scope derived flags. "off" loads no contract (Live-only); otherwise the
  // SELECTED range is the primary download (#488): the static ./contract.json
  // fast-path for the default 90-day window / static deploy, else a dynamic
  // /api/range projection.
  const contractDisabled = boardScope === "off";
  const contractEnabled = !contractDisabled;
  // #488: whether the LOADED env is a range projection — i.e. it carries
  // `range_query` (only buildRangeContract / the /api/range surface emits it).
  // Under range-as-download this is true for the common case (the primary env IS
  // the selected range) and false only for the static contract.json fast-path and
  // uploaded file envs, which keep their true item_window extent. The Activity
  // Overview keys off it to pull the full 12-month /api/activity-daily overlay,
  // since a range projection's own activity_daily covers only the window.
  const windowedEnv = !!env?.range_query;
  const shouldFetchFullActivityDaily = windowedEnv && envAuthority !== "file";
  // The instant calendar quick presets resolve against — the contract's generated-at
  // (stable per load), falling back to "now" only before the first contract arrives.
  const generatedNowMs = env ? (Number.isFinite(Date.parse(env.generated_at)) ? Date.parse(env.generated_at) : Date.now()) : Date.now();
  // #488: the loaded env's display window. For a range projection it is exactly
  // the fetched window (read back from range_query), so the landing range equals
  // staticRange and customRange stays false — no overlay, no refetch loop. For the
  // static contract.json fast-path / an uploaded file env (no range_query) it is
  // the true item_window extent.
  const staticRange = useMemo(
    () => (env ? (rangeQueryWindow(env) ?? staticContractTimeRange(env)) : null),
    [env],
  );
  // True data extents for the UNWINDOWED Activity / Commits feeds. staticRange is
  // a bounded window — the generated_at rolling window for a windowed scope, or the
  // item_window extent (≤ ~90 days) for full/off — so it would understate older
  // history and make "Show all" / the extent copy overpromise. Board / Graph / Repo
  // stay on staticRange since their data is window-bounded. Fall back to staticRange
  // when there are no activities to measure.
  // Measure the true activity span from activity_daily (full history) rather than
  // the raw activities[] feed, which 4.0.0 windows to 30 days — otherwise
  // "Show all" / the extent copy would understate older history. Fall back to the
  // raw feed for a pre-4.0.0 contract that carries no activity_daily.
  // Prefer the full-history overlay (when a windowed Board data scope made
  // env.activity_daily cover only the window) so the extent copy reaches the true
  // span, matching the Activity Overview.
  const activityDataExtent = useMemo(
    () => {
      const daily = fullActivityDaily ?? env?.activity_daily;
      return env
        ? (daily ? activityDailyExtent(daily) : activityOccurredExtent(env.activities ?? [], tz)) ?? staticRange
        : null;
    },
    [env, fullActivityDaily, tz, staticRange],
  );
  const commitDataExtent = useMemo(
    () => {
      const daily = fullActivityDaily ?? env?.activity_daily;
      return env
        ? (daily
            ? activityDailyExtent(daily, "commit")
            : activityOccurredExtent(env.activities ?? [], tz, isCommitActivity)) ?? staticRange
        : null;
    },
    [env, fullActivityDaily, tz, staticRange],
  );
  // Static/demo deployments have no /api/range server. They land on the bundled
  // contract extent and suspend the range controls so narrowing is visibly
  // unavailable instead of silently failing.
  // A static, server-less deployment (the Pages demo, VITE_SYMPHONY_BOARD_STATIC)
  // can fetch ./contract.json but 404s ./api/range. Treat it like a file env
  // (#424): never project a sub-range over the network, and land on the full
  // loaded extent so a fresh visitor sees the whole contract, not an out-of-window
  // empty range. A build-time constant; unset everywhere else, so false.
  const clientKind = currentClientKind();
  const standaloneClient = isStandaloneClient(clientKind);
  const staticDeployment = isStaticDeployment();
  const defaultRange = useMemo(() => {
    if (!env) return null;
    // Static demo: land on the full loaded extent (staticRange) so all data shows
    // and customRange stays false — there is no server to project a sub-range (#432).
    if (staticDeployment && staticRange) return staticRange;
    // #488: the landing range is the viewer's preset resolved against the contract's
    // generated_at — env-value-stable per local day, so the load effect (keyed on the
    // range's day STRINGS) does not re-fire when setEnv merely recomputes the same day.
    // The selected/displayed range is clamped below; the picker disables
    // beyond-ceiling presets, so the stored preset is normally already within it.
    return preferredDefaultTimeRange(env, defaultRangePreset);
  }, [env, staticDeployment, staticRange, defaultRangePreset]);
  // Default range options the Settings control disables.
  // #488: the picker is capped by the device CEILING (1y desktop / 30d Android),
  // not a board-data window. `ceilingFrom` is the earliest day the device may
  // request; presets reaching before it are disabled / hidden.
  const deviceCeiling = deviceCeilingDays();
  const ceilingFrom = useMemo(() => timeRangeForDays(deviceCeiling, generatedNowMs, tz).from, [deviceCeiling, generatedNowMs, tz]);
  const disabledRangePresets = useMemo(
    () => new Set(TIME_RANGE_PRESETS.filter((p) => timeRangeForPreset(p.id, generatedNowMs, tz).from < ceilingFrom).map((p) => p.id)),
    [ceilingFrom, generatedNowMs, tz],
  );
  // #432: a static deployment cannot project a sub-range (./api/range 404s) and
  // its pre-aggregated repo_metrics cannot be re-windowed client-side, so a picked
  // sub-range would silently leave the views on the full bundled contract. Ignore
  // any route range there and pin the active range to the full loaded extent; the
  // range control is suspended (below) so the lock is visible, not silent.
  const explicitRange = useMemo(() => (staticDeployment ? null : routeTimeRange(route)), [route, staticDeployment]);
  const selectedRange = explicitRange ?? defaultRange;
  // #488: the selected range IS the primary download. `primaryRange` is the range
  // the client actually fetches: the active range clamped to the device ceiling
  // (the Android weak-hardware guard — 30d there, 1y elsewhere). On cold start
  // (no env yet) it seeds from the stored landing preset against the live clock so
  // the first fetch has a range before any contract exists. It resolves to
  // calendar-day strings, so the load effects below key on `primaryRange.from` /
  // `.to` (NOT the object): a later setEnv that recomputes the SAME day strings
  // leaves those deps unchanged and does not re-fire the fetch — convergence by
  // construction, no refetch loop.
  const primaryRange = useMemo(() => {
    if (contractDisabled) return null;
    const clock = env ? generatedNowMs : Date.now();
    const base = selectedRange ?? timeRangeForPreset(defaultRangePreset, clock, tz);
    return clampRangeToCeiling(base, deviceCeiling, clock, tz);
  }, [contractDisabled, selectedRange, defaultRangePreset, env, generatedNowMs, tz, deviceCeiling]);
  const activeRange = useMemo(() => {
    if (!selectedRange) return null;
    const clock = env ? generatedNowMs : Date.now();
    return clampRangeToCeiling(selectedRange, deviceCeiling, clock, tz);
  }, [selectedRange, env, generatedNowMs, tz, deviceCeiling]);
  const customRange = !!activeRange && !!staticRange && !sameTimeRange(activeRange, staticRange);
  // #870: pages that do not need the complete envelope load the slim `commits` range
  // view. Once any page that needs it has been opened the latch stays set, so leaving
  // Commits costs one reload and returning does not downgrade. The static
  // contract.json fast-path has no views, so it never asks for one.
  const fullRangeLatchRef = useRef(false);
  if (pageNeedsFullRange(page)) fullRangeLatchRef.current = true;
  const rangeView: RangeViewDTO | undefined = rangeViewFor(
    page,
    fullRangeLatchRef.current,
    !!primaryRange && !usesStaticContractFastPath(primaryRange, staticDeployment, env ? generatedNowMs : Date.now(), tz),
    env ? (env.range_query?.view ?? "full") : null,
  );
  // A slim env must never be rendered by a page that needs the complete one. It
  // stays loaded (so the range it anchors does not reseed) but shows the loading
  // view until the refetch the load effect issues for the changed `rangeView`
  // lands; a failed refetch shows the error and Retry there instead. Going
  // back to Commits meanwhile shows its slim rows again: that page needs no more.
  const slimEnvStale = !!env?.range_query?.view && pageNeedsFullRange(page) && envAuthority !== "file";
  // #488: the primary env follows the selected range directly. File /
  // static-deploy envs keep their loaded payload and the views filter them to
  // activeRange client-side.

  const rememberContractTimezone = useCallback((loadedEnv: ContractEnvelope) => {
    const nextTimezone = normalizeContractTimezone(loadedEnv.timezone) ?? "UTC";
    saveLastContractTimezone(serverBaseUrl, nextTimezone);
    setLastContractTimezone(nextTimezone);
  }, [serverBaseUrl]);

  useEffect(() => {
    setLastContractTimezone(loadLastContractTimezone(serverBaseUrl));
  }, [serverBaseUrl]);

  // Reload the active data in place after a successful manual sync. It only
  // re-fetches the primary contract payload (static or selected-range); the
  // route, search, filters, time range, and display preferences are URL/state
  // backed and untouched, so they survive the reload.
  const reloadData = useCallback(async (): Promise<boolean> => {
    // Manual refresh / post-sync reload is the explicit escape hatch that lets a
    // network load replace an uploaded file contract.
    fileEnvAuthoritativeRef.current = false;
    // board-scope OFF: no contract to reload (Live-only) — a manual refresh /
    // post-sync reload is a no-op for the (absent) board, never an error.
    if (contractDisabled) {
      setEnv(null);
      setEnvAuthority(null);
      setContractMeta(null);
      setFullActivityDaily(null);
      setError(null);
      return false;
    }
    const pending: Promise<void>[] = [];
    let loadedContract = false;
    // #488: reload the SELECTED range as the primary env — the static contract.json
    // fast-path for the default 90-day window (and the static/demo deploy), else a
    // dynamic /api/range projection. No separate overlay: the primary IS the range.
    const range = primaryRange!;
    const primaryLoad = usesStaticContractFastPath(range, staticDeployment, env ? generatedNowMs : Date.now(), tz)
      ? fetchContractWithMetadata(undefined, serverBaseUrl)
      : fetchRangeContractWithMetadata(range, serverBaseUrl, undefined, rangeView);
    pending.push(primaryLoad
      .then((loaded) => {
        if (fileEnvAuthoritativeRef.current) return;
        loadedContract = true;
        // A page that needs the complete range was opened after this request started.
        // Its own request is newer, and a slim answer must not replace that range.
        if (loaded.env.range_query?.view && fullRangeLatchRef.current) return;
        setEnv(loaded.env);
        setEnvAuthority("server");
        setContractMeta(loaded.meta);
        rememberContractTimezone(loaded.env);
        // Refresh the cold-start cache keyed by the loaded range (#488).
        void saveCachedContract(serverBaseUrl, loaded.env, { range, bytes: loaded.meta.bytes });
        setError(null);
      })
      .catch((err: unknown) => {
        setError((err as Error).message);
        setFailedRange(range);
      }));
    await Promise.all(pending);
    // The primary env is refreshed above, but the
    // full-history Activity overlay (fullActivityDaily) is fetched by a separate effect
    // that keys off windowedEnv — which is unchanged across a reload (same scope, the
    // new /api/range env still carries range_query). Bump the reload epoch so that
    // effect re-runs and the Activity Overview reflects the freshly emitted contract
    // instead of staying pinned to the pre-reload aggregate (#409).
    //
    // Gate the bump on a successful primary load: on failure the catch only sets
    // `error` and leaves env on the PRE-reload contract, so refetching the overlay
    // would paint a fresher /api/activity-daily aggregate against the unchanged env.
    // The overlay is derived only from env, so the primary load is the complete
    // coverage check. Skip the bump on failure so the overlay stays consistent
    // with the unchanged env.
    if (loadedContract) {
      setDataReloadEpoch((e) => e + 1);
    }
    return loadedContract;
  }, [contractDisabled, staticDeployment, tz, primaryRange, serverBaseUrl, env, generatedNowMs, rememberContractTimezone, rangeView]);
  const reloadDataAfterSync = useCallback(async () => {
    await reloadData();
  }, [reloadData]);
  const refreshData = useCallback(() => {
    setRefreshingData(true);
    void reloadData().finally(() => setRefreshingData(false));
  }, [reloadData]);
  // Manual "Retry now" from the load-error screen: cancel any pending backoff and
  // fire an immediate init round (the init effect re-runs on the reloadKey bump).
  const retryContractLoad = useCallback(() => {
    if (initRetryTimerRef.current) {
      clearTimeout(initRetryTimerRef.current);
      initRetryTimerRef.current = null;
    }
    setRetrying(true);
    setReloadKey((k) => k + 1);
  }, []);
  // On the offline->online edge, retry immediately instead of waiting out the
  // backoff — but only when a load error is actually showing, and exactly once per
  // transition (tracked via a prevOnline ref). retryContractLoad cancels the
  // pending backoff timer, so this accelerates recovery without racing a second
  // timer; the auto-backoff loop stays the floor when navigator.onLine never fires.
  const prevOnlineRef = useRef(online);
  useEffect(() => {
    const cameOnline = prevOnlineRef.current === false && online;
    prevOnlineRef.current = online;
    if (cameOnline && error) retryContractLoad();
  }, [online, error, retryContractLoad]);
  const sync = useSync(reloadDataAfterSync, serverBaseUrl);
  // Live can't run on a static, server-less deployment (the Pages demo): it has no
  // SSE/snapshot receiver, so the Settings Live controls render disabled there
  // (liveControlsDisabled). A stale `live-tab-enabled=true` in localStorage must
  // not leak past that disabled UI — otherwise the static build would still probe
  // ./api/live-snapshot (404), show the Live tab, and bounce off a dead #/live. So
  // derive an EFFECTIVE opt-in that is forced off on a static deployment and feed
  // it to the hook + tab visibility below. The raw `liveTabEnabled` stays the
  // persisted preference (Settings shows it, unchanged), so it re-applies on a
  // real server-backed deployment.
  const livePreferencesDisabled = liveControlsDisabled(staticDeployment, clientKind);
  const liveTabEffectivelyEnabled = effectiveLiveTabEnabled(liveTabEnabled, staticDeployment, clientKind);
  // The live stream lives HERE, at the always-mounted shell — not inside LivePage
  // — so the event buffer survives tab switches: switching to Live is instant and
  // current instead of re-seeding from /api/live-snapshot (a >1s empty flash) on
  // every visit. The hook owns the WHOLE Live lifecycle off two gates: the Settings
  // opt-in (`liveTabEffectivelyEnabled` — off costs zero requests and never
  // connects) and whether the Live tab is currently shown (the third arg opens the
  // SSE/poll stream only while active; enabled-but-inactive does one cold-start prewarm).
  const live = useLive(serverBaseUrl, liveTabEffectivelyEnabled, route.page === "live");
  // Receiver availability is the SAME signal as the stream's connect tri-state:
  // the single snapshot the hook probes doubles as the reachability check, so
  // there is no separate probe. null = still probing, false = unavailable
  // (disabled / no receiver / server-less), true = reachable. It gates the Live
  // tab (pageTabs) and the stale-#/live redirect below — so `useLive`'s `connected`
  // semantics carry navigation blast radius: a cold-start TRANSIENT probe failure
  // is deliberately kept at null (not false) so it never hides the tab or bounces
  // a Live deploy (see resolveProbeFailure); only a definitive failure resolves
  // false. Weigh that when changing how the hook resolves `connected`.
  const liveAvailable = live.connected;
  // Whether the Live tab is shown. Visible while connecting too (see liveTabVisible)
  // so a slow seed never hides the tab and strands the user with no way into Live;
  // only a definitive "unavailable" (connected === false) hides it. The bounce below
  // still keys off liveAvailable === false (definitive), so connecting never bounces.
  const liveTabShown = liveTabVisible(liveTabEffectivelyEnabled, liveAvailable);
  // A host WITHOUT the live receiver (the standalone app, or any deploy missing
  // it) must never strand the user on a dead Live page — which can happen now
  // that the default tab can be Live and the cold-start redirect honors it. When
  // availability resolves false while we're on Live, fall back to Activity (the
  // old desktop default). Only fires on a confirmed-false probe, so a host that
  // DOES have Live (liveAvailable null -> true) is never bounced.
  useEffect(() => {
    // Re-read the hash instead of trusting route.page: this closure can flush
    // after a navigation has already moved the URL off Live, and writing
    // #/activity then would clobber the newer destination.
    if (liveAvailable === false && parseHashRoute(readHash()).page === "live") window.location.hash = "#/activity";
  }, [liveAvailable, route.page]);
  const configState = useConfig(serverBaseUrl);
  const standaloneNeedsCredentialSetup =
    standaloneClient &&
    configState.available &&
    configState.secretsLoaded &&
    configNeedsCredentialSetup(configState.config, configState.secrets);
  const standaloneSetupComplete =
    standaloneClient &&
    configState.available &&
    configState.secretsLoaded &&
    !configNeedsCredentialSetup(configState.config, configState.secrets);
  const standaloneSetupLocked =
    standaloneClient &&
    configState.available &&
    configState.secretsLoaded &&
    standaloneNeedsCredentialSetup;
  useEffect(() => {
    if (!standaloneSetupLocked) return;
    saveStandaloneSetupRedirectPending(true);
    const target = buildHashRoute({ page: "settings", tab: "sources" });
    if (readHash() !== target) window.location.hash = target;
  }, [standaloneSetupLocked]);
  useEffect(() => {
    if (!standaloneSetupComplete) return;
    if (route.page !== "settings" || route.tab !== "sources") {
      saveStandaloneSetupRedirectPending(false);
      return;
    }
    if (!loadStandaloneSetupRedirectPending()) return;
    saveStandaloneSetupRedirectPending(false);
    const target = buildHashRoute({ page: resolveDefaultTab(defaultTab, liveTabEffectivelyEnabled) });
    if (readHash() !== target) window.location.hash = target;
  }, [defaultTab, liveTabEffectivelyEnabled, route.page, route.tab, standaloneSetupComplete]);
  // Settings sub-tab, URL-backed so refresh and deep links keep it. Only the
  // "sources" value is meaningful; anything else renders the Display tab.
  const settingsTab = route.tab === "sources" ? ("sources" as const) : ("display" as const);
  const setSettingsTab = useCallback((tab: "display" | "sources") => {
    const current = parseHashRoute(readHash());
    const next = buildHashRoute({ ...current, page: "settings", tab: tab === "sources" ? "sources" : null });
    if (readHash() !== next) window.location.hash = next;
  }, []);
  // Diagnostics sub-tab, URL-backed through the same `tab` field so a refresh —
  // common on an operator console — keeps you on the surface you were reading.
  // The default tab maps to no `tab` param so #/debug stays clean.
  const debugTab = parseDebugTab(route.tab);
  const setDebugTab = useCallback((tab: DebugTab) => {
    const current = parseHashRoute(readHash());
    const next = buildHashRoute({ ...current, page: "debug", tab: debugTabField(tab) });
    if (readHash() !== next) window.location.hash = next;
  }, []);
  // Activity mobile sub-view (Feed default / Overview), URL-backed through the
  // same `tab` field so reload and share links agree; a top-nav hop drops `tab`
  // and lands back on the feed.
  const activityViewValue = activityView(route);
  const setActivityView = useCallback((next: ActivityView) => {
    const current = parseHashRoute(readHash());
    const nextHash = buildHashRoute({ ...current, page: "activity", tab: activityViewTab(next) });
    if (readHash() !== nextHash) window.location.hash = nextHash;
  }, []);
  // Graph mobile sub-view (List default / Graph canvas), URL-backed through the
  // same `tab` field; a top-nav hop drops `tab` and lands back on the list. The
  // focused item stays in its own `focus` route field, so the toggle and the
  // selection are independent — selecting never forces the canvas.
  const graphViewValue = graphView(route);
  const setGraphView = useCallback((next: GraphView) => {
    const current = parseHashRoute(readHash());
    const nextHash = buildHashRoute({ ...current, page: "graph", tab: graphViewTab(next) });
    if (readHash() !== nextHash) window.location.hash = nextHash;
  }, []);

  // Where Cmd+/ returns to when leaving the Diagnostics page: the last
  // non-debug hash seen (covers entering #/debug by URL too; "#/" otherwise).
  const lastNonDebugHash = useRef<string>("#/");
  useEffect(() => {
    if (route.page !== "debug") lastNonDebugHash.current = hash || "#/";
  }, [route.page, hash]);

  const toggleDebug = useCallback(() => {
    if (typeof window === "undefined") return;
    window.location.hash = parseHashRoute(readHash()).page === "debug" ? lastNonDebugHash.current : "#/debug";
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isDebugShortcut(event)) {
        event.preventDefault();
        toggleDebug();
        return;
      }
      if (!isRefreshShortcut(event)) return;
      event.preventDefault();
      refreshData();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [refreshData, toggleDebug]);

  useEffect(() => {
    saveHidden(hidden);
  }, [hidden]);
  useEffect(() => {
    saveHiddenSources(hiddenSources);
  }, [hiddenSources]);
  useEffect(() => {
    saveColorOverrides(colorOverrides);
  }, [colorOverrides]);
  useEffect(() => {
    saveDefaultRangePreset(defaultRangePreset);
  }, [defaultRangePreset]);
  useEffect(() => {
    saveColorMode(colorMode);
  }, [colorMode]);
  useEffect(() => {
    saveLivePreviewLines(livePreviewLines);
  }, [livePreviewLines]);
  useEffect(() => {
    saveLiveTabEnabled(liveTabEnabled);
  }, [liveTabEnabled]);
  useEffect(() => {
    saveCommitsFollowLatest(commitsFollowLatest);
  }, [commitsFollowLatest]);
  useEffect(() => {
    saveCommitFileStats(commitFileStats);
  }, [commitFileStats]);
  useEffect(() => {
    saveCommitsHideMerges(commitsHideMerges);
  }, [commitsHideMerges]);
  useEffect(() => {
    saveBoardScope(boardScope);
  }, [boardScope]);
  // Persist + re-apply the wide-layout preference. useLayoutEffect so the viewport
  // change lands before the browser paints the toggled layout. A no-op off Android.
  useLayoutEffect(() => {
    saveWideLayout(wideLayout);
    applyWideViewport(wideLayout, currentClientKind());
  }, [wideLayout]);
  useEffect(() => {
    saveHiddenEventTypes(hiddenEventTypes);
  }, [hiddenEventTypes]);
  // A "live" default with the Live tab off is resolved AT READ TIME — the landing
  // hash (here + main.tsx) and the Settings picker's value all run through
  // resolveDefaultTab — so the stored preference is left untouched and re-applies
  // the moment Live is turned back on (the opt-out is reversible, not destructive).
  useEffect(() => {
    saveDefaultTab(defaultTab);
  }, [defaultTab]);
  useEffect(() => {
    saveContentTabOrder(contentTabOrder);
  }, [contentTabOrder]);
  // Cold start: reflect the resolved landing route into the URL so it matches the
  // rendered page (the hash state already seeded it above). startupRouteHash
  // honors the configured default tab over a restored hash — the web counterpart
  // of the desktop launcher in main.tsx — while preserving debug / graph focus.
  // A layout effect, not a passive one: a deferred passive flush on a slow
  // first load could run after the destination had already been set again,
  // clobbering it back to the default tab. startupRedirectHash additionally
  // only writes while the URL still shows the hash captured at mount.
  useLayoutEffect(() => {
    const target = startupHashRef.current ?? readStartupHash();
    const next = startupRedirectHash(mountHashRef.current ?? readHash(), readHash(), target);
    if (next !== null) window.location.hash = next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    saveCollapsedColumns(collapsedColumns);
  }, [collapsedColumns]);
  useLayoutEffect(() => {
    applyDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  const applyServerBaseUrl = useCallback((nextRaw: string | null) => {
    const next = normalizeServerBaseUrl(nextRaw);
    saveServerBaseUrl(next);
    fileEnvAuthoritativeRef.current = false;
    setServerBaseUrl(next);
    setLastContractTimezone(loadLastContractTimezone(next));
    setEnv(null);
    setEnvAuthority(null);
    setContractMeta(null);
    setFullActivityDaily(null);
    setError(null);
    // Reset the init-retry loop so the new server gets a fresh patient window.
    if (initRetryTimerRef.current) {
      clearTimeout(initRetryTimerRef.current);
      initRetryTimerRef.current = null;
    }
    initAttemptRef.current = 0;
    setRetrying(false);
    setLoading(true);
    // The load effect must run even when this is the server it already used.
    setReloadKey((k) => k + 1);
  }, []);

  // Cold-start accelerator: paint the last (stale) contract for this server from
  // the IndexedDB cache the instant we mount, so the board shows immediately
  // while the init fetch below revalidates and REPLACES it (the dominant launch
  // cost is the ~1.5MB download, not parsing). Only fills a STILL-EMPTY env — a
  // fetch that already won is authoritative and must not be clobbered — and is
  // per-server, so switching servers never paints another server's board.
  useEffect(() => {
    // #488: paint the cached env for the range we are ABOUT to load (keyed by
    // range so a different landing window never flashes first), unless the board
    // is off (no contract) or no range exists yet. The fetch below revalidates
    // and replaces it.
    if (contractDisabled || !primaryRange) return;
    let cancelled = false;
    void loadCachedContract(serverBaseUrl, { range: primaryRange, view: rangeView }).then((cached) => {
      if (cancelled || !cached) return;
      if (fileEnvAuthoritativeRef.current) return;
      setEnv((cur) => pickColdStartEnv(cur, cached));
      setEnvAuthority("server");
    });
    return () => {
      cancelled = true;
    };
  }, [serverBaseUrl, contractDisabled, primaryRange?.from, primaryRange?.to, rangeView]);

  useEffect(() => {
    let cancelled = false;
    // board-scope OFF: load no contract (Live-only). Clear loading so the app
    // renders Live / Settings / the "board data off" panel instead of hanging on
    // the "Loading contract…" gate (which never resolves with no fetch in flight).
    if (contractDisabled) {
      fileEnvAuthoritativeRef.current = false;
      initAttemptRef.current = 0;
      setEnv(null);
      setEnvAuthority(null);
      setContractMeta(null);
      setFullActivityDaily(null);
      setError(null);
      setRetrying(false);
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }
    if (fileEnvAuthoritativeRef.current) {
      initAttemptRef.current = 0;
      setError(null);
      setRetrying(false);
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }
    // A missing server URL on an Android client is a configuration error, not a
    // transient one — surface it so the user sets a server, and do NOT loop on it.
    const definitiveConfigError = endpointRequiresServerUrl("./contract.json", serverBaseUrl);
    // Keep the blocking loading view (covered by the cold-start splash) up only
    // while still within the patient window with no data yet; past that the
    // actionable error UI takes over while we keep retrying in the background.
    if (!env && !definitiveConfigError && initAttemptRef.current < INIT_LOAD_PATIENT_ATTEMPTS) {
      setLoading(true);
    }
    // Single fetch per outer round (retries: 0) so the visible status reflects each
    // try; this effect owns the spacing + retry between rounds. A windowed scope
    // loads a small /api/range AS the primary env (avoids the full-contract OOM on
    // weak hardware); "full" loads ./contract.json. tz is unknown before the first
    // env, so the window is computed in UTC — the server re-zones it to its own
    // timezone, and the loaded env then drives the displayed range.
    // #432: static deployment loads the full ./contract.json even under a windowed
    // scope (./api/range 404s on the Pages demo), so a fresh visitor lands on data
    // instead of a contract-load error.
    // #488: fetch the SELECTED range as the primary env — the static contract.json
    // fast-path for the default 90-day window (and the static/demo deploy), else a
    // dynamic /api/range projection. tz is unknown before the first env, so
    // primaryRange seeds in UTC; the loaded env then drives the displayed range.
    const range = primaryRange!;
    const stop = new AbortController();
    const primaryLoad = usesStaticContractFastPath(range, staticDeployment, env ? generatedNowMs : Date.now(), tz)
      ? fetchContractWithMetadata(undefined, serverBaseUrl, undefined, { retries: 0, signal: stop.signal })
      : fetchRangeContractWithMetadata(range, serverBaseUrl, { retries: 0, signal: stop.signal }, rangeView);
    primaryLoad
      .then((loaded) => {
        if (cancelled) return;
        if (fileEnvAuthoritativeRef.current) return;
        initAttemptRef.current = 0;
        fileEnvAuthoritativeRef.current = false;
        setEnv(loaded.env);
        setEnvAuthority("server");
        setContractMeta(loaded.meta);
        rememberContractTimezone(loaded.env);
        // Refresh the cold-start cache so the NEXT launch paints this board before
        // its download resolves (full scope only — see the cache effect above).
        void saveCachedContract(serverBaseUrl, loaded.env, { range, bytes: loaded.meta.bytes });
        setError(null);
        setRetrying(false);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError((err as Error).message);
        setFailedRange(range);
        if (definitiveConfigError) {
          setRetrying(false);
          setLoading(false);
          return;
        }
        initAttemptRef.current += 1;
        // Past the patient window, reveal the actionable error UI but keep
        // retrying — a late-arriving server then restores the board on its own.
        if (initAttemptRef.current >= INIT_LOAD_PATIENT_ATTEMPTS) setLoading(false);
        setRetrying(true);
        const delay = initLoadRetryDelayMs(initAttemptRef.current);
        if (initRetryTimerRef.current) clearTimeout(initRetryTimerRef.current);
        initRetryTimerRef.current = setTimeout(() => {
          initRetryTimerRef.current = null;
          if (!cancelled) setReloadKey((k) => k + 1);
        }, delay);
      });
    return () => {
      cancelled = true;
      // Nothing waits for this answer any more. On a phone it would still compete with
      // the next request for the network and the CPU.
      stop.abort();
      if (initRetryTimerRef.current) {
        clearTimeout(initRetryTimerRef.current);
        initRetryTimerRef.current = null;
      }
    };
  }, [serverBaseUrl, reloadKey, contractDisabled, staticDeployment, primaryRange?.from, primaryRange?.to, rememberContractTimezone, rangeView]);

  // Remove the cold-start boot splash (index.html) once the first view has actual
  // CONTENT — never the blank/"Connecting…" gap. On the Live route that means the
  // feed has events: the per-server cache paints them instantly on a warm launch,
  // otherwise the splash holds until the (now small + bounded) snapshot probe
  // resolves the connection, so a cold start dismisses INTO a ready feed rather
  // than a bare "Connecting…". A hard timeout guarantees the splash can never
  // strand if a signal never lands.
  const [bootTimedOut, setBootTimedOut] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setBootTimedOut(true), BOOT_SPLASH_MAX_MS);
    return () => clearTimeout(timer);
  }, []);
  const bootSplashDone = bootSplashReady({
    routePage: route.page,
    loading,
    // With board-scope OFF there is no contract to wait for — Live and Settings
    // render immediately — so treat "content" as satisfied to dismiss the splash
    // instead of holding it until the hard timeout.
    hasContent: env !== null || contractDisabled,
    liveConnected: live.connected,
    liveHasContent: live.events.length > 0,
    timedOut: bootTimedOut,
  });
  useEffect(() => {
    if (!bootSplashDone || bootDismissed) return;
    dismissBootSplash();
    setBootDismissed(true);
  }, [bootSplashDone, bootDismissed]);

  // Reflect the init / retry state in the splash's status line while it is up.
  useEffect(() => {
    if (bootDismissed) return;
    setBootSplashStatus(retrying ? "Reconnecting…" : "Loading…");
  }, [bootDismissed, retrying]);

  // Keep the Activity Overview a true trailing 12 months even when a bounded Board
  // data scope makes the primary env a windowed /api/range projection (whose
  // activity_daily covers only the window). The full aggregate is small and
  // board-scope-independent, so fetch it separately from /api/activity-daily; on any
  // failure it stays null and the overview falls back to env.activity_daily (the
  // prior behavior). File-loaded contracts are self-contained and must not trigger
  // a server aggregate fetch even if they carry `range_query`. With scope "full"/"off"
  // the primary env already carries the full aggregate (or there is no contract), so
  // no overlay fetch is needed.
  // dataReloadEpoch is in the deps so an in-place reload (manual refresh / post-sync /
  // daemon fresh-data, via reloadData) refetches this overlay too — without it the
  // windowedEnv gate stays true->true across a reload, the effect never re-runs, and
  // the Activity Overview would stay pinned to the pre-reload aggregate (#409).
  useEffect(() => {
    if (contractDisabled || !shouldFetchFullActivityDaily) {
      setFullActivityDaily(null);
      return;
    }
    let cancelled = false;
    void fetchActivityDaily(serverBaseUrl).then((daily) => {
      if (!cancelled) setFullActivityDaily(daily);
    });
    return () => {
      cancelled = true;
    };
  }, [contractDisabled, shouldFetchFullActivityDaily, serverBaseUrl, reloadKey, dataReloadEpoch]);

  // The visibility pre-filter is applied FIRST: visibleEnv is the contract
  // narrowed to the repos + sources the Settings page leaves visible (items +
  // their edges). Everything below — facets, filters, stats, statuses — works
  // over visibleEnv, so a hidden repo/source disappears from every page. allRepos
  // is derived over the FULL contract so the Settings page can still list (and
  // re-enable) hidden repos.
  const visibleEnv = useMemo(() => (env ? applyVisibility(env, hidden, hiddenSources) : null), [env, hidden, hiddenSources]);
  // A pinned open tracker's `parent` edges are in every payload, so the loaded
  // window usually says straight away that the focus has a program to load. Read
  // from the visible edges, as the Graph page reads them to draw it: a tracker
  // whose children are all hidden has no program for this viewer.
  const focusIsLoadedTracker = useMemo(
    () => !!route.focus && graphFocusIsTracker(visibleEnv?.edges ?? [], route.focus),
    [visibleEnv, route.focus],
  );

  // Focused Graph history is deliberately loaded from its own canonical-store
  // projection, not from the date-bounded primary env. Abort on every route/depth
  // change so an older response can never replace the current focus. Static/file
  // deployments retain the existing loaded one-hop graph with an explicit cue.
  // A program tracker loads its program scope instead (model loadGraphFocus).
  // Nothing is requested before a contract is there (`envAuthority` is null
  // until then): that request could not know whether the focus is a loaded
  // tracker, and the contract's arrival would abort and repeat it.
  useEffect(() => {
    if (page !== "graph" || !route.focus || contractDisabled || envAuthority === null) {
      setGraphNeighborhood(null);
      setGraphNeighborhoodStatus("idle");
      setGraphNeighborhoodMessage(null);
      return;
    }
    if (staticDeployment || envAuthority === "file") {
      setGraphNeighborhood(null);
      setGraphNeighborhoodStatus("fallback");
      setGraphNeighborhoodMessage(
        graphFocusScope === "program" && focusIsLoadedTracker
          ? "Full relationship history is unavailable in this static contract; showing the program from loaded items."
          : "Full relationship history is unavailable in this static contract; showing loaded direct relations.",
      );
      return;
    }
    const controller = new AbortController();
    const focus = route.focus;
    setGraphNeighborhood(null);
    setGraphNeighborhoodStatus("loading");
    setGraphNeighborhoodMessage(null);
    void loadGraphFocus(
      {
        scope: graphFocusScope,
        loadedTracker: focusIsLoadedTracker,
        isTracker: (response) => graphResponseIsTracker(response, hidden, hiddenSources),
      },
      (scope) =>
        scope === "program"
          ? fetchGraphNeighborhood(focus, GRAPH_PROGRAM_DEPTH, serverBaseUrl, controller.signal, "program")
          : fetchGraphNeighborhood(focus, graphFocusDepthValue, serverBaseUrl, controller.signal),
    ).then((loaded) => {
      if (controller.signal.aborted) return;
      setGraphNeighborhood(loaded.result);
      setGraphNeighborhoodScope(loaded.scope);
      setGraphNeighborhoodStatus(loaded.status);
      setGraphNeighborhoodMessage(loaded.message);
    });
    return () => controller.abort();
  }, [page, route.focus, graphFocusDepthValue, graphFocusScope, focusIsLoadedTracker, hidden, hiddenSources, contractDisabled, staticDeployment, envAuthority, serverBaseUrl, dataReloadEpoch]);

  const primaryItems = useMemo(() => (visibleEnv ? visibleEnv.items.filter(itemIsPrimaryWindow) : []), [visibleEnv]);
  // Item index by ref for the edge resolver. When a historical range is active,
  // visibleEnv is the /api/range projection, so this index is intentionally
  // range-scoped (exactly the projected items + their edge endpoints).
  const itemsById = useMemo(() => (visibleEnv ? indexItems(visibleEnv) : new Map()), [visibleEnv]);
  // Index for resolving Activity review rows to their target PR's CURRENT review
  // threads. Range contracts include in-range review activity targets as support
  // rows, so the active projection is enough here.
  const activityItemsById = itemsById;
  const allRepos = useMemo(() => (env ? deriveRepoOptions(env) : []), [env]);
  const windowedActivities = useMemo(
    () => (visibleEnv && activeRange ? filterActivitiesByRange(visibleEnv.activities ?? [], activeRange, tz) : []),
    [visibleEnv, activeRange, tz],
  );
  const repoMetrics = useMemo(
    () => sortRepoMetrics((visibleEnv?.repo_metrics ?? []).filter((metric) => repoMetricMatches(metric, itemFilters))),
    [visibleEnv, itemFilters],
  );
  const fullEntityTotals = useMemo(() => {
    if (!env) {
      return { fullItemTotal: 0, fullRepoMetricTotal: 0, fullChangeRequestTotal: 0, loadedReviewThreadTotal: 0, reviewThreadEntityTotal: 0 };
    }

    const fullItemTotal = env.item_window?.total_items ?? env.repo_stats?.reduce((sum, stat) => sum + stat.items, 0) ?? env.items.length;

    let fullChangeRequestTotal = 0;
    if (env.repo_stats) {
      for (const stat of env.repo_stats) fullChangeRequestTotal += stat.by_kind.change_request ?? 0;
    } else {
      for (const item of env.items) if (item.kind === "change_request") fullChangeRequestTotal += 1;
    }

    let itemReviewThreadTotal = 0;
    for (const item of env.items) itemReviewThreadTotal += item.review_threads?.total ?? 0;
    const loadedReviewThreadTotal = Math.max(env.review_threads?.length ?? 0, itemReviewThreadTotal);
    return {
      fullItemTotal,
      fullRepoMetricTotal: env.repo_stats?.length ?? env.repo_metrics?.length ?? 0,
      fullChangeRequestTotal,
      loadedReviewThreadTotal,
      reviewThreadEntityTotal: loadedReviewThreadTotal > 0 ? loadedReviewThreadTotal : fullChangeRequestTotal,
    };
  }, [env]);

  // Highlight color: the config layers (per-repo + per-source) ride in on the
  // contract; the per-repo override is this viewer's localStorage. colorOf
  // resolves an item's effective color (override -> repo -> source -> none) and
  // is handed to the board cards and graph nodes/side-list.
  const colorIndex = useMemo(() => (env ? buildColorIndex(env) : null), [env]);
  const colorOf = useCallback(
    (source_id: string, project_path: string | null): string | null =>
      colorIndex ? resolveRepoColor(source_id, project_path, colorIndex, colorOverrides) : null,
    [colorIndex, colorOverrides],
  );

  const facets = useMemo(() => {
    if (!visibleEnv) return { sources: [], states: [], kinds: [], actions: [], reviews: [] };
    if (page === "activity") {
      // `actions` is an Activity-only facet (issue opened/closed, PR merged, …):
      // it is what the Repo Analytics drill-downs pin, so the feed must offer it
      // as a visible chip. Other pages have no action dimension. `reviews` here
      // is the single-value "unresolved only" toggle, shown only when the window
      // actually has review rows to filter.
      return {
        sources: uniq(windowedActivities.map((a) => a.source_id)),
        states: [],
        kinds: uniq(windowedActivities.map((a) => a.kind)),
        actions: uniq(windowedActivities.map((a) => a.action)),
        reviews: windowedActivities.some((a) => a.kind === "review") ? ["unresolved"] : [],
      };
    }
    if (page === "repo-analytics") {
      const metrics = visibleEnv.repo_metrics ?? [];
      return {
        sources: uniq(metrics.map((m) => m.source_id)),
        states: uniq(metrics.flatMap((m) => Object.keys(m.totals.by_item_state))),
        kinds: uniq(metrics.flatMap((m) => Object.keys(m.totals.by_item_kind))),
        actions: [],
        reviews: [], // repo-analytics filters metrics, not items; no review lens
      };
    }
    const facetItems = page === "graph" ? visibleEnv.items : primaryItems;
    // The review lens (board/graph): offer the chips only when some item carries
    // review threads, so a board with no review data shows no empty toggle.
    const hasReviewThreads = facetItems.some((i) => i.review_threads != null && i.review_threads.total > 0);
    return {
      sources: uniq(facetItems.map((i) => i.source_id)),
      states: uniq(facetItems.map((i) => i.state)),
      kinds: uniq(facetItems.map((i) => i.kind)),
      actions: [],
      reviews: hasReviewThreads ? [...ITEM_REVIEW_VALUES] : [],
    };
  }, [visibleEnv, page, windowedActivities, primaryItems]);

  // source_id -> provider kind (github / gitlab), so a card can show its source
  // mark. Provider kind lives on SourceDTO, not the item — look it up here once.
  const sourceKind = useMemo(
    () => new Map((env?.sources ?? []).map((s) => [s.source_id, s.kind])),
    [env],
  );
  // A commit's change request, joined with its item and given somewhere to go
  // (see nav.changeRequestDestination). One resolver for the row chip, the
  // detail pane, and the Change requests pane, so the three can never disagree
  // about where a number leads.
  const resolveChangeRequestLink = useCallback(
    (link: CommitChangeRequestLink, sourceId: string): ResolvedChangeRequest => {
      const item = itemsById.get(link.ref);
      return changeRequestDestination(link, item, sourceKind.get(item?.source_id ?? sourceId), {
        from: explicitRange?.from,
        to: explicitRange?.to,
        preset: explicitRange ? route.preset : null,
      });
    },
    [itemsById, sourceKind, explicitRange, route.preset],
  );
  // Where an Activity event's issue or change request leads (nav.workItemDestination).
  const activityItemDestination = useCallback(
    (item: ItemDTO) =>
      workItemDestination(item, { from: explicitRange?.from, to: explicitRange?.to, preset: explicitRange ? route.preset : null }),
    [explicitRange, route.preset],
  );

  const filteredItems = useMemo(
    () => primaryItems.filter((i) => itemMatches(i, itemFilters)),
    [primaryItems, itemFilters],
  );
  // Open program trackers outside the selected range, for the Board's Trackers
  // lane only. Visibility and the item facets apply to them like to any card.
  const pinnedTrackers = useMemo(
    () => (visibleEnv ? pinnedTrackerItems(visibleEnv.items, itemFilters) : []),
    [visibleEnv, itemFilters],
  );

  // The Activity feed's facets (source/repo/kind/action) are route-backed — the
  // single source of truth shared by the content filter AND the visible chips,
  // so a drill-down link always lands with its filters lit up and clearable.
  const activityFacetState = useMemo(
    () => activityFacets(route),
    [route.source, route.repo, route.kind, route.action],
  );

  const routeActivities = useMemo(
    () => windowedActivities.filter((a) => activityRouteMatches(a, route)),
    [windowedActivities, route.source, route.repo, route.kind, route.action],
  );

  // routeActivities already applied the route facets; here we layer ONLY the
  // URL-backed search term. The shared React `filters` (board/graph chips) is
  // deliberately not consulted, so a board kind filter no longer bleeds into the
  // feed.
  const filteredActivities = useMemo(() => {
    const base = routeActivities.filter((a) => activityMatches(a, { ...emptyFilters(), search: filters.search }));
    // "unresolved only" (?unresolved=1): keep just the review rows whose target
    // change request still has open threads. Range projections include review-activity
    // target support rows, so the active projection is enough here.
    return route.unresolved === "1" ? base.filter((a) => reviewActivityIsUnresolved(a, activityItemsById)) : base;
  }, [routeActivities, filters.search, route.unresolved, activityItemsById]);

  // The chip groups the shared Controls renders, built per page — every page now
  // drives its chips STRICTLY from the route. Activity uses its own
  // source/repo/kind/action facets (the repo group is a "pinned" mode showing
  // only the active drill-down repo); items / board / graph / repo-analytics share the
  // item-facet lens (isource/istate/ikind). Toggling any chip rewrites the URL.
  const controlGroups = useMemo<ControlGroup[]>(() => {
    if (page === "activity") {
      return [
        { dim: "sources", label: "source", values: facets.sources, active: activityFacetState.sources, displayValue: sourceDisplayName },
        { dim: "kinds", label: "kind", values: facets.kinds, active: activityFacetState.kinds, displayValue: kindFacetLabel },
        { dim: "actions", label: "action", values: facets.actions, active: activityFacetState.actions },
        // Boolean "unresolved only" switch (toggle mode shows the single value);
        // dim "unresolved" is dispatched to its own route flag, not a facet.
        { dim: "unresolved", label: "review", values: facets.reviews, active: route.unresolved === "1" ? UNRESOLVED_ON : EMPTY_SET, displayValue: reviewFacetLabel, mode: "toggle" },
        { dim: "repos", label: "repo", values: [...activityFacetState.repos], active: activityFacetState.repos, mode: "pinned" },
      ];
    }
    // items / board / graph / repo-analytics share the item lens.
    const groups: ControlGroup[] = [
      { dim: "sources", label: "source", values: facets.sources, active: itemFacetState.sources, displayValue: sourceDisplayName },
      { dim: "states", label: "state", values: facets.states, active: itemFacetState.states },
      { dim: "kinds", label: "kind", values: facets.kinds, active: itemFacetState.kinds, displayValue: kindFacetLabel },
    ];
    // The review lens filters items (board/graph) but not aggregated repo
    // metrics (repoMetricMatches has no review predicate), so omit it on
    // repo-analytics — otherwise an active ireview would render an inert,
    // never-clearing-anything chip there. It stays clearable on board/graph.
    if (page !== "repo-analytics") {
      groups.push({ dim: "reviews", label: "review", values: facets.reviews, active: itemFacetState.reviews, displayValue: reviewFacetLabel });
    }
    // Exact-repo pin: a drill-down sets it; rendered pinned (only the active
    // value shows as a removable chip), like the Activity feed's repo pin. Honored
    // by both itemMatches (board/graph) and repoMetricMatches (repo-analytics).
    groups.push({ dim: "repos", label: "repo", values: [...itemFacetState.repos], active: itemFacetState.repos, mode: "pinned" });
    return groups;
  }, [page, facets, itemFacetState, activityFacetState, route.unresolved]);

  const windowItems = useMemo(
    () => (activeRange ? filterItemsByRange(primaryItems, activeRange, tz) : []),
    [primaryItems, activeRange, tz],
  );
  const itemSortValue = itemSortFromRoute(route.itemSort);
  const itemLogItems = useMemo(
    () => (activeRange ? filterItemsByRange(filteredItems, activeRange, tz, itemSortValue) : []),
    [filteredItems, activeRange, tz, itemSortValue],
  );

  // The Commits page is a focused SCM log over commit records, with SCM filters
  // in the URL. windowCommits is every commit in the
  // shared range (the window total + repo option source); repoCommits narrows to
  // the selected repo for branch options; commits applies the optional branch
  // filter when commit rows carry branch/ref details.
  // The route carries the CANONICAL author name (it is what the rail row is
  // labeled and what a shared URL should say), but the feed stores raw actor
  // strings — so a merged identity has to match every string it absorbed.
  const routeAuthorActors = useMemo(
    () => (route.author ? actorsOf(visibleEnv?.actor_directory, route.author) : null),
    [visibleEnv?.actor_directory, route.author],
  );
  const windowCommits = useMemo(() => filterCommits(windowedActivities), [windowedActivities]);
  // How many of the window's commits are merges: whether the "hide merges"
  // control has anything to act on. Counted before the preference applies, so
  // the control does not vanish the moment it is used.
  const windowMergeCount = useMemo(() => windowCommits.reduce((n, c) => (commitIsMerge(c) ? n + 1 : n), 0), [windowCommits]);
  // Hiding merges is a reading preference, not a facet: it narrows the list and
  // every facet source alike. `windowCommits` stays whole, because it is the
  // total the header sets the visible count against.
  const hideMerges = commitsHideMerges;
  const repoCommits = useMemo(() => filterCommits(windowedActivities, { repo: route.repo, source: route.source, hideMerges }), [windowedActivities, route.repo, route.source, hideMerges]);
  const commits = useMemo(() => filterCommits(windowedActivities, { repo: route.repo, branch: route.branch, source: route.source, author: route.author, authorActors: routeAuthorActors, hideMerges }), [windowedActivities, route.repo, route.branch, route.source, route.author, routeAuthorActors, hideMerges]);
  // The digest rail's two ranked lists are FACETS: each is counted with every
  // filter applied EXCEPT its own. Counting them off `commits` instead would
  // collapse the list you are standing in to a single row and leave nowhere to
  // click next — selecting a repo would hide every other repo.
  const commitRailRepoSource = useMemo(
    () => filterCommits(windowedActivities, { branch: route.branch, author: route.author, authorActors: routeAuthorActors, hideMerges }),
    [windowedActivities, route.branch, route.author, routeAuthorActors, hideMerges],
  );
  const commitRailAuthorSource = useMemo(
    () => filterCommits(windowedActivities, { repo: route.repo, branch: route.branch, source: route.source, hideMerges }),
    [windowedActivities, route.repo, route.branch, route.source, hideMerges],
  );
  // Contract actor directory (4.7.0+) as the lookups every actor ranking needs.
  // Built once per contract rather than per rail: the Commits rail alone ranks
  // authors over two facet sources and re-ranks on any filter change.
  const railActorIndex = useMemo(() => buildActorIndex(visibleEnv?.actor_directory), [visibleEnv?.actor_directory]);
  // Both ranked author rails use the same provider photos and merged names.
  const actorAvatars = useMemo(
    () => actorAvatarIndex(visibleEnv?.review_threads ?? [], visibleEnv?.activities ?? [], railActorIndex),
    [visibleEnv?.review_threads, visibleEnv?.activities, railActorIndex],
  );
  const commitRailBranchSource = useMemo(
    () => filterCommits(windowedActivities, { repo: route.repo, source: route.source, author: route.author, authorActors: routeAuthorActors, hideMerges }),
    [windowedActivities, route.repo, route.source, route.author, routeAuthorActors, hideMerges],
  );
  // Source chip options: every source with a commit in the window, counted
  // BEFORE the source filter so the chip you are standing on is not the only one
  // left. Ordered for a stable chip row rather than by first appearance.
  const commitSources = useMemo(
    () => [...new Set(windowCommits.map((c) => c.source_id))].sort((a, b) => a.localeCompare(b)),
    [windowCommits],
  );
  const commitRepos = useMemo(() => commitRepoOptions(windowCommits), [windowCommits]);
  const commitBranches = useMemo(() => commitBranchOptions(repoCommits), [repoCommits]);
  // The toolbar's author options read the SAME facet source the rail's author
  // ranking does, so the dropdown and the ranked list never disagree about who
  // is in range or how many commits they have.
  const commitAuthors = useMemo(
    () => commitAuthorOptions(commitRailAuthorSource, railActorIndex),
    [commitRailAuthorSource, railActorIndex],
  );
  // The source the currently pinned repo lives on, so switching source can tell
  // whether the repo pin survives (see setRouteSource).
  const selectedCommitRepoSource = useMemo(
    () => (route.repo ? (commitRepos.find((r) => r.project_path === route.repo)?.source_id ?? null) : null),
    [commitRepos, route.repo],
  );
  // Board-wide commit total from the full-history aggregate (4.0.0 windows
  // env.activities to ~30 days; counting commits there under-reports).
  const totalCommits = useMemo(
    () => boardCommitTotal(env ? { activities: env.activities, activity_daily: fullActivityDaily ?? env.activity_daily } : null),
    [env, fullActivityDaily],
  );

  const resolvedVisibleEdges = useMemo(
    () => visibleEnv ? resolveEdges(visibleEnv, itemsById) : [],
    [visibleEnv, itemsById],
  );

  const filteredEdges = useMemo(
    () => resolvedVisibleEdges.filter((re) => edgeMatches(re, itemFilters)),
    [resolvedVisibleEdges, itemFilters],
  );

  const hasItemSearch = itemFilters.search.trim() !== "";
  const searchlessGraphEdges = useMemo(
    () => page === "graph" && hasItemSearch
      ? resolvedVisibleEdges.filter((re) => edgeMatches(re, focusedItemFilters))
      : null,
    [page, hasItemSearch, resolvedVisibleEdges, focusedItemFilters],
  );
  const focusedFallbackEdges = searchlessGraphEdges ?? filteredEdges;

  const filteredEdgeDTOs = useMemo(() => filteredEdges.map((re) => re.edge), [filteredEdges]);

  const activeGraphNeighborhood =
    graphNeighborhood?.focus_ref === route.focus &&
    (graphNeighborhoodScope === "program" ? graphFocusScope === "program" : graphNeighborhood.requested_depth === graphFocusDepthValue)
      ? graphNeighborhood
      : null;
  // The response under the persistent visibility choices only. The program view
  // reads this edge set: like the Board's tracker cards, a program's children
  // and their statuses do not change with the item facets.
  const visibleNeighborhood = useMemo(
    () => (activeGraphNeighborhood ? visibleGraphNeighborhood(activeGraphNeighborhood, hidden, hiddenSources) : { nodes: [], edges: [] }),
    [activeGraphNeighborhood, hidden, hiddenSources],
  );
  const visibleGraphNeighborhoodNodes = visibleNeighborhood.nodes;
  const graphNeighborhoodVisibleEdges = visibleNeighborhood.edges;
  const graphNeighborhoodEdges = useMemo(
    () => graphNeighborhoodVisibleEdges.filter((re) => edgeMatches(re, focusedItemFilters)),
    [graphNeighborhoodVisibleEdges, focusedItemFilters],
  );
  const graphFocusNodes = useMemo(
    () => activeGraphNeighborhood
      ? focusNeighborhoodNodes(visibleGraphNeighborhoodNodes, activeGraphNeighborhood.focus_ref, graphNeighborhoodEdges)
      : [],
    [activeGraphNeighborhood, graphNeighborhoodEdges, visibleGraphNeighborhoodNodes],
  );

  // A held server projection owns focused rendering — a ready one, or the
  // neighbourhood a fallback kept when only the program request failed;
  // loading/error/static cases hold none and intentionally preserve the
  // pre-feature one-hop derivation over loaded edges.
  const graphFocusExpanded = (graphNeighborhoodStatus === "ready" || graphNeighborhoodStatus === "fallback") && activeGraphNeighborhood !== null;
  const graphFocusLoadStatus = graphNeighborhood !== null && activeGraphNeighborhood === null ? "loading" : graphNeighborhoodStatus;
  const graphFocusEdges = graphFocusExpanded ? graphNeighborhoodEdges : focusedFallbackEdges;
  const graphProgramEdges = graphFocusExpanded ? graphNeighborhoodVisibleEdges : resolvedVisibleEdges;
  const itemFacetsActive =
    itemFacetState.sources.size + itemFacetState.states.size + itemFacetState.kinds.size + itemFacetState.reviews.size + itemFacetState.repos.size > 0;
  const canUseContractAggregates = hidden.size === 0 && hiddenSources.size === 0 && filters.search.trim() === "" && !itemFacetsActive;
  const compatibleAggregates = canUseContractAggregates && !customRange && !windowedEnv ? (env?.aggregates ?? []) : [];

  // Status is intrinsic — derived from each item's own state, then filtered
  // items are placed into columns.
  const statuses = useMemo(() => (visibleEnv ? deriveStatuses(primaryItems) : new Map()), [visibleEnv, primaryItems]);

  // Per-item relation summary (distinct related items + per-type breakdown),
  // over the FULL visible edge set — NOT the time-windowed / facet-filtered graph
  // — so the card's count matches what graph focus would show. Map membership
  // doubles as the old linkedIds set: the card's "focus in graph" link shows ONLY
  // for entries here, since an item with no relationships has no node to focus.
  const boardRelationCounts = useMemo(() => relationCounts(visibleEnv?.edges ?? []), [visibleEnv]);
  // Program progress per tracker, over the same full visible edge set: a facet
  // that hides closed children must not change how far a program is.
  const boardPrograms = useMemo(() => programRollups(itemsById, visibleEnv?.edges ?? []), [itemsById, visibleEnv]);

  // Toggle one shared item-facet value (board / graph / repo-analytics) in the
  // URL — the single source of truth, so the chips, the filtered views, reload,
  // and a shared link never disagree. Preserves the graph focus and the time
  // range of the current page.
  function setItemFacet(dim: ItemFacetDim, value: string) {
    const current = parseHashRoute(readHash());
    writePageRoute(itemFacetFields(toggleItemFacet(itemFacets(current), dim, value)));
  }

  // Drop every search / facet / SCM filter for the current page in one step,
  // keeping the page, the graph focus, and the active time range. Wired into the
  // empty-state "Clear filters" escape hatch (the route is the single source of
  // truth, so the chips and views follow).
  function clearFilters() {
    if (typeof window === "undefined") return;
    const current = parseHashRoute(readHash());
    const next = clearFiltersHref(
      {
        ...current,
        from: explicitRange?.from ?? null,
        to: explicitRange?.to ?? null,
        preset: explicitRange ? route.preset : null,
      },
      page,
    );
    if (readHash() !== next) window.location.hash = next;
  }

  // The board-empty CTA: jump straight to the Sources editor (where a user adds a
  // source + token), not the default Display tab. `tab=sources` is a no-op when
  // the config capability is unavailable, so a read-only deploy still lands on
  // Settings cleanly.
  function openSettings() {
    if (typeof window === "undefined") return;
    const next = buildHashRoute({ page: "settings", tab: "sources" });
    if (readHash() !== next) window.location.hash = next;
  }

  // Toggle one Activity facet value in the URL. Reads the live hash, flips the
  // value via nav.ts, and re-encodes — keeping the route the single source of
  // truth, so the chip state, the feed, and a shared link can never disagree.
  // The shared item-facet lens (isource/istate/ikind) rides along untouched.
  function setActivityFacet(dim: ActivityFacetDim, value: string) {
    const current = parseHashRoute(readHash());
    writePageRoute(activityFacetFields(toggleActivityFacet(activityFacets(current), dim, value)));
  }

  // Flip the Activity "unresolved only" toggle (?unresolved=1). Preserves every
  // other Activity facet and the shared item lens, mirroring setActivityFacet.
  function setUnresolvedReviews() {
    const current = parseHashRoute(readHash());
    writePageRoute({ unresolved: current.unresolved === "1" ? null : "1" });
  }

  function toggleRepo(key: string) {
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function setReposVisible(keys: string[], visible: boolean) {
    setHidden((h) => {
      const next = new Set(h);
      for (const k of keys) {
        if (visible) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  }

  // Source-level visibility is its own layer — toggling it never touches the
  // per-repo `hidden` set, so a source's repos keep their remembered choices.
  function toggleSource(source_id: string) {
    setHiddenSources((h) => {
      const next = new Set(h);
      if (next.has(source_id)) next.delete(source_id);
      else next.add(source_id);
      return next;
    });
  }

  // Flip one Live event category's visibility (its own layer, like sources). The
  // set stores HIDDEN categories, so present = hidden, absent = visible.
  function toggleEventType(category: string) {
    setHiddenEventTypes((h) => {
      const next = new Set(h);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
  }

  function moveContentTab(tab: ContentTab, direction: -1 | 1) {
    setContentTabOrder((order) => {
      const next = normalizeContentTabOrder(order);
      const index = next.indexOf(tab);
      const swapIndex = index + direction;
      if (index < 0 || swapIndex < 0 || swapIndex >= next.length) return next;
      [next[index], next[swapIndex]] = [next[swapIndex]!, next[index]!];
      return next;
    });
  }

  // Collapse / expand one board column by its column kind (a status key, or
  // `lane-<key>` for a Spotlight lane). The click is routed by emptiness so the
  // two regimes stay disjoint (see model.columnCollapsed): toggling an EMPTY
  // column flips its transient peek; toggling a NON-EMPTY column flips its
  // persisted manual collapse.
  function toggleColumnCollapse(kind: string, isEmpty: boolean) {
    const setter = isEmpty ? setPeekedColumns : setCollapsedColumns;
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  }

  function setColorOverride(key: string, color: string) {
    setColorOverrides((m) => new Map(m).set(key, color));
  }
  function clearColorOverride(key: string) {
    setColorOverrides((m) => {
      const next = new Map(m);
      next.delete(key);
      return next;
    });
  }

  function loadFile(file: File) {
    const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    file
      .text()
      .then((t) => {
        const finishedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        const loaded = parseContractWithMetadata(t, file.name, Math.max(0, Math.round(finishedAt - startedAt)));
        fileEnvAuthoritativeRef.current = true;
        setEnv(loaded.env);
        setEnvAuthority("file");
        setContractMeta(loaded.meta);
        setFullActivityDaily(null);
        rememberContractTimezone(loaded.env);
        setError(null);
        setLoading(false);
        setRetrying(false);
      })
      .catch((err: unknown) => setError((err as Error).message));
  }

  // Tab links go through nav.tabHref, the one place that decides what carries
  // across a tab hop: search, time range, AND the shared item-facet lens travel;
  // page-local drill-down state (Activity facets, graph focus, commit repo/branch)
  // does not.
  function routeHref(nextPage: Page): string {
    return tabHref(nextPage, {
      q: filters.search,
      range: { from: explicitRange?.from, to: explicitRange?.to, preset: explicitRange ? route.preset : null },
      item: itemFacetFields(itemFacetState),
    });
  }

  function readerRoute(readerPage: "live" | "reviews" | "items" | "commits" | "activity") {
    return detailRouteController(readerPage, { readHash, setHash, history: window.history });
  }
  const openLiveDetailRoute = () => readerRoute("live").open();
  const closeLiveDetailRoute = () => readerRoute("live").close();
  const replaceLiveDetailRouteClosed = () => readerRoute("live").clear();
  const openReviewDetailRoute = () => readerRoute("reviews").open();
  const closeReviewDetailRoute = () => readerRoute("reviews").close();
  const replaceReviewDetailRouteClosed = () => readerRoute("reviews").clear();
  const openItemDetailRoute = () => readerRoute("items").open();
  const closeItemDetailRoute = () => readerRoute("items").close();
  const replaceItemDetailRouteClosed = () => readerRoute("items").clear();
  const openCommitDetailRoute = () => readerRoute("commits").open();
  const closeCommitDetailRoute = () => readerRoute("commits").close();
  const replaceCommitDetailRouteClosed = () => readerRoute("commits").clear();
  const openActivityDetailRoute = () => readerRoute("activity").open();
  const closeActivityDetailRoute = () => readerRoute("activity").close();
  const replaceActivityDetailRouteClosed = useCallback(() => readerRoute("activity").clear(), []);

  // Reviews list order (?reviewSort=grouped). Route-backed like reviewDetail so a
  // reload / shared link preserves it; recency is the default, so it maps to a
  // null field and keeps the URL clean. Spreads the current route to preserve the
  // page's facets and the shared item lens, mirroring reviewDetailHash.
  function setReviewSort(next: ReviewSort) {
    if (typeof window === "undefined") return;
    const current = parseHashRoute(readHash());
    if (current.page !== "reviews") return;
    const nextHash = buildHashRoute({ ...current, page: "reviews", reviewSort: next === "grouped" ? "grouped" : null });
    if (readHash() !== nextHash) window.location.hash = nextHash;
  }

  // Items list order (?itemSort=open). Route-backed like reviewSort so a reload
  // or shared link keeps the active-work scan mode; recency is the clean default.
  function setItemSort(next: ItemSort) {
    if (typeof window === "undefined") return;
    const current = parseHashRoute(readHash());
    if (current.page !== "items") return;
    const nextHash = buildHashRoute({ ...current, page: "items", itemSort: next === "open" ? "open" : null });
    if (readHash() !== nextHash) window.location.hash = nextHash;
  }

  function writePageRoute(patch: Parameters<typeof inPageHref>[1]) {
    if (typeof window === "undefined") return;
    const current = parseHashRoute(readHash());
    const next = inPageHref(current, {
      q: filters.search,
      from: explicitRange?.from ?? null,
      to: explicitRange?.to ?? null,
      preset: explicitRange ? current.preset : null,
      ...(current.page === "graph" && current.focus ? { depth: graphFocusDepthValue } : {}),
      ...patch,
    });
    if (readHash() !== next) window.location.hash = next;
  }

  function setRouteSearch(q: string) {
    setFilters((f) => ({ ...f, search: q }));
    writePageRoute({ q });
  }
  // A new focus starts on its default view, so a tracker reached from another
  // item's neighbourhood opens on its program.
  function setRouteFocus(focus: string | null) {
    writePageRoute(graphFocusPatch(focus, graphFocusDepthValue));
  }
  function setRouteFocusScope(scope: GraphFocusScope) {
    if (!route.focus) return;
    writePageRoute({ scope: scope === "neighborhood" ? scope : null });
  }
  function setRouteFocusDepth(depth: number) {
    if (!route.focus) return;
    setRememberedGraphFocusDepth(depth);
    writePageRoute({ depth });
  }
  function setRouteRepo(repo: { source_id: string; project_path: string } | null) {
    writePageRoute({ source: repo?.source_id ?? null, repo: repo?.project_path ?? null });
  }
  function setRouteSource(source: string | null) {
    const keepRepo = source === null || source === selectedCommitRepoSource;
    writePageRoute({ source, repo: keepRepo ? route.repo : null, branch: keepRepo ? route.branch : null });
  }
  function setRouteBranch(branch: string | null) { writePageRoute({ branch }); }
  function setRouteAuthor(author: string | null) { writePageRoute({ author }); }
  function setRouteRange(range: TimeRange, presetId: TimeRangePresetId | null = null) {
    writePageRoute({ from: range.from, to: range.to, preset: presetId });
  }

  // The hidden Diagnostics page renders BEFORE the contract-loading gates on
  // purpose: it must stay reachable when the contract fails to load — that is
  // exactly when it is needed. It does its own data fetching (useDebug.ts).
  if (route.page === "debug") {
    return withProviderLinks(
      <div className="app app-wide">
        <DebugPage serverBaseUrl={serverBaseUrl} env={env} contractMeta={contractMeta} pageOpenTimes={pageOpenTimes} tab={debugTab} onTab={setDebugTab} onRefreshData={reloadData} onClose={toggleDebug} />
      </div>
    );
  }

  // The shared top tab bar, built once and rendered both on the Live route
  // (below, before the contract gates) and in the main shell return — so Live
  // switches like any other tab instead of being a separate full-screen view.
  // Live leads (the realtime headline) and appears only where the receiver
  // answers (liveAvailable). routeHref carries search/range/lens across the hop.
  // Remount when the tab set changes so WebKit does not keep the old sticky flex
  // layout after Board data is turned off and back on.
  const orderedContentTabs = contentTabOrder
    .map((id) => CONTENT_TAB_OPTIONS.find((tab) => tab.id === id))
    .filter((tab): tab is (typeof CONTENT_TAB_OPTIONS)[number] => tab !== undefined);
  const pageTabsKey = `page-tabs-${contractEnabled ? "board" : "live-only"}-${liveTabShown ? "live" : "no-live"}-${contentTabOrder.join(".")}`;
  const pageTabs = (
    <nav key={pageTabsKey} className="page-tabs" data-board-data={contractEnabled ? "on" : "off"}>
      {liveTabShown ? (
        <a className={`tab tab-live${page === "live" ? " tab-on" : ""}`} href={routeHref("live")}>
          <span className="tab-live-dot" aria-hidden="true" />
          Live
        </a>
      ) : null}
      {/* The contract-backed tabs only appear when board data is enabled. With
          board-scope OFF (Live-only) they are hidden — there is no contract to
          view — leaving just Live + Settings. */}
      {contractEnabled ? (
        <>
          {orderedContentTabs.map((tab) => (
            <a key={tab.id} className={`tab${page === tab.id ? " tab-on" : ""}`} href={routeHref(tab.id)}>
              {tab.label}
            </a>
          ))}
        </>
      ) : null}
      <a className={`tab${page === "settings" ? " tab-on" : ""}`} href={routeHref("settings")}>
        Settings
      </a>
    </nav>
  );
  const setupLockedTabs = (
    <nav className="page-tabs page-tabs-locked" data-board-data="setup">
      <span className="tab tab-on" aria-current="page">
        Settings
      </span>
    </nav>
  );

  // Settings is built once and rendered BOTH from the early return below (so it is
  // reachable when the contract is off / still loading / failed — exactly when the
  // board-scope control is needed) and, for symmetry, in the loaded shell. Every
  // prop it reads is env-independent except the repo lists, which are empty until a
  // contract loads (env?.sources / allRepos already degrade to []).
  const settingsPageEl = (
    <SettingsPage
      sources={env?.sources ?? []}
      repos={allRepos}
      hidden={hidden}
      onToggle={toggleRepo}
      onSetVisible={setReposVisible}
      hiddenSources={hiddenSources}
      onToggleSource={toggleSource}
      colorOf={colorOf}
      colorOverrides={colorOverrides}
      onSetColor={setColorOverride}
      onClearColor={clearColorOverride}
      defaultRangePreset={defaultRangePreset}
      onDefaultRangePreset={setDefaultRangePreset}
      disabledRangePresets={disabledRangePresets}
      boardScope={boardScope}
      onBoardScope={setBoardScope}
      wideLayout={wideLayout}
      onWideLayout={setWideLayout}
      colorMode={colorMode}
      onColorMode={setColorMode}
      livePreviewLines={livePreviewLines}
      onLivePreviewLines={setLivePreviewLines}
      liveTabEnabled={liveTabEnabled}
      onLiveTabEnabled={setLiveTabEnabled}
      commitsFollowLatest={commitsFollowLatest}
      onCommitsFollowLatest={setCommitsFollowLatest}
      commitFileStats={commitFileStats}
      onCommitFileStats={setCommitFileStats}
      liveDisabled={livePreferencesDisabled}
      hiddenEventTypes={hiddenEventTypes}
      onToggleEventType={toggleEventType}
      defaultTab={defaultTab}
      onDefaultTab={setDefaultTab}
      contentTabOrder={contentTabOrder}
      onMoveContentTab={moveContentTab}
      serverBaseUrl={serverBaseUrl}
      onServerBaseUrl={applyServerBaseUrl}
      sync={sync}
      config={configState}
      tab={standaloneSetupLocked ? "sources" : settingsTab}
      onTab={setSettingsTab}
      standalone={standaloneClient}
      setupLocked={standaloneSetupLocked}
    />
  );

  if (standaloneSetupLocked) {
    return withProviderLinks(
      <div className="app app-wide">
        <BrandHeader />
        {setupLockedTabs}
        {settingsPageEl}
      </div>
    );
  }

  const shellHeader = env ? (
    <Header env={env} sync={sync} hiddenSources={hiddenSources} refreshing={refreshingData} onRefresh={refreshData} />
  ) : (
    <BrandHeader />
  );

  // The Live tab renders BEFORE the contract gates: it is contract-independent
  // (its own SSE/snapshot data path), so it must work even when the contract is
  // missing or failing to load. It keeps the shell header + tab bar so it reads
  // as a normal tab; the Header only shows once a contract is loaded.
  if (route.page === "live") {
    return withProviderLinks(
      <div className="app app-wide">
        {shellHeader}
        {pageTabs}
        <LivePage
          live={live}
          previewLines={livePreviewLines}
          hiddenEventTypes={hiddenEventTypes}
          detailRouteOpen={route.liveDetail === "1"}
          onOpenDetailRoute={openLiveDetailRoute}
          onCloseDetailRoute={closeLiveDetailRoute}
          onClearDetailRoute={closeLiveDetailRoute}
        />
      </div>
    );
  }

  // Settings also renders BEFORE the contract gates so it stays reachable when the
  // contract is off, still loading, or failed — that is exactly when the user needs
  // it (to pick a board-scope window, turn board data off/on, or fix the server
  // URL). Its repo lists are empty until a contract loads; every other control works.
  if (route.page === "settings") {
    return withProviderLinks(
      <div className="app app-wide">
        {shellHeader}
        {pageTabs}
        {settingsPageEl}
      </div>
    );
  }

  // board-scope OFF on a contract-backed route: there is no board data to show, so
  // render a clear "board data is off" panel (with the tab bar) instead of hanging
  // on the "Loading contract…" gate below — which never resolves with no fetch in
  // flight. Live and Settings are handled above; this covers Activity/Board/etc.
  if (contractDisabled) {
    const canEnableLiveHere = !liveTabEffectivelyEnabled && !livePreferencesDisabled;
    return withProviderLinks(
      <div className="app app-wide">
        <BrandHeader />
        {pageTabs}
        <div className="state-msg">
          <p>Board data is turned off on this device.</p>
          {canEnableLiveHere ? (
            <p className="state-actions">
              <button
                type="button"
                className="toggle toggle-on"
                onClick={() => {
                  setLiveTabEnabled(true);
                  window.location.hash = routeHref("live");
                }}
              >
                Enable Live
              </button>
            </p>
          ) : null}
          <p className="muted">
            {canEnableLiveHere
              ? "Enable Live to use the realtime feed without loading board data. "
              : liveTabEffectivelyEnabled
                ? "Live is available from the Live tab. "
                : ""}
            To load issues, change requests, and the board, pick a data range in{" "}
            <a href={routeHref("settings")}>Settings → Display</a>.
          </p>
        </div>
      </div>
    );
  }

  // The selected range failed to load and the loaded data lacks some of its days:
  // its rows and counts would be those of other dates (#983). While a range is still
  // loading the old rows stay. A focused graph item does not use the range.
  const failedRangeUncovered =
    !!error && !!activeRange && !!staticRange &&
    sameTimeRange(failedRange, activeRange) &&
    !timeRangeCovers(staticRange, activeRange) &&
    !(page === "graph" && route.focus != null);

  // Degraded-data banner: the inline error means the live range refetch failed.
  // Classify the (string-only) error to a friendly English headline and fold in the
  // age of the cached contract still on screen (freshnessLabel clamps a skewed/future
  // generated_at to "just now"); a stale slim env or one that does not cover the
  // selected range is not on screen, so it has none.
  // The raw message/URL lives only behind the Details disclosure, never inline.
  // Compact strip on the .banner family (not the full-page .state-msg), so it stays a
  // short left-aligned bar instead of a tall centered block. Mirrors the fatal
  // screen's good affordances: a live-`retrying` status line and the same Retry now
  // button.
  const rangeLoadBanner = error && env ? (
    <div className="banner warn banner-degraded" data-testid="range-load-banner">
      <p className="banner-degraded-msg">
        {formatContractLoadError(classifyContractLoadError(error, online), slimEnvStale || failedRangeUncovered ? null : freshnessLabel(env.generated_at))}
      </p>
      <div className="banner-degraded-actions">
        <button type="button" className="toggle" onClick={retryContractLoad}>
          Retry now
        </button>
        <span className="banner-degraded-status" role="status" aria-live="polite">
          {retrying ? "Reconnecting automatically…" : "Automatic retries are paused."}
        </span>
      </div>
      <details className="banner-degraded-details">
        <summary>Details</summary>
        <pre className="banner-degraded-raw">{error}</pre>
      </details>
    </div>
  ) : null;

  // The solid cold-start splash covers this during the initial load; it stays a
  // safe non-blank fallback if the splash is ever dismissed (e.g. the boot
  // timeout, or a later server-URL change re-entering loading) — never a blank
  // null frame, which is what made the Live cold start look broken. Gated on "no
  // content yet" (contractLoadingViewVisible), NOT `loading` alone, so a board the
  // cold-start cache already painted is never hidden behind this overlay while the
  // background revalidation fetch runs — see the helper for the full rationale.
  // The tabs stay: a long range can take tens of seconds on a phone (#951). A page
  // that needs the complete env stays here after a failed load too, with the error
  // instead of numbers counted from the slim one.
  if (slimEnvStale || contractLoadingViewVisible(loading, env !== null)) {
    return withProviderLinks(
      <div className="app app-wide">
        {shellHeader}
        {pageTabs}
        {rangeLoadBanner ?? <div className="state-msg">Loading contract…</div>}
      </div>
    );
  }

  if (error && !env) {
    // First-run onboarding: the server is reachable and editable (the config
    // capability answered) but no contract exists yet — typically a fresh
    // standalone install. Guide the user through source -> token -> first
    // sync right here; the board loads as soon as the first emit lands.
    if (configState.available) {
      return (
        <div className="onboarding">
          <div className="onboarding-intro">
            <h2>Welcome to Symphony Board</h2>
            <p className="muted">
              No board data yet. Add a source and its repos below, paste the provider token, save, then run the first
              sync — the board appears as soon as the first contract is emitted.
            </p>
          </div>
          <SourcesEditor config={configState} sync={sync} variant={standaloneClient ? "standalone" : "default"} />
          {sync.available ? <SyncControls sync={sync} /> : null}
        </div>
      );
    }
    return (
      <div className="state-msg error">
        <p>
          Could not load <code>{resolveEndpoint("./contract.json", serverBaseUrl)}</code>: {error}
        </p>
        <p className="muted" role="status">
          {retrying ? "Retrying automatically…" : "Automatic retries are paused."}
        </p>
        <p>
          <button type="button" className="toggle" onClick={retryContractLoad}>
            Retry now
          </button>
        </p>
        <ServerConnectionForm serverBaseUrl={serverBaseUrl} onServerBaseUrl={applyServerBaseUrl} />
        <p className="muted">
          Emit one with <code>pnpm run emit --out packages/ui/public/contract.json</code>, or load a file:
        </p>
        <input
          type="file"
          accept="application/json,.json"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) loadFile(f);
          }}
        />
      </div>
    );
  }

  if (!env) return <div className="state-msg">Loading contract…</div>;
  if (!activeRange) return <div className="state-msg error">Could not derive a default range from the loaded contract.</div>;
  if (!visibleEnv) return null;
  const unsupported = majorOf(env.contract_version) !== SUPPORTED_MAJOR;

  // The whole board has no data at all (fresh install / not yet synced) — drives
  // the board-empty treatment instead of a misleading "nothing in this range".
  // 4.0.0 windows `activities` to ~30 days, so isBoardEmpty also consults the
  // full-history `activity_daily.total`: a dormant board can have an empty
  // windowed `activities` array yet real history (items long since aged out).
  const boardEmpty = isBoardEmpty({ ...env, activity_daily: fullActivityDaily ?? env.activity_daily });
  // Props shared by every page's empty state; the per-page noun + counts are
  // filled in at each render site below. `total` is the full-contract count
  // (board-wide) and `windowTotal` the in-range count, so emptyStateKind can
  // tell "this entity isn't on the board" from "not in this range". Visibility
  // hidden via Settings collapses windowTotal but not total; that rare
  // hide-everything case reads as range-empty, where the widen buttons are a
  // harmless no-help rather than wrong.
  const emptyStateShared = {
    boardEmpty,
    range: activeRange,
    dataExtent: staticRange,
    generatedAt: env.generated_at,
    timezone: tz,
    onRange: setRouteRange,
    onClearFilters: clearFilters,
    onOpenSettings: openSettings,
    sync,
  };
  const { fullItemTotal, fullRepoMetricTotal, reviewThreadEntityTotal } = fullEntityTotals;

  return withProviderLinks(
    <div className="app app-wide">
      <Header env={env} sync={sync} hiddenSources={hiddenSources} refreshing={refreshingData} onRefresh={refreshData} />
      {pageTabs}
      {unsupported && (
        <div className="banner warn">
          This UI targets contract major v{SUPPORTED_MAJOR}, but the loaded contract is {env.contract_version}. Some
          fields may not render correctly.
        </div>
      )}
      {/* The facet Controls drive the data views; page-local StatsBars live beside
          the Board/Graph windows they describe. Activity has no item/edge stats,
          Settings is a config surface, and Commits owns SCM-specific repo/branch
          filters (so it deliberately skips the shared facet Controls) — but
          every non-Settings page shares the date-range control. */}
      {page !== "settings" && (
        <div className="view-chrome" data-page={page}>
          {page !== "commits" && !failedRangeUncovered && (
            <Controls
              search={filters.search}
              searchSuspended={page === "graph" && route.focus != null}
              groups={controlGroups}
              mobilePanel={mobileControlPanel}
              onSearch={setRouteSearch}
              onToggle={(dim, value) => {
                if (dim === "unresolved") setUnresolvedReviews();
                else if (page === "activity") setActivityFacet(dim as ActivityFacetDim, value);
                else setItemFacet(dim as ItemFacetDim, value);
              }}
              onClearFilters={clearFilters}
              onLoadFile={loadFile}
              onMobilePanel={setMobileControlPanel}
              extraSummary={page === "graph" ? graphControlsSummary : undefined}
              sheetSlotRef={page === "graph" ? setGraphControlsSlot : undefined}
            />
          )}
          <TimeRangeControls
            range={activeRange}
            generatedAt={env.generated_at}
            timezone={tz}
            preferredPresetId={explicitRange ? route.preset : defaultRangePreset}
            // A focused graph item shows its loaded relationships without the
            // overview time filter,
            // so the range is visibly suspended there — selection kept, dimmed,
            // interaction off. Route-backed (?focus=), so reload/back agree. A
            // static deployment (#432) also suspends it: the range is pinned to the
            // full loaded extent, so the control is shown dimmed rather than
            // implying a sub-range filter that cannot run server-side.
            suspended={(page === "graph" && route.focus != null) || staticDeployment}
            suspendedReason={page === "graph" && route.focus != null ? "focus" : "static"}
            // #488: cap the quick-range presets at the DEVICE CEILING (1y desktop /
            // 30d Android) — the widest range this device may request. The manual
            // from/to inputs stay an escape hatch and are clamped at fetch time.
            loadedFrom={ceilingFrom}
            // On narrow/portrait, collapse the date controls behind a summary
            // disclosure on every page that shows them — the first screen should
            // be content (the feed, board, graph, …), not a tall stack of date
            // pickers. This block only renders for non-Settings pages, so the
            // range always collapses on a phone; desktop always shows it inline.
            collapsibleOnNarrow
            mobilePanel={mobileControlPanel}
            onRange={setRouteRange}
            onMobilePanel={setMobileControlPanel}
          />
        </div>
      )}
      {rangeLoadBanner}
      {failedRangeUncovered ? null : page === "settings" ? (
        // Settings is handled by the early return above (so it works without a
        // contract); this branch stays only for completeness of the page switch.
        settingsPageEl
      ) : page === "activity" ? (
        <ActivityPage
          actorAvatars={actorAvatars}
          actorIndex={railActorIndex}
          activities={filteredActivities}
          allActivities={env.activities ?? []}
          activityDaily={fullActivityDaily ?? env.activity_daily ?? null}
          generatedAt={env.generated_at}
          windowTotal={windowedActivities.length}
          totalActivities={(fullActivityDaily ?? env.activity_daily)?.total ?? env.activities?.length ?? 0}
          range={activeRange}
          timezone={tz}
          sourceKind={sourceKind}
          colorOf={colorOf}
          itemsById={activityItemsById}
          view={activityViewValue}
          onView={setActivityView}
          reviewThreads={visibleEnv.review_threads}
          resolveChangeRequestLink={resolveChangeRequestLink}
          itemDestination={activityItemDestination}
          facets={activityFacetState}
          onFacet={setActivityFacet}
          detailRouteOpen={route.activityDetail === "1"}
          onOpenDetailRoute={openActivityDetailRoute}
          onCloseDetailRoute={closeActivityDetailRoute}
          onClearDetailRoute={replaceActivityDetailRouteClosed}
          emptyState={
            <EmptyState noun="activity" total={(fullActivityDaily ?? env.activity_daily)?.total ?? env.activities?.length ?? 0} windowTotal={windowedActivities.length} {...emptyStateShared} dataExtent={activityDataExtent} />
          }
        />
      ) : page === "items" ? (
        <ItemsPage
          items={itemLogItems}
          windowTotal={windowItems.length}
          totalItems={fullItemTotal}
          range={activeRange}
          sourceKind={sourceKind}
          colorOf={colorOf}
          relationCounts={boardRelationCounts}
          lens={itemFacetFields(itemFacetState)}
          sort={itemSortValue}
          onSortChange={setItemSort}
          detailRouteOpen={route.itemDetail === "1"}
          onOpenDetailRoute={openItemDetailRoute}
          onCloseDetailRoute={closeItemDetailRoute}
          onClearDetailRoute={replaceItemDetailRouteClosed}
          emptyState={
            <EmptyState noun="items" total={fullItemTotal} windowTotal={windowItems.length} {...emptyStateShared} dataExtent={staticRange} />
          }
        />
      ) : page === "commits" ? (
        <CommitsPage
          detailRouteOpen={route.commitDetail === "1"}
          onOpenDetailRoute={openCommitDetailRoute}
          onCloseDetailRoute={closeCommitDetailRoute}
          onClearDetailRoute={replaceCommitDetailRouteClosed}
          actorAvatars={actorAvatars}
          commits={commits}
          hiddenRepos={hidden.size}
          hiddenSources={hiddenSources.size}
          windowTotal={windowCommits.length}
          totalCommits={totalCommits}
          repoOptions={commitRepos}
          branchOptions={commitBranches}
          authorOptions={commitAuthors}
          selectedSource={route.source}
          selectedRepo={route.repo}
          selectedBranch={route.branch}
          selectedAuthor={route.author}
          railRepoSource={commitRailRepoSource}
          railAuthorSource={commitRailAuthorSource}
          railBranchSource={commitRailBranchSource}
          sourceOptions={commitSources}
          activityDaily={fullActivityDaily ?? env.activity_daily ?? null}
          actorIndex={railActorIndex}
          followLatest={commitsFollowLatest}
          onFollowLatest={() => setCommitsFollowLatest(true)}
          fileStats={commitFileStats}
          // The aggregate describes the payload's whole commit window. Where
          // the rows are a client-side sub-range of it (a file or static
          // contract narrowed by the picker) it would rank commits that are
          // not on screen, so it is withheld like the other pre-aggregates.
          fileAggregate={customRange ? null : (visibleEnv.commit_file_stats ?? null)}
          resolveChangeRequestLink={resolveChangeRequestLink}
          mergeCount={windowMergeCount}
          hideMerges={commitsHideMerges}
          onHideMerges={setCommitsHideMerges}
          onRepo={setRouteRepo}
          onBranch={setRouteBranch}
          onAuthor={setRouteAuthor}
          onSource={setRouteSource}
          range={activeRange}
          timezone={tz}
          sourceKind={sourceKind}
          colorOf={colorOf}
          emptyState={
            <EmptyState noun="commits" total={totalCommits} windowTotal={windowCommits.length} {...emptyStateShared} dataExtent={commitDataExtent} />
          }
        />
      ) : page === "reviews" ? (
        <ReviewsPage
          reviewThreads={visibleEnv.review_threads ?? []}
          windowItems={primaryItems}
          filters={itemFilters}
          itemsById={activityItemsById}
          range={activeRange}
          sourceKind={sourceKind}
          sort={reviewSortFromRoute(route.reviewSort)}
          onSortChange={setReviewSort}
          detailRouteOpen={route.reviewDetail === "1"}
          onOpenDetailRoute={openReviewDetailRoute}
          onCloseDetailRoute={closeReviewDetailRoute}
          onClearDetailRoute={closeReviewDetailRoute}
          emptyState={
            <EmptyState
              noun="review threads"
              total={reviewThreadEntityTotal}
              windowTotal={visibleEnv.review_threads?.length ?? 0}
              {...emptyStateShared}
            />
          }
        />
      ) : page === "repo-analytics" ? (
        <RepoAnalyticsPage
          metrics={repoMetrics}
          windowTotal={visibleEnv.repo_metrics?.length ?? 0}
          range={activeRange}
          sourceKind={sourceKind}
          colorOf={colorOf}
          lens={itemFacetFields(itemFacetState)}
          emptyState={
            <EmptyState
              noun="repo metrics"
              total={fullRepoMetricTotal}
              windowTotal={visibleEnv.repo_metrics?.length ?? 0}
              {...emptyStateShared}
            />
          }
        />
      ) : page === "graph" ? (
        <Suspense fallback={<div className="state-msg">Loading graph…</div>}>
          {/* Focus is CONTROLLED by the route: focusRef comes from "?focus="
              and every in-graph focus change goes back out through
              setRouteFocus, so no focus-keyed remount is needed (a stale seed
              cannot exist) and layout/mention toggles survive focus hops. */}
          <GraphPage
            edges={filteredEdges}
            focusOverviewEdges={focusedFallbackEdges}
            focusEdges={graphFocusEdges}
            focusNodes={graphFocusExpanded ? graphFocusNodes : []}
            programEdges={graphProgramEdges}
            programFacetsIgnored={itemFacetsActive}
            focusScope={graphFocusScope}
            onFocusScopeChange={setRouteFocusScope}
            sourceKind={sourceKind}
            colorOf={colorOf}
            focusRef={route.focus}
            onFocusChange={setRouteFocus}
            focusLens={graphFocusLens(route)}
            focusDepth={graphFocusDepthValue}
            onFocusDepthChange={setRouteFocusDepth}
            focusExpanded={graphFocusExpanded}
            focusLoadStatus={graphFocusLoadStatus}
            focusLoadMessage={graphNeighborhoodMessage}
            focusNeighborhood={activeGraphNeighborhood}
            aggregates={compatibleAggregates}
            itemWindow={env.item_window}
            range={activeRange}
            timezone={tz}
            emptyState={
              <EmptyState noun="relationships" total={env.edges.length} windowTotal={env.edges?.length ?? 0} {...emptyStateShared} />
            }
            onClearFilters={clearFilters}
            theme={resolvedTheme}
            mobileView={graphViewValue}
            onMobileView={setGraphView}
            controlsSlot={graphControlsSlot}
            onControlsSummary={setGraphControlsSummary}
          />
        </Suspense>
      ) : (
        <FullBoard
          items={filteredItems}
          pinnedTrackers={pinnedTrackers}
          edges={filteredEdgeDTOs}
          statuses={statuses}
          sourceKind={sourceKind}
          colorOf={colorOf}
          relationCounts={boardRelationCounts}
          programs={boardPrograms}
          collapsed={collapsedColumns}
          peeked={peekedColumns}
          onToggleCollapse={toggleColumnCollapse}
          aggregates={compatibleAggregates}
          itemWindow={env.item_window}
          range={activeRange}
          lens={itemFacetFields(itemFacetState)}
        />
      )}
      {/* The graph draws in several steps after its own lazy load, so it is not timed. */}
      {page === "graph" ? null : <PageDrawn page={page} onDrawn={onPageDrawn} />}
    </div>
  );
}
