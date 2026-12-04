import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { adjustDesktopScrollForHeaderResize, desktopTranscriptList } from './transcript-scroll-adapters';
import { elementScroll, useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual';
import type { DesktopWindowProps } from './desktop-transcript-window';
export type { DesktopWindowBindings } from './desktop-transcript-window';

const estimateSize = () => 96;

// A row wholly above the viewport that changes height moves the scroll offset
// with it, also while the reader scrolls up (the library default skips that
// case). A first measurement corrects an estimate, so a row spanning the top
// edge is corrected too; a row growing across the edge grows below the reader.
function keepRowsAbove(regrouped: { current: string | null }) {
  return (item: VirtualItem, _delta: number, instance: Virtualizer<HTMLElement, Element>) => {
    // The previous oldest row loses its date line and byline once older rows
    // land above it, so its size changes at its top: keep its text in place.
    if (item.key === regrouped.current) {
      regrouped.current = null;
      return true;
    }
    const top = instance.scrollOffset ?? 0;
    return item.start < top && (item.end <= top || !instance.itemSizeCache.has(item.key));
  };
}

/** @public Metro selects this implementation for the web transcript. */
export function DesktopTranscriptWindow({ ids, bindings, before, after, onLayout, render }: DesktopWindowProps) {
  const node = useRef<HTMLDivElement>(null);
  const beforeNode = useRef<HTMLDivElement>(null);
  const afterNode = useRef<HTMLDivElement>(null);
  const beforeHeight = useRef<number | null>(null);
  const lastScrollTop = useRef(0);
  const [scrollMargin, setScrollMargin] = useState(0);
  const getScrollElement = useCallback(() => node.current?.closest<HTMLElement>('[data-desktop-transcript]') ?? null, []);
  const getItemKey = useCallback((index: number) => ids[index]!, [ids]);
  const { list, onOpen, onVisible, onSize, onProgrammaticScroll } = bindings;
  const scrollToFn = useCallback((
    offset: number,
    options: { adjustments?: number; behavior?: 'auto' | 'smooth' | 'instant' },
    instance: Virtualizer<HTMLElement, Element>,
  ) => {
    const target = Math.max(0, offset + (options.adjustments ?? 0));
    lastScrollTop.current = target;
    onProgrammaticScroll?.(target);
    elementScroll(offset, options, instance);
  }, [onProgrammaticScroll]);
  const virtual = useVirtualizer({
    count: ids.length, getScrollElement, getItemKey, estimateSize, overscan: 16, scrollMargin, scrollToFn,
    initialOffset: instance => instance.getTotalSize() + instance.options.scrollMargin,
    directDomUpdates: true, directDomUpdatesMode: 'position',
    anchorTo: 'end', followOnAppend: true, scrollEndThreshold: bindings.tailPinThreshold,
  });
  const oldest = useRef<string | undefined>(undefined);
  const regrouped = useRef<string | null>(null);
  if (ids[0] !== oldest.current) {
    regrouped.current = oldest.current !== undefined && ids.includes(oldest.current) ? oldest.current : null;
    oldest.current = ids[0];
  }
  virtual.shouldAdjustScrollPositionOnItemSizeChange = useMemo(() => keepRowsAbove(regrouped), []);
  useLayoutEffect(() => {
    // Its new size is measured before the next paint; later changes are ordinary.
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => { regrouped.current = null; }); });
    return () => cancelAnimationFrame(frame);
  }, [ids]);
  const setContainer = useCallback((element: HTMLDivElement | null) => {
    node.current = element;
    virtual.containerRef(element);
  }, [virtual]);
  const syncScrollMargin = useCallback(() => {
    const el = node.current;
    const scroller = el?.closest<HTMLElement>('[data-desktop-transcript]') ?? null;
    let next = beforeNode.current?.offsetHeight ?? 0;
    if (el && scroller && scroller.scrollHeight > scroller.clientHeight) {
      next = Math.max(0, Math.round(el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop));
    }
    setScrollMargin(prev => prev === next ? prev : next);
  }, []);
  const syncBeforeHeight = useCallback(() => {
    const beforeEl = beforeNode.current;
    const next = beforeEl?.offsetHeight ?? 0;
    const prev = beforeHeight.current;
    beforeHeight.current = next;
    let needsSize = false;
    if (prev !== null && next !== prev) {
      const scroller = getScrollElement();
      const adjusted = adjustDesktopScrollForHeaderResize(scroller, virtual, next - prev, lastScrollTop.current, onProgrammaticScroll);
      if (scroller) lastScrollTop.current = scroller.scrollTop;
      if (!adjusted) needsSize = true;
    }
    syncScrollMargin();
    return needsSize;
  }, [getScrollElement, virtual, onProgrammaticScroll, syncScrollMargin]);
  useLayoutEffect(() => {
    if (syncBeforeHeight()) onSize();
  }, [syncBeforeHeight, onSize, before, ids.length, virtual.scrollRect?.height]);
  useLayoutEffect(() => {
    const scroller = getScrollElement();
    if (!scroller) return;
    lastScrollTop.current = scroller.scrollTop;
    const rememberScroll = () => {
      if ((beforeNode.current?.offsetHeight ?? 0) === beforeHeight.current) {
        lastScrollTop.current = scroller.scrollTop;
      }
    };
    scroller.addEventListener('scroll', rememberScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', rememberScroll);
  }, [getScrollElement]);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const beforeEl = beforeNode.current;
    const afterEl = afterNode.current;
    if (!beforeEl && !afterEl) return;
    const observer = new ResizeObserver(entries => {
      let afterChanged = false;
      for (const entry of entries) {
        if (entry.target === beforeEl) {
          if (syncBeforeHeight()) afterChanged = true;
        } else if (entry.target === afterEl) {
          afterChanged = true;
        }
      }
      if (afterChanged) onSize();
    });
    if (beforeEl) observer.observe(beforeEl);
    if (afterEl) observer.observe(afterEl);
    return () => observer.disconnect();
  }, [syncBeforeHeight, onSize, Boolean(after)]);
  useLayoutEffect(() => {
    list.current = desktopTranscriptList(virtual);
    onOpen();
    return () => { list.current = null; };
  }, [list, virtual, onOpen]);
  const items = virtual.getVirtualItems();
  const start = virtual.range?.startIndex;
  const end = virtual.range?.endIndex;
  useLayoutEffect(() => {
    if (start !== undefined && end !== undefined) onVisible(ids.slice(start, end + 1));
  }, [ids, start, end, onVisible]);
  const lastId = ids.length ? ids[ids.length - 1] : undefined;
  const prevLastId = useRef<string | undefined>(lastId);
  const height = virtual.getTotalSize();
  const laidOut = Boolean(ids.length && start !== undefined);
  useLayoutEffect(() => {
    const tailChanged = prevLastId.current !== lastId;
    prevLastId.current = lastId;
    onSize(tailChanged);
    if (laidOut) onLayout?.();
  }, [onSize, onLayout, laidOut, height, virtual.scrollRect?.height, scrollMargin, ids.length, lastId]);
  return <>
    <div ref={beforeNode} className="desktop-transcript-slot">{before}</div>
    <div ref={setContainer} className="desktop-transcript-window">
      {items.map(item =>
        <div key={item.key} ref={virtual.measureElement} data-index={item.index}>
          {render(ids[item.index]!)}
        </div>)}
    </div>
    {after ? <div ref={afterNode} className="desktop-transcript-slot">{after}</div> : null}
  </>;
}
