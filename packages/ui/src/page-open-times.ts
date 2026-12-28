// How long the first opening of each page took, for Diagnostics (#977). The load
// times alone do not say when the reader saw rows: a request can start before the
// page is opened, and drawing comes after it.
import { useCallback, useLayoutEffect, useRef } from "react";
import type { ContractEnvelope } from "@symphony-board/contract";
import type { ContractLoadMetadata } from "./contract.ts";

export interface PageOpenTime {
  // From opening the page until its content was on screen.
  openMs: number;
  // The part of openMs after both the page was open and its data was loaded.
  drawMs: number;
  // The load that brought the data. Null when it came from the cold-start cache.
  load: ContractLoadMetadata | null;
}

export type PageOpenTimes = ReadonlyMap<string, PageOpenTime>;

export function usePageOpenTimes(page: string, env: ContractEnvelope | null, load: ContractLoadMetadata | null): { times: PageOpenTimes; onPageDrawn: () => void } {
  const times = useRef(new Map<string, PageOpenTime>());
  const opened = useRef({ page: "", at: 0 });
  const data = useRef<{ env: ContractEnvelope | null; at: number }>({ env: null, at: 0 });
  const loadRef = useRef(load);
  loadRef.current = load;
  if (opened.current.page !== page) opened.current = { page, at: performance.now() };
  if (data.current.env !== env) data.current = { env, at: performance.now() };
  const onPageDrawn = useCallback(() => {
    const { page: drawnPage, at } = opened.current;
    if (times.current.has(drawnPage)) return;
    const now = performance.now();
    times.current.set(drawnPage, { openMs: now - at, drawMs: now - Math.max(at, data.current.at), load: loadRef.current });
  }, []);
  return { times: times.current, onPageDrawn };
}

// Rendered beside a page's content: reports once the frame with that content was drawn.
export function PageDrawn({ page, onDrawn }: { page: string; onDrawn: () => void }): null {
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => { timer = setTimeout(onDrawn); });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [page, onDrawn]);
  return null;
}
