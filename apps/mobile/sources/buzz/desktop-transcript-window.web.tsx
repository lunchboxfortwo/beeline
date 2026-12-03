import { useCallback, useLayoutEffect, useRef } from 'react';
import { desktopTranscriptList } from './transcript-scroll-adapters';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { DesktopWindowProps } from './desktop-transcript-window';
export type { DesktopWindowBindings } from './desktop-transcript-window';

const estimateSize = (index: number) => index === 0 ? 16 : 96;

/** @public Metro selects this implementation for the web transcript. */
export function DesktopTranscriptWindow({ ids, bindings, before, after, onLayout, render }: DesktopWindowProps) {
  const node = useRef<HTMLDivElement>(null);
  const getScrollElement = useCallback(() => node.current?.closest<HTMLElement>('[data-desktop-transcript]') ?? null, []);
  const getItemKey = useCallback((index: number) => index === 0 ? 0 : ids[index - 1]!, [ids]);
  const virtual = useVirtualizer({
    count: ids.length + 1, getScrollElement, getItemKey, estimateSize, overscan: 16,
    initialOffset: instance => instance.getTotalSize(), directDomUpdates: true, directDomUpdatesMode: 'position',
    anchorTo: 'end', followOnAppend: true, scrollEndThreshold: bindings.tailPinThreshold,
  });
  const setContainer = useCallback((element: HTMLDivElement | null) => {
    node.current = element;
    virtual.containerRef(element);
  }, [virtual]);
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
    if (start !== undefined && end !== undefined) onVisible(ids.slice(Math.max(0, start - 1), end));
  }, [ids, start, end, onVisible]);
  const height = virtual.getTotalSize();
  const laidOut = Boolean(ids.length && start !== undefined);
  useLayoutEffect(() => {
    onSize();
    if (laidOut) onLayout?.();
  }, [onSize, onLayout, laidOut, height, virtual.scrollRect?.height]);
  return <div ref={setContainer} className="desktop-transcript-window">
    {items.map(item =>
      <div key={item.key} ref={virtual.measureElement} data-index={item.index}>
        {item.index === 0 ? before : render(ids[item.index - 1]!)}
        {item.index === ids.length && after}
      </div>)}
  </div>;
}
