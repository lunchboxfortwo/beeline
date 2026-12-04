import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { TranscriptRowCellProvider, transcriptRowLeadingOffset, useTranscriptRowCell, useTranscriptRowLeadingRef } from './transcript-row-lead';

vi.mock('react-native', () => ({ I18nManager: { isRTL: false }, Platform: { OS: 'android' } }));

type Row = { key: string; y: number; height: number };

// The smallest list manager the patched offset correction reads; offsets come
// from the production row measurement.
function fakeList() {
  let rows: Row[] = [];
  const manager = {
    props: { horizontal: false, data: [] as Row[], maintainVisibleContentPosition: { getItemLeadingOffset: transcriptRowLeadingOffset } },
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

// Host elements stand in for the native cell and text views.
const CellView = 'cell-view' as unknown as React.ComponentType<{ ref?: unknown; children?: React.ReactNode }>;
const BodyView = 'body-view' as unknown as React.ComponentType<{ ref?: unknown; byline: boolean }>;

// A cell as `TranscriptCell` builds it, with the text view as `TranscriptLine` holds it.
function Cell({ byline }: { byline: boolean }) {
  const cell = useTranscriptRowCell('oldest');
  return <TranscriptRowCellProvider value={cell}>
    <CellView ref={cell.setCell}>
      <Body byline={byline} />
    </CellView>
  </TranscriptRowCellProvider>;
}
function Body({ byline }: { byline: boolean }) {
  const leading = useTranscriptRowLeadingRef(byline);
  return <BodyView ref={leading} byline={byline} />;
}

it('holds the text of a freshly mounted screen-filling oldest message through its regrouping and growth below it', () => {
  // Native stand-ins: the text starts 120 px down under a date line and byline, 20 px without them.
  let bylineShown = true;
  const createNodeMock = (element: { type: string }) => element.type === 'body-view'
    ? { measureLayout: (_cell: unknown, done: (x: number, y: number) => void) => done(0, bylineShown ? 120 : 20) }
    : {};
  const { manager, setRows } = fakeList();
  const scrollTo = vi.fn();
  let controller: { applyOffsetCorrection(): void } | undefined;
  function List({ byline }: { byline: boolean }) {
    controller = useRecyclerViewController(manager as never, { current: null }, { current: { scrollTo } } as never, { current: null } as never);
    return <Cell byline={byline} />;
  }
  setRows([{ key: 'oldest', y: 0, height: 2000 }, { key: 'next', y: 2000, height: 100 }]);
  let tree: { update(node: React.ReactNode): void } | undefined;
  act(() => { tree = create(<List byline />, { createNodeMock }); });
  expect(transcriptRowLeadingOffset('oldest')).toBe(120);
  act(() => controller!.applyOffsetCorrection());
  // Three older rows land above (300 px). The oldest row loses its 100 px date
  // line and byline above its text and, in the same pass, grows 120 px below it.
  setRows([
    { key: 'older-1', y: 0, height: 100 }, { key: 'older-2', y: 100, height: 100 }, { key: 'older-3', y: 200, height: 100 },
    { key: 'oldest', y: 300, height: 2020 }, { key: 'next', y: 2320, height: 100 },
  ]);
  bylineShown = false;
  act(() => { tree!.update(<List byline={false} />); });
  expect(transcriptRowLeadingOffset('oldest')).toBe(20);
  act(() => controller!.applyOffsetCorrection());
  // The text moved down by 300 - 100: the scroll follows exactly that, not the growth.
  expect(scrollTo).toHaveBeenLastCalledWith({ y: 200, animated: false });
});
