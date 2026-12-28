import { ActorLink, EntityLink } from "./ExternalLink.tsx";
import { ExternalLink } from "./ExternalLink.tsx";
import { DetailNav } from "./DetailNav.tsx";
import { useDetailSwipe } from "../useDetailSwipe.ts";
import { detailNavigation } from "../detail-navigation.ts";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type Ref, type RefObject, type TouchEvent } from "react";
import type { ItemDTO } from "@symphony-board/contract";
import { Badge } from "./Badge.tsx";
import { ItemMetricStrip } from "./ItemMetricStrip.tsx";
import { ItemKindIcon, itemKindLabel } from "./ItemKindIcon.tsx";
import { LabelChip } from "./LabelChip.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { SourceRepo } from "./SourceRepo.tsx";
import { itemMetricEntries } from "../item-metrics.ts";
import { COMMIT_DEFAULT_VIEWPORT_PX, ITEM_ROW_GAP_PX, buildItemRows, commitVirtualRange, relativeTime, reviewThreadsLabel, type ColorOf, type ItemSort, type RelationCount, type TimeRange } from "../model.ts";
import { graphFocusHref, type ItemRouteFields } from "../nav.ts";
import { useContentPaneHeight } from "../useContentPaneHeight.ts";
import { useListViewport } from "../useListViewport.ts";
import { useScrollbarGutter } from "../useScrollbarGutter.ts";
import { useDetailScrollReset } from "../detail-scroll.ts";
import { useMediaQuery } from "../useMediaQuery.ts";
import { DETAIL_OVERLAY_QUERY } from "../layout-tier.ts";


const ITEMS_DETAIL_SWIPE_MIN_PX = 54;
const ITEMS_DETAIL_SWIPE_MAX_MS = 1100;

type ItemDetailMove = "previous" | "next";
type ItemDetailMotion = ItemDetailMove | "neutral";

function GraphIcon() {
  return (
    <svg
      className="icon-graph"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
      <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
    </svg>
  );
}

function itemBody(item: ItemDTO): string | null {
  const body = item.body;
  return typeof body === "string" && body.trim() ? body.trim() : null;
}

function stopRowSelection(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}


function relativeTimeValue(value: string | null | undefined): ReactNode {
  if (!value) return null;
  return <time title={value}>{relativeTime(value)}</time>;
}

