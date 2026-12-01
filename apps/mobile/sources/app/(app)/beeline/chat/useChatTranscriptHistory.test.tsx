import React from 'react';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import {
  TRANSCRIPT_COMPACT_IDLE_MS,
  TRANSCRIPT_WINDOW_COMPACT_TARGET,
  TRANSCRIPT_WINDOW_HIGH_WATER,
} from '@/buzz/transcript-presentation';

const fixture = vi.hoisted(() => ({ rows: [] as ChatDisplayMessage[], noop: () => {} }));
vi.mock('expo-router', () => ({ router: { push: fixture.noop } }));
vi.mock('@/buzz/room-message-records', () => ({ useRoomMessageRecords: () => [fixture.rows, []] }));
vi.mock('@/buzz/room-send-frame', () => ({ useRoomSendFrame: () => ({
  frame: { optimistic: [] }, append: fixture.noop, reconcile: fixture.noop,
  remove: fixture.noop, clear: fixture.noop,
}) }));
vi.mock('@/buzz/room-message-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/buzz/room-message-store')>();
  return {
    ...actual,
    createTranscriptRowFolder: () => (messages: readonly ChatDisplayMessage[], firstNewMessageId: string | null | undefined) =>
      actual.createTranscriptRowFolder()(messages, firstNewMessageId),
  };
});
vi.mock('@/buzz/use-new-message-control', () => ({ useUnreadLineControl: () => ({ dividerMessageId: null, retire: fixture.noop }) }));
vi.mock('@/buzz/use-room-workflow-run', () => ({ useRoomWorkflowRun: () => ({}) }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: fixture.noop }));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('@/components/buzz/Ledger', () => ({ LedgerHistoryLine: (props: any) => React.createElement('HistoryLine', props) }));
vi.mock('@/ui/screens/transcript/TranscriptLine', () => ({ TranscriptLine: (props: any) => React.createElement('TranscriptLine', props, props.children) }));
vi.mock('@/ui/screens/transcript/cards/WorkflowRunCard', () => ({ WorkflowRunCard: (props: any) => React.createElement('WorkflowRunCard', props) }));

import { createTranscriptRowFolder } from '@/buzz/room-message-store';
import { createTranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import { useChatTranscriptHistory } from './useChatTranscriptHistory';

const msg = (index: number, overrides: Partial<ChatDisplayMessage> = {}): ChatDisplayMessage => ({
  id: `msg-${index}`,
  text: `Message ${index}`,
  timestamp: 1000 + index,
  isUser: false,
  ...overrides,
});

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.rows = [];
});

afterEach(() => {
  vi.useRealTimers();
});

async function renderHistory(history: string, newer: string, jump?: string) {
  const retry = vi.fn();
  function Transcript() {
    const args = {
      messageRecordScope: null,
      decodedId: 'room',
      serverTailRows: fixture.rows,
      serverHistoryRows: fixture.rows,
      cacheViewerPubkey: 'viewer',
      roomMessageProjector: { project: () => fixture.rows, reset: fixture.noop },
      roomSurface: null,
      liveOverlays: fixture.rows,
      transcriptWindowIdRef: { current: 0 },
      transcriptWindowId: 0,
      historyAttached: true,
      bindingsRef: { current: {} },
      resetTranscriptHistory: fixture.noop,
      outbox: { current: () => null },
      userPubkey: 'viewer',
      isCorner: false,
      firstUnreadMessageId: null,
      visibleMessageCount: 50,
      cornerTask: undefined,
      resolvedChannelName: 'design',
      loadOlderHistory: fixture.noop,
      allowOlderHistoryRef: { current: true },
      retryOlderHistory: retry,
      transcriptJump: jump ? { messageId: 'older', status: jump } : null,
      scrollController: {},
      jumpToTranscriptMessage: retry,
      transcriptNewerStatus: newer,
      retryNewerTranscriptMessages: retry,
      transcriptHistoryStatus: history,
    } as unknown as Parameters<typeof useChatTranscriptHistory>[0];
    const result = useChatTranscriptHistory(args);
    return <>{result.transcriptHistoryLine}{result.transcriptForwardLine}</>;
  }
  let tree: any;
  await act(async () => { tree = create(<Transcript />); });
  const lines = tree.root.findAllByType('HistoryLine').map((node: any) => node.props);
  await act(async () => tree.unmount());
  return { lines, retry };
}

it.each([
  ['error', 'idle', undefined], ['idle', 'error', undefined], ['idle', 'idle', 'error'],
])('never adds failed-read copy or Retry for history=%s newer=%s jump=%s', async (history, newer, jump) => {
  const { lines, retry } = await renderHistory(history!, newer!, jump);
  expect(lines).toEqual([]); expect(retry).not.toHaveBeenCalled();
});

it('retains loading and confirmed missing-message explanations, with no beginning marker', async () => {
  expect((await renderHistory('loading', 'idle')).lines.map((line: any) => line.text)).toEqual(['Loading earlier messages…']);
  expect((await renderHistory('complete', 'loading')).lines.map((line: any) => line.text)).toEqual(['Loading later messages…']);
  expect((await renderHistory('idle', 'idle', 'missing')).lines.map((line: any) => line.text)).toEqual(['That message is no longer available']);
});

