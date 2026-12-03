import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { desktopTranscriptList } from './transcript-scroll-adapters';
import { useVirtualizer, type VirtualItem, type Virtualizer } from '@tanstack/react-virtual';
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
const HEAD_STYLE = { position: 'absolute', top: 0, width: '100%' } as const;

/** @public Metro selects this implementation for the web transcript. */
export function DesktopTranscriptWindow({ ids, bindings, before, after, onLayout, render }: DesktopWindowProps) {
  const node = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLDivElement>(null);
  // The lead block sits in the padding above the rows rather than being a row.
  // When older messages are prepended, the virtualizer keeps the row at the
  // top of the viewport in place; a lead-block row there never moves, so the
  // reader was left at the top of the new page instead of where they were.
  const [headHeight, setHeadHeight] = useState(0);
  const getScrollElement = useCallback(() => node.current?.closest<HTMLElement>('[data-desktop-transcript]') ?? null, []);
  const getItemKey = useCallback((index: number) => ids[index]!, [ids]);
  const virtual = useVirtualizer({
    count: ids.length, getScrollElement, getItemKey, estimateSize, overscan: 16, paddingStart: headHeight,
    initialOffset: instance => instance.getTotalSize(), directDomUpdates: true, directDomUpdatesMode: 'position',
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
  useLayoutEffect(() => {
    const element = head.current;
    if (!element) return;
    let height = element.offsetHeight;
    setHeadHeight(height);
    const observer = new ResizeObserver(() => {
      const next = element.offsetHeight;
      const delta = next - height;
      if (!delta) return;
      const scroller = getScrollElement();
      // A lead block wholly above the viewport must not move the rows the reader sees.
      const above = scroller && element.getBoundingClientRect().top + height <= scroller.getBoundingClientRect().top;
      height = next;
      flushSync(() => setHeadHeight(next));
      if (!scroller || !above) return;
      scroller.scrollTop += delta;
      // Row measurements later in this frame correct from the tracked offset,
      // so it has to include this write before its scroll event arrives.
      virtual.scrollOffset = scroller.scrollTop;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [getScrollElement, virtual]);
  const { list, onOpen, onVisible, onSize } = bindings;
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
  const height = virtual.getTotalSize();
  const laidOut = Boolean(ids.length && start !== undefined);
  useLayoutEffect(() => {
    onSize();
    if (laidOut) onLayout?.();
  }, [onSize, onLayout, laidOut, height, virtual.scrollRect?.height]);
  return <div ref={setContainer} className="desktop-transcript-window">
    <div ref={head} style={HEAD_STYLE}>{before}</div>
    {items.map(item =>
      <div key={item.key} ref={virtual.measureElement} data-index={item.index}>
        {render(ids[item.index]!)}
        {item.index === ids.length - 1 && after}
      </div>)}
  </div>;
}