function DetailFact({ label, value }: { label: string; value: ReactNode }) {
  if (value == null || value === "") return null;
  return (
    <div className="items-detail-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function ItemDetail({
  item,
  accentColor,
  sourceKind,
  relationCounts,
  lens,
  motion,
  onClose,
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
  scrollRootRef,
  children,
}: {
  item: ItemDTO;
  accentColor: string | null;
  sourceKind: ReadonlyMap<string, string>;
  relationCounts: ReadonlyMap<string, RelationCount>;
  lens?: ItemRouteFields;
  motion: ItemDetailMotion;
  onClose?: () => void;
  onTouchStart?: (event: TouchEvent<HTMLElement>) => void;
  onTouchEnd?: (event: TouchEvent<HTMLElement>) => void;
  onTouchCancel?: () => void;
  scrollRootRef: Ref<HTMLElement>;
  children?: ReactNode;
}) {
  const body = itemBody(item);
  const related = relationCounts.get(item.id) ?? null;
  const threadLabel = reviewThreadsLabel(item.review_threads);
  const hasSignals = Boolean(item.review_state || item.ci_state || item.merge_state || threadLabel);

  return (
    <aside
      className="items-detail"
      ref={scrollRootRef}
      aria-label="Item details"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      <div className="items-detail-card" data-detail-scroll>
        <button type="button" className="items-detail-back" onClick={onClose}>
          ← Back to items
        </button>
        <div
          className="items-detail-shell"
          key={item.id}
          data-motion={motion}
          style={accentColor ? ({ "--detail-accent": accentColor } as CSSProperties) : undefined}
        >
          <div className="items-detail-kind" title={itemKindLabel(item.kind)}>
            <ItemKindIcon kind={item.kind} className="items-detail-kind-icon" />
          </div>
          <div className="items-detail-main">
            <div className="items-detail-head">
              <Badge text={item.state} kind={item.state} />
              {item.is_draft ? <Badge text="draft" kind="draft" /> : null}
            </div>
            <h3 className="items-detail-title">
              {item.url ? (
                <ExternalLink className="items-detail-title-link" href={item.url} target="_blank" rel="noopener noreferrer">
                  {item.title ?? "(untitled)"} <span className="items-detail-title-arrow" aria-hidden="true">↗</span>
                </ExternalLink>
              ) : (
                item.title ?? "(untitled)"
              )}
            </h3>
            <div className="items-detail-meta">
              <div className="items-detail-ref">
                <SourceRepo sourceId={item.source_id} kind={sourceKind.get(item.source_id)} repo={item.project_path} />
                {item.iid != null ? <EntityLink sourceId={item.source_id} entity={{ kind: item.kind === "issue" ? "issue" : "change_request", url: item.url, projectPath: item.project_path, iid: item.iid }}>#{item.iid}</EntityLink> : null}
                {item.author ? <ActorLink sourceId={item.source_id} name={item.author} username>@{item.author}</ActorLink> : null}
              </div>

              <dl className="items-detail-facts">
                <DetailFact label="updated" value={relativeTimeValue(item.updated_at)} />
                <DetailFact label="created" value={relativeTimeValue(item.created_at)} />
                <DetailFact label="closed" value={relativeTimeValue(item.closed_at)} />
                <DetailFact label="merged" value={relativeTimeValue(item.merged_at)} />
                <DetailFact label="state raw" value={item.state_raw} />
                <DetailFact label="state reason" value={item.state_reason} />
                <DetailFact label="milestone" value={item.milestone} />
              </dl>
              <ItemMetricStrip
                item={item}
                related={related}
                relatedHref={related && related.total > 0 ? graphFocusHref(item, lens) : null}
                className="items-detail-metrics"
              />

              {hasSignals ? (
                <div className="items-detail-signals" aria-label="Status signals">
                  {item.review_state ? <Badge text={`review: ${item.review_state}`} kind={`review-${item.review_state}`} /> : null}
                  {item.ci_state ? <Badge text={`ci: ${item.ci_state}`} kind={`ci-${item.ci_state}`} /> : null}
                  {item.merge_state ? <Badge text={`merge: ${item.merge_state}`} kind={`merge-${item.merge_state}`} /> : null}
                  {threadLabel ? <Badge text={`threads: ${threadLabel}`} kind={item.review_threads!.open > 0 ? "status-error" : "status-ok"} /> : null}
                </div>
              ) : null}

              {item.labels.length > 0 ? (
                <div className="items-detail-labels" aria-label="Labels">
                  {item.labels.map((label) => (
                    <LabelChip key={label.name} label={label} sourceId={item.source_id} projectPath={item.project_path} />
                  ))}
                </div>
              ) : null}
            </div>

            {body ? (
              <MarkdownBody text={body} className="live-md items-detail-body" />
            ) : (
              <p className="items-detail-body items-detail-body-empty">No synced provider body.</p>
            )}
          </div>
        </div>
      </div>
      {children}
    </aside>
  );
}

// The real height of every card rendered so far at the current list width.
// Widening or narrowing the list re-wraps the cards, so a new width starts over.
function useItemRowHeights(listRef: RefObject<HTMLDivElement | null>) {
  const [measured, setMeasured] = useState<{ width: number; heights: ReadonlyMap<string, number> }>(() => ({ width: 0, heights: new Map() }));
  const observerRef = useRef<ResizeObserver | null>(null);

  // Observes whatever is rendered now. The callback runs outside React's commit,
  // and returns the previous state once nothing moves, so it cannot loop.
  const observeRows = useCallback(() => {
    if (typeof ResizeObserver === "undefined") return undefined;
    const list = listRef.current;
    if (!list) return undefined;
    observerRef.current ??= new ResizeObserver(() => {
      const current = listRef.current;
      if (!current) return;
      const width = current.clientWidth;
      const rows = Array.from(current.querySelectorAll<HTMLElement>(".item-row[data-item-id]"), (row) =>
        [row.dataset.itemId!, row.getBoundingClientRect().height] as const,
      );
      setMeasured((previous) => {
        const known = previous.width === width ? previous.heights : new Map<string, number>();
        const changed = rows.filter(([id, height]) => height > 0 && known.get(id) !== height);
        if (changed.length === 0 && previous.width === width) return previous;
        return { width, heights: new Map([...known, ...changed]) };
      });
    });
    const observer = observerRef.current;
    list.querySelectorAll<HTMLElement>(".item-row[data-item-id]").forEach((row) => observer.observe(row));
    return () => observer.disconnect();
  }, [listRef]);

  return { measuredHeights: measured.heights, observeRows };
}

// Keeps the first visible card where it is when the items change. The browser
// does this only for a card that stays rendered, and enough new or removed items
// above it move it out of the drawn slice. A new sort order is a different list, so
// it keeps the scroll offset instead.
function useKeepReadingPosition({ listRef, items, sort, rows, scrollTop, pageScroll, scrollListBy }: {
  listRef: RefObject<HTMLDivElement | null>;
  items: ItemDTO[];
  sort: ItemSort;
  rows: readonly { offset: number; height: number }[];
  scrollTop: number;
  pageScroll: boolean;
  scrollListBy: (deltaPx: number) => void;
}) {
  const shownRef = useRef({ items, sort, rows, scrollTop });
  const heldRef = useRef<{ id: string; top: number } | null>(null);

  useLayoutEffect(() => {
    const shown = shownRef.current;
    shownRef.current = { items, sort, rows, scrollTop };
    const list = listRef.current;
    if (!list) return;

    if (items !== shown.items && sort === shown.sort && shown.scrollTop > 0) {
      const present = new Set(items.map((item) => item.id));
      const index = shown.items.findIndex((item, i) =>
        shown.rows[i]!.offset + shown.rows[i]!.height > shown.scrollTop && present.has(item.id));
      heldRef.current = index < 0 ? null : { id: shown.items[index]!.id, top: shown.rows[index]!.offset - shown.scrollTop };
    }
    const held = heldRef.current;
    if (!held) return;

    const listTop = list.getBoundingClientRect().top;
    const card = list.querySelector(`.item-row[data-item-id="${CSS.escape(held.id)}"]`);
    if (card) {
      heldRef.current = null;
      scrollListBy(card.getBoundingClientRect().top - (pageScroll ? 0 : listTop) - held.top);
      return;
    }
    // Not drawn here: go to its estimated place, which draws it, then correct.
    const index = items.findIndex((item) => item.id === held.id);
    if (index < 0) heldRef.current = null;
    else scrollListBy(rows[index]!.offset - held.top - (pageScroll ? -listTop : list.scrollTop));
  });
}

// Memoized: scrolling renders the list on every scroll event, and drawing the cards
// already there again is what makes a fast fling outrun the list.
const ItemRow = memo(function ItemRow({ item, position, count, selected, accentColor, sourceKind, related, lens, isDetailOverlay, onSelect }: {
  item: ItemDTO;
  position: number;
  count: number;
  selected: boolean;
  accentColor: string | null;
  sourceKind: string | undefined;
  related: RelationCount | null;
  lens?: ItemRouteFields;
  isDetailOverlay: boolean;
  onSelect: (item: ItemDTO) => void;
}) {
  const threadLabel = reviewThreadsLabel(item.review_threads);
  const labels = item.labels.slice(0, 4);
  const hiddenLabelCount = item.labels.length - labels.length;
  const hasMetrics = itemMetricEntries(item, related).length > 0;
  const hasActivityMeta = Boolean(item.author || hasMetrics);
  const hasTimes = Boolean(item.updated_at || item.created_at);
  const hasSignals = Boolean(item.review_state || item.ci_state || item.merge_state || threadLabel);
  const selectFromKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onSelect(item);
  };
  return (
    <article
      className={`item-row${accentColor ? " item-row-accent" : ""}${selected ? " item-row-selected" : ""}`}
      role="listitem"
      aria-posinset={position}
      aria-setsize={count}
      data-item-id={item.id}
      tabIndex={0}
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(item)}
      onKeyDown={selectFromKey}
      style={accentColor ? ({ "--repo-color": accentColor } as CSSProperties) : undefined}
    >
      <div className="item-row-kind" title={itemKindLabel(item.kind)}>
        <ItemKindIcon kind={item.kind} />
      </div>
      <div className="item-row-main">
        <div className="item-row-head">
          <Badge text={item.state} kind={item.state} />
          {item.is_draft ? <Badge text="draft" kind="draft" /> : null}
          {related && related.total > 0 ? (
            <a className="item-row-graph" href={graphFocusHref(item, lens)} title="Focus this item in Graph" aria-label="Focus in Graph" onClick={stopRowSelection}>
              <GraphIcon />
            </a>
          ) : null}
          <span className="item-row-title-break" aria-hidden="true" />
          {isDetailOverlay ? (
            <>
              <button type="button" className="item-row-title item-row-title-select" onClick={event => { event.stopPropagation(); onSelect(item); }}>
                {item.title ?? "(untitled)"}
              </button>
              {item.url ? <ExternalLink className="item-row-provider" href={item.url} aria-label={`Open ${item.title ?? "item"} on provider`}>↗</ExternalLink> : null}
            </>
          ) : item.url ? (
            <ExternalLink className="item-row-title" href={item.url} target="_blank" rel="noopener noreferrer">
              {item.title ?? "(untitled)"}
            </ExternalLink>
          ) : (
            <span className="item-row-title item-row-title-text">{item.title ?? "(untitled)"}</span>
          )}
        </div>
        <div className="item-row-meta">
          <SourceRepo sourceId={item.source_id} kind={sourceKind} repo={item.project_path} />
          {item.iid != null ? <EntityLink sourceId={item.source_id} entity={{ kind: item.kind === "issue" ? "issue" : "change_request", url: item.url, projectPath: item.project_path, iid: item.iid }}>#{item.iid}</EntityLink> : null}
        </div>
        {hasActivityMeta ? (
          <div className="item-row-meta item-row-activity">
            {item.author ? <ActorLink sourceId={item.source_id} name={item.author} username>@{item.author}</ActorLink> : null}
            <ItemMetricStrip item={item} related={related} />
          </div>
        ) : null}
        {hasTimes ? (
          <div className="item-row-times muted">
            {item.updated_at ? <time title={item.updated_at}>updated {relativeTime(item.updated_at)}</time> : null}
            {item.created_at && item.updated_at ? <span className="sep">·</span> : null}
            {item.created_at ? <time title={item.created_at}>created {relativeTime(item.created_at)}</time> : null}
          </div>
        ) : null}
        {hasSignals ? (
          <div className="item-row-signals">
            {item.review_state ? <Badge text={`review: ${item.review_state}`} kind={`review-${item.review_state}`} /> : null}
            {item.ci_state ? <Badge text={`ci: ${item.ci_state}`} kind={`ci-${item.ci_state}`} /> : null}
            {item.merge_state ? <Badge text={`merge: ${item.merge_state}`} kind={`merge-${item.merge_state}`} /> : null}
            {threadLabel ? <Badge text={`threads: ${threadLabel}`} kind={item.review_threads!.open > 0 ? "status-error" : "status-ok"} /> : null}
          </div>
        ) : null}
        {(labels.length > 0 || hiddenLabelCount > 0) ? (
          <div className="item-row-labels">
            {labels.map((label) => (
              <LabelChip key={label.name} label={label} sourceId={item.source_id} projectPath={item.project_path} />
            ))}
            {hiddenLabelCount > 0 ? <span className="item-row-chip">+{hiddenLabelCount} labels</span> : null}
          </div>
        ) : null}
      </div>
    </article>
  );
});