it('grows visible window monotonically on live arrivals without popping index 0, compacts 200 -> 60 when idle and pinned, and resets on unmount', async () => {
  vi.useFakeTimers();
  let rows = Array.from({ length: 40 }, (_, i) => msg(i));
  let latestSlice: ChatDisplayMessage[] = [];
  const compactVisibleCount = vi.fn();
  const scrollController = createTranscriptScrollController<ChatDisplayMessage>({
    list: () => null,
    rows: () => rows,
    rowIndex: () => -1,
    schedule: (cb) => cb(),
  });

  function LiveTranscript({ roomId = 'room-live', visibleCount = 30, data }: { roomId?: string; visibleCount?: number; data: ChatDisplayMessage[] }) {
    fixture.rows = data;
    const args = {
      messageRecordScope: null,
      decodedId: roomId,
      serverTailRows: data,
      serverHistoryRows: [],
      cacheViewerPubkey: 'viewer',
      roomMessageProjector: { project: () => data, reset: fixture.noop },
      roomSurface: null,
      liveOverlays: [],
      transcriptWindowIdRef: { current: 0 },
      transcriptWindowId: 0,
      historyAttached: true,
      bindingsRef: { current: {} },
      resetTranscriptHistory: fixture.noop,
      outbox: { current: () => null },
      userPubkey: 'viewer',
      isCorner: false,
      firstUnreadMessageId: null,
      visibleMessageCount: visibleCount,
      cornerTask: undefined,
      resolvedChannelName: 'design',
      loadOlderHistory: fixture.noop,
      allowOlderHistoryRef: { current: true },
      retryOlderHistory: fixture.noop,
      transcriptJump: null,
      scrollController: scrollController,
      jumpToTranscriptMessage: fixture.noop,
      transcriptNewerStatus: 'complete',
      retryNewerTranscriptMessages: fixture.noop,
      transcriptHistoryStatus: 'idle',
      compactVisibleCount: compactVisibleCount,
    } as unknown as Parameters<typeof useChatTranscriptHistory>[0];
    const result = useChatTranscriptHistory(args);
    latestSlice = result.unprojectedMessages;
    return null;
  }

  let tree: any;
  await act(async () => { tree = create(<LiveTranscript data={rows} />); });
  // Initial window takes the newest 30 rows: msg-10 .. msg-39.
  expect(latestSlice).toHaveLength(30);
  expect(latestSlice[0]!.id).toBe('msg-10');
  expect(latestSlice.at(-1)!.id).toBe('msg-39');

  // Live arrivals append monotonically: index 0 stays msg-10 (never a 30 -> 30 index shift).
  rows = [...rows, msg(40)];
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(31);
  expect(latestSlice[0]!.id).toBe('msg-10');
  expect(latestSlice.at(-1)!.id).toBe('msg-40');

  rows = [...rows, msg(41)];
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(32);
  expect(latestSlice[0]!.id).toBe('msg-10');
  expect(latestSlice.at(-1)!.id).toBe('msg-41');

  // Reach the 200-row high-water mark while scrolled up (unpinned): must NOT compact.
  scrollController.observeTailPinned(false);
  rows = Array.from({ length: 10 + TRANSCRIPT_WINDOW_HIGH_WATER }, (_, i) => msg(i));
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_HIGH_WATER);
  expect(latestSlice[0]!.id).toBe('msg-10');

  await act(async () => { vi.advanceTimersByTime(TRANSCRIPT_COMPACT_IDLE_MS + 100); });
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_HIGH_WATER);
  expect(compactVisibleCount).not.toHaveBeenCalled();

  // Returning to the tail schedules compaction without a new message, and
  // starting a drag before the idle window expires cancels that timer.
  act(() => { scrollController.observeTailPinned(true); });
  await act(async () => { vi.advanceTimersByTime(TRANSCRIPT_COMPACT_IDLE_MS - 200); });
  act(() => { scrollController.dragStarted(); });
  await act(async () => { vi.advanceTimersByTime(TRANSCRIPT_COMPACT_IDLE_MS + 100); });
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_HIGH_WATER);
  expect(compactVisibleCount).not.toHaveBeenCalled();

  // Releasing the drag at the tail transitions to idle+pinned and compacts 200 -> 60
  // with NO extra message arriving.
  act(() => { scrollController.dragEnded(false); });
  await act(async () => { vi.advanceTimersByTime(TRANSCRIPT_COMPACT_IDLE_MS); });
  expect(compactVisibleCount).toHaveBeenCalledExactlyOnceWith(TRANSCRIPT_WINDOW_COMPACT_TARGET);
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_COMPACT_TARGET);
  expect(latestSlice.at(-1)!.id).toBe(`msg-${10 + TRANSCRIPT_WINDOW_HIGH_WATER - 1}`);

  // Unmounting and remounting resets the monotonic window back to the initial 30-row cap.
  await act(async () => { tree.unmount(); });
  await act(async () => { tree = create(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(30);
  await act(async () => { tree.unmount(); });
});

it('defers high-water compaction while non-drag momentum is active at the tail and compacts once momentum ends', async () => {
  vi.useFakeTimers();
  let rows = Array.from({ length: 40 }, (_, i) => msg(i));
  let latestSlice: ChatDisplayMessage[] = [];
  const compactVisibleCount = vi.fn();
  const scrollController = createTranscriptScrollController<ChatDisplayMessage>({
    list: () => null,
    rows: () => rows,
    rowIndex: () => -1,
    schedule: (cb) => cb(),
  });

  function LiveTranscript({ data }: { data: ChatDisplayMessage[] }) {
    fixture.rows = data;
    const args = {
      messageRecordScope: null,
      decodedId: 'room-momentum',
      serverTailRows: data,
      serverHistoryRows: [],
      cacheViewerPubkey: 'viewer',
      roomMessageProjector: { project: () => data, reset: fixture.noop },
      roomSurface: null,
      liveOverlays: [],
      transcriptWindowIdRef: { current: 0 },
      transcriptWindowId: 0,
      historyAttached: true,
      bindingsRef: { current: {} },
      resetTranscriptHistory: fixture.noop,
      outbox: { current: () => null },
      userPubkey: 'viewer',
      isCorner: false,
      firstUnreadMessageId: null,
      visibleMessageCount: 30,
      cornerTask: undefined,
      resolvedChannelName: 'design',
      loadOlderHistory: fixture.noop,
      allowOlderHistoryRef: { current: true },
      retryOlderHistory: fixture.noop,
      transcriptJump: null,
      scrollController: scrollController,
      jumpToTranscriptMessage: fixture.noop,
      transcriptNewerStatus: 'complete',
      retryNewerTranscriptMessages: fixture.noop,
      transcriptHistoryStatus: 'idle',
      compactVisibleCount: compactVisibleCount,
    } as unknown as Parameters<typeof useChatTranscriptHistory>[0];
    const result = useChatTranscriptHistory(args);
    latestSlice = result.unprojectedMessages;
    return null;
  }

  let tree: any;
  await act(async () => { tree = create(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(30);

  // Start non-drag momentum while still pinned at the tail, then reach high water
  // and refresh the effect with another arrival. Compaction must stay deferred.
  act(() => { scrollController.momentumStarted(); });
  expect(scrollController.isPinnedToTail()).toBe(true);
  expect(scrollController.isUserDragging()).toBe(false);
  expect(scrollController.isIdleAtTail?.()).toBe(false);

  rows = Array.from({ length: 10 + TRANSCRIPT_WINDOW_HIGH_WATER }, (_, i) => msg(i));
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_HIGH_WATER);

  rows = [...rows, msg(10 + TRANSCRIPT_WINDOW_HIGH_WATER)];
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  await act(async () => { vi.advanceTimersByTime(TRANSCRIPT_COMPACT_IDLE_MS + 100); });
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_HIGH_WATER + 1);
  expect(compactVisibleCount).not.toHaveBeenCalled();

  // Ending momentum with no further messages schedules and completes compaction.
  act(() => { scrollController.momentumEnded(); });
  expect(scrollController.isIdleAtTail?.()).toBe(true);
  await act(async () => { vi.advanceTimersByTime(TRANSCRIPT_COMPACT_IDLE_MS); });
  expect(compactVisibleCount).toHaveBeenCalledExactlyOnceWith(TRANSCRIPT_WINDOW_COMPACT_TARGET);
  expect(latestSlice).toHaveLength(TRANSCRIPT_WINDOW_COMPACT_TARGET);
  await act(async () => { tree.unmount(); });
});

it('keeps folded pill-group keys stable for the room visit when firstNewMessageId retires', async () => {
  const actual = await vi.importActual<typeof import('@/buzz/room-message-store')>('@/buzz/room-message-store');
  const folder = actual.createTranscriptRowFolder();
  const pill = (id: string, ts: number): ChatDisplayMessage => ({
    id, text: id, timestamp: ts, isUser: false, isSystemNotice: true,
  });
  const input = [pill('p1', 1), pill('p2', 2), pill('p3', 3)];

  // Unread boundary splits at p2: [p1] and [p2+p3 (key p2)].
  const withBoundary = folder(input, 'p2');
  expect(withBoundary.rows.map((r) => r.id)).toEqual(['p1', 'p2']);

  // Retiring firstNewMessageId to null keeps the exact same folded keys on screen.
  const afterRetire = folder(input, null);
  expect(afterRetire.rows.map((r) => r.id)).toEqual(['p1', 'p2']);

  // A fresh room visit creates a new folder and folds all consecutive pills normally.
  const nextVisit = actual.createTranscriptRowFolder()(input, null);
  expect(nextVisit.rows.map((r) => r.id)).toEqual(['p1']);
  expect(nextVisit.rows[0]!.foldedIds).toEqual(['p1', 'p2', 'p3']);
  expect(createTranscriptRowFolder).toBeDefined();
});
