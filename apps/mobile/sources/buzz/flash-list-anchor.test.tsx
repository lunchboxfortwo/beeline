import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
// @ts-expect-error The patched controller ships without declarations for this deep path.
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';

vi.mock('react-native', () => ({ I18nManager: { isRTL: false }, Platform: { OS: 'android' } }));

type Row = { key: string; y: number; height: number };

// The smallest list manager the patched offset correction reads.
function fakeList(leading: Map<string, number>) {
  let rows: Row[] = [];
  const manager = {
    props: { horizontal: false, data: [] as Row[], maintainVisibleContentPosition: { getItemLeadingOffset: (key: string) => leading.get(key) } },
    ignoreScrollEvents: false,
    animationOptimizationsEnabled: false,
    offsetCorrectionAnchorHeldUntil: 0,
    getIsFirstLayoutComplete: () => true,
    hasStableDataKeys: () => true,
    shouldMaintainVisibleContentPosition: () => true,
    getDataLength: () => rows.length,
    getDataKey: (index: number) => rows[index]!.key,
    getLayout: (index: number) => ({ x: 0, y: rows[index]!.y, width: 400, height: rows[index]!.height }),
    getEngagedIndices: () => ({ findValue: (match: (index: number) => boolean) => rows.findIndex((_, index) => match(index)) }),
    computeVisibleIndices: () => ({ startIndex: rows.findIndex(row => row.key === 'oldest'), endIndex: rows.findIndex(row => row.key === 'oldest') }),
    getAbsoluteLastScrollOffset: () => 0,
    updateScrollOffset: () => undefined,
  };
  return { manager, setRows(next: Row[]) { rows = next; manager.props.data = next; } };
}

it('holds the text of a screen-filling oldest message when its byline goes and content below it grows', () => {
  const leading = new Map([['oldest', 120]]);
  const { manager, setRows } = fakeList(leading);
  const scrollTo = vi.fn();
  let controller: { applyOffsetCorrection(): void } | undefined;
  function Host() {
    controller = useRecyclerViewController(manager, { current: null }, { current: { scrollTo } }, { current: null });
    return null;
  }
  act(() => { create(<Host />); });
  setRows([{ key: 'oldest', y: 0, height: 2000 }, { key: 'next', y: 2000, height: 100 }]);
  act(() => controller!.applyOffsetCorrection());
  // Three older rows land above (300 px). The oldest row loses its 100 px date
  // line and byline above its text and, in the same pass, grows 120 px below it.
  leading.set('oldest', 20);
  setRows([
    { key: 'older-1', y: 0, height: 100 }, { key: 'older-2', y: 100, height: 100 }, { key: 'older-3', y: 200, height: 100 },
    { key: 'oldest', y: 300, height: 2020 }, { key: 'next', y: 2320, height: 100 },
  ]);
  act(() => controller!.applyOffsetCorrection());
  // The text moved down by 300 - 100: the scroll follows exactly that, not the growth.
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 200, animated: false });
});