// Owns the scroll position, so a scroll does not render the page's detail pane.
function ItemsList({ items, selectedId, sort, sourceKind, colorOf, relationCounts, lens, isDetailOverlay, onSelect }: {
  items: ItemDTO[];
  selectedId: string | null;
  sort: ItemSort;
  sourceKind: ReadonlyMap<string, string>;
  colorOf: ColorOf;
  relationCounts: ReadonlyMap<string, RelationCount>;
  lens?: ItemRouteFields;
  isDetailOverlay: boolean;
  onSelect: (item: ItemDTO) => void;
}) {
  // Only the cards near the viewport are rendered. Below the split breakpoint the
  // stylesheet drops the list's own scroller and the page scrolls instead. A
  // refresh or a filter change keeps the reader's position.
  const { listRef, scrollTop, viewportHeight, handleScroll, scrollListBy } = useListViewport<HTMLDivElement>({
    defaultViewportPx: COMMIT_DEFAULT_VIEWPORT_PX,
    resetKey: null,
    pageScroll: isDetailOverlay,
  });
  const { measuredHeights, observeRows } = useItemRowHeights(listRef);
  const layout = useMemo(() => buildItemRows(items, measuredHeights), [items, measuredHeights]);
  const virtual = useMemo(
    () => commitVirtualRange({ ...layout, scrollTop, viewportHeight }),
    [layout, scrollTop, viewportHeight],
  );
  const visibleItems = useMemo(() => items.slice(virtual.start, virtual.end), [items, virtual.start, virtual.end]);
  useLayoutEffect(observeRows, [observeRows, visibleItems]);
  useKeepReadingPosition({ listRef, items, sort, rows: layout.rows, scrollTop, pageScroll: isDetailOverlay, scrollListBy });
  const heightBefore = layout.rows[virtual.start]?.offset ?? 0;
  const heightAfter = layout.totalHeightPx - (layout.rows[virtual.end]?.offset ?? layout.totalHeightPx);
  const scrollbarPx = useScrollbarGutter(listRef, []);
  return (
    <div
      ref={listRef}
      className="items-list"
      role="list"
      aria-label="Items"
      onScroll={handleScroll}
      // See --list-scrollbar in styles.css: without it the detail pane
      // beside this list sits 29px away while the rest of the page uses 12.
      style={{ "--list-scrollbar": `${scrollbarPx}px` } as CSSProperties}
    >
      {/* The spacers stand in for the cards that are not rendered. The rows
          stay in normal flow so the browser's scroll anchoring holds the
          reader's place when a card turns out taller than its estimate. */}
      {heightBefore > 0 ? <div className="items-list-spacer" aria-hidden="true" style={{ height: heightBefore }} /> : null}
      <div className="items-list-drawn" role="presentation">
        {visibleItems.map((item, visibleIndex) => (
          <ItemRow
            key={item.id}
            item={item}
            position={virtual.start + visibleIndex + 1}
            count={items.length}
            selected={item.id === selectedId}
            accentColor={colorOf(item.source_id, item.project_path)}
            sourceKind={sourceKind.get(item.source_id)}
            related={relationCounts.get(item.id) ?? null}
            lens={lens}
            isDetailOverlay={isDetailOverlay}
            onSelect={onSelect}
          />
        ))}
      </div>
      {heightAfter > 0 ? <div className="items-list-spacer" aria-hidden="true" style={{ height: heightAfter - ITEM_ROW_GAP_PX }} /> : null}
    </div>
  );
}

