import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual';
import type { DesktopWindowProps } from './desktop-transcript-window';

export type { DesktopWindowBindings } from './desktop-transcript-window';

const estimateSize = () => 96;
const rowStyle: React.CSSProperties = {
  contentVisibility: 'auto', contain: 'layout style paint', containIntrinsicBlockSize: 'auto 96px',
};

export function DesktopTranscriptWindow({ ids, bindings, render }: DesktopWindowProps) {
  const list = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const windowed = ids.length > 400;
  const getItemKey = useCallback((index: number) => ids[index]!, [ids]);
  const selecting = windowed && anchor !== null && focus !== null;
  const positions = useMemo(() => selecting ? new Map(ids.map((id, index) => [id, index])) : null, [selecting, ids]);
  const selection = useMemo(() => {
    if (!positions || anchor === null || focus === null) return null;
    const a = positions.get(anchor);
    const b = positions.get(focus);
    return a !== undefined && b !== undefined ? { a, b } : null;
  }, [positions, anchor, focus]);
  const rangeExtractor = useCallback((range: Range) => {
    const visible = defaultRangeExtractor(range);
    if (!selection) return visible;
    const { a, b } = selection;
    const start = Math.min(visible[0]!, a, b);
    const end = Math.max(visible.at(-1)!, a, b);
    return Array.from({ length: end - start + 1 }, (_, index) => start + index);
  }, [selection]);
  const getViewport = useCallback(() => bindings.viewport.current ??
    list.current?.closest<HTMLElement>('[data-desktop-transcript]') ?? null, [bindings]);
  const [margin, setMargin] = useState(0);
  useLayoutEffect(() => {
    const node = list.current;
    const viewport = getViewport();
    if (!windowed || !node || !viewport) return;
    const measure = () => setMargin(node.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    if (node.parentElement) observer.observe(node.parentElement);
    return () => observer.disconnect();
  }, [getViewport, windowed]);
  const virtual = useVirtualizer({
    count: ids.length, enabled: windowed, getItemKey, estimateSize, overscan: 16, rangeExtractor,
    getScrollElement: getViewport, scrollMargin: margin,
  });
  const visible = virtual.getVirtualItems();
  useLayoutEffect(() => {
    const root = list.current;
    if (!root) return;
    const document = root.ownerDocument;
    const rowId = (node?: Node | null) => {
      if (!node || !root.contains(node)) return null;
      const element = node.nodeType === 1 ? node as Element : node.parentElement;
      return element?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId ?? null;
    };
    const changed = () => {
      const selection = document.getSelection();
      setAnchor(selection?.isCollapsed ? null : rowId(selection?.anchorNode));
      setFocus(selection?.isCollapsed ? null : rowId(selection?.focusNode));
    };
    document.addEventListener('selectionchange', changed);
    return () => document.removeEventListener('selectionchange', changed);
  }, []);
  useLayoutEffect(() => {
    if (!windowed) return;
    bindings.reveal.current = (index, align) => virtual.scrollToIndex(index, { align: align === 'top' ? 'start' : 'center' });
    return () => { bindings.reveal.current = null; };
  }, [bindings, virtual, windowed]);
  const sliding = windowed && (visible.length > 0 || !selection);
  return <div ref={list} style={{ flexShrink: 0 }}>
    {sliding && <div aria-hidden style={{ height: visible.length ? visible[0]!.start - margin : 0 }} />}
    {sliding ? visible.map(item => <div key={item.key} ref={virtual.measureElement} data-index={item.index} style={rowStyle}>
      {render(ids[item.index]!)}
    </div>) : ids.map(id => <div key={id} style={rowStyle}>{render(id)}</div>)}
    {sliding && <div aria-hidden style={{ height: virtual.getTotalSize() - (visible.length ? visible.at(-1)!.end - margin : 0) }} />}
  </div>;
}
