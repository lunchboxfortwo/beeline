import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { desktopTranscriptList } from './transcript-scroll-adapters';
import { elementScroll, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import type { DesktopWindowProps } from './desktop-transcript-window';
export type { DesktopWindowBindings } from './desktop-transcript-window';

const estimateSize = () => 96;

/** @public Metro selects this implementation for the web transcript. */
export function DesktopTranscriptWindow({ ids, bindings, before, after, onLayout, render }: DesktopWindowProps) {
  const node = useRef<HTMLDivElement>(null);
  const beforeNode = useRef<HTMLDivElement>(null);
  const afterNode = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const getScrollElement = useCallback(() => node.current?.closest<HTMLElement>('[data-desktop-transcript]') ?? null, []);
  const getItemKey = useCallback((index: number) => ids[index]!, [ids]);
  const { list, onOpen, onVisible, onSize, onProgrammaticScroll } = bindings;
  const scrollToFn = useCallback((
    offset: number,
    options: { adjustments?: number; behavior?: 'auto' | 'smooth' | 'instant' },
    instance: Virtualizer<HTMLElement, Element>,
  ) => {
    onProgrammaticScroll?.(Math.max(0, offset + (options.adjustments ?? 0)));
    elementScroll(offset, options, instance);
  }, [onProgrammaticScroll]);
  const virtual = useVirtualizer({
    count: ids.length, getScrollElement, getItemKey, estimateSize, overscan: 16, scrollMargin, scrollToFn,
    initialOffset: instance => instance.getTotalSize() + instance.options.scrollMargin,
    directDomUpdates: true, directDomUpdatesMode: 'position',
    anchorTo: 'end', followOnAppend: true, scrollEndThreshold: bindings.tailPinThreshold,
  });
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
  useLayoutEffect(() => {
    syncScrollMargin();
  }, [syncScrollMargin, before, ids.length, virtual.scrollRect?.height]);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const beforeEl = beforeNode.current;
    const afterEl = afterNode.current;
    if (!beforeEl && !afterEl) return;
    const observer = new ResizeObserver(() => {
      syncScrollMargin();
      onSize();
    });
    if (beforeEl) observer.observe(beforeEl);
    if (afterEl) observer.observe(afterEl);
    return () => observer.disconnect();
  }, [syncScrollMargin, onSize, Boolean(before), Boolean(after)]);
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
    {before ? <div ref={beforeNode} className="desktop-transcript-slot">{before}</div> : null}
    <div ref={setContainer} className="desktop-transcript-window">
      {items.map(item =>
        <div key={item.key} ref={virtual.measureElement} data-index={item.index}>
          {render(ids[item.index]!)}
        </div>)}
    </div>
    {after ? <div ref={afterNode} className="desktop-transcript-slot">{after}</div> : null}
  </>;
}