export function ItemsPage({
  items,
  windowTotal,
  totalItems,
  range,
  sourceKind,
  colorOf,
  relationCounts,
  lens,
  sort,
  onSortChange,
  detailRouteOpen,
  onOpenDetailRoute,
  onCloseDetailRoute,
  onClearDetailRoute,
  emptyState,
}: {
  items: ItemDTO[];
  windowTotal: number;
  totalItems: number;
  range: TimeRange;
  sourceKind: ReadonlyMap<string, string>;
  colorOf: ColorOf;
  relationCounts: ReadonlyMap<string, RelationCount>;
  lens?: ItemRouteFields;
  sort: ItemSort;
  onSortChange: (sort: ItemSort) => void;
  detailRouteOpen: boolean;
  onOpenDetailRoute: () => void;
  onCloseDetailRoute: () => void;
  onClearDetailRoute: () => void;
  emptyState?: ReactNode;
}) {
  const countLabel = items.length === windowTotal ? `${items.length} in range` : `${items.length} of ${windowTotal}`;
  const summaryLabel = `${windowTotal} window / ${totalItems} total · ${range.from} to ${range.to}`;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailMotion, setDetailMotion] = useState<ItemDetailMotion>("neutral");
  const isDetailOverlay = useMediaQuery(DETAIL_OVERLAY_QUERY);
  const detailOpen = isDetailOverlay && detailRouteOpen;
  const selectedItem = useMemo(() => {
    if (items.length === 0) return null;
    return items.find((item) => item.id === selectedId) ?? items[0]!;
  }, [items, selectedId]);
  const selectedIndex = useMemo(() => {
    if (!selectedItem) return -1;
    return items.findIndex((item) => item.id === selectedItem.id);
  }, [items, selectedItem]);
  const detailScrollRef = useDetailScrollReset<HTMLElement>(selectedItem?.id ?? null);
  const detailNav = useMemo(() => detailNavigation(items, selectedIndex), [items, selectedIndex]);
  const { paneRef: splitPaneRef, paneHeightStyle } = useContentPaneHeight<HTMLDivElement>([
    items.length,
    selectedItem?.id ?? null,
  ]);

  useEffect(() => {
    if (items.length === 0) {
      setSelectedId(null);
      setDetailMotion("neutral");
      if (detailRouteOpen) onClearDetailRoute();
      return;
    }
    setSelectedId((current) => (current && items.some((item) => item.id === current) ? current : items[0]!.id));
  }, [items, detailRouteOpen, onClearDetailRoute]);

  useEffect(() => {
    if (!isDetailOverlay && detailRouteOpen) onClearDetailRoute();
  }, [detailRouteOpen, isDetailOverlay, onClearDetailRoute]);

  const selectItem = useCallback((item: ItemDTO, motion: ItemDetailMotion = "neutral") => {
    setDetailMotion(motion);
    setSelectedId(item.id);
    if (isDetailOverlay && !detailRouteOpen) onOpenDetailRoute();
  }, [detailRouteOpen, isDetailOverlay, onOpenDetailRoute]);

  const navigateDetail = useCallback((move: ItemDetailMove) => {
    const target = move === "previous" ? detailNav.previous : detailNav.next;
    if (!target) return;
    selectItem(target, move);
  }, [detailNav.next, detailNav.previous, selectItem]);

  const closeDetail = () => {
    if (detailRouteOpen) onCloseDetailRoute();
  };

  const { handleDetailTouchStart, handleDetailTouchEnd, handleDetailTouchCancel } = useDetailSwipe(selectedItem?.id ?? null, navigateDetail);

  return (
    <section className="items-page">
      <div className="items-head">
        <h2>Items</h2>
        <span className="count">{countLabel}</span>
        <span className="muted">{summaryLabel}</span>
        <div className="items-sort toggle-group" role="group" aria-label="Sort items">
          <span className="toggle-label">Sort</span>
          <button
            type="button"
            className={`toggle${sort === "recent" ? " toggle-on" : ""}`}
            aria-pressed={sort === "recent"}
            onClick={() => onSortChange("recent")}
            title="Newest updated item first"
          >
            Recent
          </button>
          <button
            type="button"
            className={`toggle${sort === "open" ? " toggle-on" : ""}`}
            aria-pressed={sort === "open"}
            onClick={() => onSortChange("open")}
            title="Open items first, then newest updated"
          >
            Open
          </button>
        </div>
      </div>
      {items.length === 0 ? (
        emptyState ?? <p className="empty">No items.</p>
      ) : (
        <div className="items-split" ref={splitPaneRef} data-detail-open={detailOpen ? "true" : "false"} style={paneHeightStyle}>
          <ItemsList
            items={items}
            selectedId={selectedItem?.id ?? null}
            sort={sort}
            sourceKind={sourceKind}
            colorOf={colorOf}
            relationCounts={relationCounts}
            lens={lens}
            isDetailOverlay={isDetailOverlay}
            onSelect={selectItem}
          />
          {selectedItem ? (
            <ItemDetail
              item={selectedItem}
              accentColor={colorOf(selectedItem.source_id, selectedItem.project_path)}
              sourceKind={sourceKind}
              relationCounts={relationCounts}
              lens={lens}
              motion={detailMotion}
              onClose={closeDetail}
              onTouchStart={handleDetailTouchStart}
              onTouchEnd={handleDetailTouchEnd}
              onTouchCancel={handleDetailTouchCancel}
              scrollRootRef={detailScrollRef}
            >
              <DetailNav noun="item" label="Item navigation" chronological
                position={detailNav.position}
                total={detailNav.total}
                canPrevious={detailNav.previous !== null}
                canNext={detailNav.next !== null}
                onNavigate={navigateDetail}
              />
            </ItemDetail>
          ) : null}
        </div>
      )}
    </section>
  );
}
