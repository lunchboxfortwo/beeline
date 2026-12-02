import { afterEach, expect, it, vi } from 'vitest';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ChatDisplayMessage } from './room-view-presentation';

const flashMock = vi.hoisted(() => {
  const nativeScrollTo = vi.fn();
  const nativeScrollHost = {
    scrollTo: (...args: unknown[]) => nativeScrollTo(...args),
  };
  const scrollToOffset = vi.fn((params: { offset: number; animated?: boolean }) => {
    nativeScrollHost.scrollTo({ x: 0, y: params.offset, animated: Boolean(params.animated) });
  });
  return {
    nativeScrollTo,
    nativeScrollHost,
    scrollToOffset,
    scrollToIndex: vi.fn(),
    mounts: [] as Array<{ initialScrollIndex: number | undefined; dataLength: number; isInitialScrollComplete: boolean }>,
    layouts: new Map<number, { x: number; y: number; width: number; height: number; isHeightMeasured: boolean }>(),
    firstItemOffset: 16,
    windowHeight: 600,
    childHeight: 1744,
  };
});

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView' }));
vi.mock('react-native', () => ({
  Platform: platform,
  StyleSheet: {
    flatten: (style: unknown) => {
      if (!style) return {};
      if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean));
      return style;
    },
  },
  View: (props: Record<string, unknown>) => React.createElement('view', props),
}));

vi.mock('@shopify/flash-list', async () => {
  const ReactMod = await import('react');
  const FlashList = ReactMod.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
    const mountRecordRef = ReactMod.useRef<
      { initialScrollIndex: number | undefined; dataLength: number; isInitialScrollComplete: boolean } | null
    >(null);
    if (!mountRecordRef.current) {
      const initialScrollIndex = props.initialScrollIndex as number | undefined;
      const data = (props.data as unknown[] | undefined) ?? [];
      mountRecordRef.current = {
        initialScrollIndex,
        dataLength: data.length,
        // Mirrors RecyclerViewManager constructor line 52:
        // `this.isInitialScrollComplete = this.getInitialScrollIndex() === undefined`.
        isInitialScrollComplete: initialScrollIndex === undefined,
      };
      flashMock.mounts.push(mountRecordRef.current);
    }
    ReactMod.useImperativeHandle(ref, () => ({
      scrollToOffset: flashMock.scrollToOffset,
      scrollToIndex: flashMock.scrollToIndex,
      getNativeScrollRef: () => flashMock.nativeScrollHost,
      getLayout: (index: number) => flashMock.layouts.get(index),
      getFirstItemOffset: () => flashMock.firstItemOffset,
      getWindowSize: () => ({ width: 390, height: flashMock.windowHeight }),
      getChildContainerDimensions: () => ({ width: 390, height: flashMock.childHeight }),
    }));
    return ReactMod.createElement('flash-list', props);
  });
  return { FlashList };
});

vi.mock('tamagui', () => ({
  YStack: (props: Record<string, unknown>) => React.createElement('y-stack', props),
}));
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { RoomSendList, RoomSendPreview, type RoomSendListRef } from './room-send-list';
import { createTranscriptScrollController, phoneTranscriptList } from './transcript-scroll-controller';

const message = (id: string, text = id): ChatDisplayMessage => ({
  id,
  text,
  timestamp: 1,
  isUser: true,
});

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = undefined;
  }
  flashMock.nativeScrollTo.mockClear();
  flashMock.nativeScrollHost.scrollTo = (...args: unknown[]) => flashMock.nativeScrollTo(...args);
  flashMock.scrollToOffset.mockClear();
  flashMock.scrollToIndex.mockClear();
  flashMock.mounts.length = 0;
  flashMock.layouts.clear();
  flashMock.firstItemOffset = 16;
  flashMock.windowHeight = 600;
  flashMock.childHeight = 1744;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('transitions 0 -> 1 -> 2 messages in single-pass chronological order without inverted flips or header previews', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const empty = React.createElement('empty-ledger');
  const renderItem = ({ item }: { item: ChatDisplayMessage }) => React.createElement('row', { id: item.id });
  const pad = { paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 };

  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[]}
        renderItem={renderItem}
        ListEmptyComponent={empty}
        contentContainerStyle={pad}
      />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);

  // Empty chat: chronological (no inverted prop), bottom-anchored flex container, empty state shown.
  expect(list().props.inverted).toBe(false);
  expect(list().props.data).toEqual([]);
  expect(list().props.ListEmptyComponent).toBe(empty);
  expect(list().props.contentContainerStyle).toEqual({
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 40,
    flexGrow: 1,
    justifyContent: 'flex-end',
  });
  expect(list().props.maintainVisibleContentPosition).toEqual({
    disabled: true,
    startRenderingFromBottom: false,
  });

  // 0 -> 1: provisional message lands directly inside FlashList data without a separate header preview.
  let settled!: Promise<void>;
  act(() => {
    settled = preview.show(message('pending-1', 'Hello'));
  });
  await settled;
  expect(list().props.inverted).toBe(false);
  expect(list().props.maintainVisibleContentPosition).toEqual({
    disabled: false,
    startRenderingFromBottom: false,
  });
  expect(list().props.data.map((m: ChatDisplayMessage) => m.id)).toEqual(['pending-1']);
  expect(list().props.ListEmptyComponent).toBeNull();
  expect(list().props.keyExtractor(list().props.data[0], 0)).toBe('pending-1');

  // Reconcile pending-1 -> server-1: keeps the exact same key in-place with zero remount.
  act(() => {
    preview.reconcile('pending-1', 'server-1');
  });
  const server1 = message('server-1', 'Hello');
  act(() => {
    renderer!.update(
      <RoomSendList
        preview={preview}
        data={[server1]}
        renderItem={renderItem}
        ListEmptyComponent={empty}
        contentContainerStyle={pad}
      />,
    );
  });
  expect(preview.snapshot()).toBeNull();
  expect(list().props.data.map((m: ChatDisplayMessage) => m.id)).toEqual(['server-1']);
  expect(list().props.keyExtractor(list().props.data[0], 0)).toBe('pending-1');

  // 1 -> 2: second optimistic send appends at the chronological tail while server-1 stays at index 0.
  act(() => {
    void preview.show(message('pending-2', 'Second'));
  });
  expect(list().props.data.map((m: ChatDisplayMessage) => m.id)).toEqual(['server-1', 'pending-2']);
  expect(list().props.keyExtractor(list().props.data[0], 0)).toBe('pending-1');
  expect(list().props.keyExtractor(list().props.data[1], 1)).toBe('pending-2');

  // Reconcile pending-2 -> server-2 (input data is chronological: [server1, server2]).
  act(() => {
    preview.reconcile('pending-2', 'server-2');
  });
  const server2 = message('server-2', 'Second');
  act(() => {
    renderer!.update(
      <RoomSendList
        preview={preview}
        data={[server1, server2]}
        renderItem={renderItem}
        ListEmptyComponent={empty}
        contentContainerStyle={pad}
      />,
    );
  });
  expect(list().props.data.map((m: ChatDisplayMessage) => m.id)).toEqual(['server-1', 'server-2']);
  expect(list().props.keyExtractor(list().props.data[1], 1)).toBe('pending-2');
});

it('operates in chronological coordinates end-to-end without fake inverted offsets or uncancellable scrollToIndex', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const ref = React.createRef<RoomSendListRef>();
  const onScroll = vi.fn();
  const onStartReached = vi.fn();
  const oldest = message('oldest');
  const middle = message('middle');
  const newest = message('newest');

  // Chronological indices: 0 = oldest, 1 = middle, 2 = newest.
  // firstItemOffset = 16, childHeight = 1744, tailPad = 40 -> totalContent = 1800, viewport = 600, maxOffset = 1200.
  flashMock.layouts.set(0, { x: 0, y: 0, width: 390, height: 600, isHeightMeasured: true });
  flashMock.layouts.set(1, { x: 0, y: 784, width: 390, height: 100, isHeightMeasured: true });
  flashMock.layouts.set(2, { x: 0, y: 1644, width: 390, height: 100, isHeightMeasured: false });

  act(() => {
    renderer = create(
      <RoomSendList
        ref={ref}
        preview={preview}
        data={[oldest, middle, newest]}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        onScroll={onScroll}
        onStartReached={onStartReached}
        onStartReachedThreshold={0.5}
      />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Chronological scroll at bottom (y = 1200 of 1800 in 600px viewport) reports y = 1200 directly.
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 1200 },
        contentSize: { width: 390, height: 1800 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
  });
  expect(onScroll).toHaveBeenLastCalledWith(
    expect.objectContaining({
      nativeEvent: expect.objectContaining({
        contentOffset: expect.objectContaining({ y: 1200 }),
      }),
    }),
    { layoutLag: false },
  );

  // Already at bottom (1200): scrollToEnd is a deduplicated no-op.
  ref.current!.scrollToEnd({ animated: false });
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();

  // Scrolled up to chronological y = 400 reports y = 400 directly.
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { x: 0, y: 400 },
        contentSize: { width: 390, height: 1800 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
  });
  expect(onScroll).toHaveBeenLastCalledWith(
    expect.objectContaining({
      nativeEvent: expect.objectContaining({
        contentOffset: expect.objectContaining({ y: 400 }),
      }),
    }),
    { layoutLag: false },
  );

  // Imperative chronological scrollToOffset(800) calls FlashList scrollToOffset(800).
  ref.current!.scrollToOffset({ offset: 800, animated: false });
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 800,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Imperative scrollToIndex uses a single cancellable scrollToOffset (never FlashList's async scrollToIndex).
  // middle chronTop = 16 + 784 = 800, viewPosition 0 (top) -> offset 800.
  ref.current!.scrollToIndex({ index: 1, viewPosition: 0, animated: false });
  expect(flashMock.scrollToIndex).not.toHaveBeenCalled();
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 800,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Measured chronological row layout: middle chronTop = 16 + 784 = 800, height = 100.
  expect(ref.current!.getRowLayout('middle')).toEqual({ y: 800, height: 100 });
  expect(ref.current!.isRowMeasured('middle')).toBe(true);
  // Unmeasured row returns undefined.
  expect(ref.current!.getRowLayout('newest')).toBeUndefined();
  expect(ref.current!.isRowMeasured('newest')).toBe(false);

  // Older history paging triggers from FlashList's onStartReached (visual top).
  act(() => {
    list.props.onStartReached();
  });
  expect(onStartReached).toHaveBeenCalledOnce();
});

it('pins the tail only in onCommitLayoutEffect (never in onLayout, onContentSizeChange, or onScroll)', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  let pinned = true;
  const onLayoutCommitted = vi.fn();
  const scrollMeta: boolean[] = [];

  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[message('one'), message('two')]}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        pinTailOnLayout={() => pinned}
        onLayoutCommitted={onLayoutCommitted}
        onScroll={(event, meta) => {
          scrollMeta.push(Boolean(meta?.layoutLag));
          if (!meta?.layoutLag) {
            const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
            pinned = contentSize.height - layoutMeasurement.height - contentOffset.y <= 24;
          }
        }}
      />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Pinned at tail: onCommitLayoutEffect advances synchronously to bottom (1800 - 600 = 1200).
  act(() => {
    list.props.onCommitLayoutEffect();
  });
  expect(onLayoutCommitted).toHaveBeenCalledTimes(1);
  expect(flashMock.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
    offset: 1200,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Confirm resting at 1200.
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1200 },
        contentSize: { width: 390, height: 1800 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
  });
  expect(pinned).toBe(true);

  // Content grows +160pt: onContentSizeChange, onLayout, and onScroll lag must NOT call scrollToOffset.
  flashMock.childHeight += 160;
  act(() => {
    list.props.onContentSizeChange(390, 1960);
    list.props.onLayout({ nativeEvent: { layout: { width: 390, height: 544 } } });
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1200 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 544 },
      },
    });
  });
  expect(pinned).toBe(true);
  expect(scrollMeta.at(-1)).toBe(true);
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();

  // Single owner: onCommitLayoutEffect performs the one synchronous tail clamp (1960 - 544 = 1416).
  act(() => {
    list.props.onCommitLayoutEffect();
  });
  expect(flashMock.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
    offset: 1416,
    animated: false,
    skipFirstItemOffset: true,
  });

  // A real upward scroll decreases nativeY (1416 -> 1000) and unpins immediately with layoutLag=false.
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1416 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 544 },
      },
    });
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1000 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 544 },
      },
    });
  });
  expect(pinned).toBe(false);
  expect(scrollMeta.at(-1)).toBe(false);
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();

  // While unpinned, layout commits never pull the reader back to the tail.
  flashMock.childHeight += 120;
  act(() => {
    list.props.onCommitLayoutEffect();
  });
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
});

it('drops the inner keyed Fragment in flashRenderItem and assigns stable immutable getItemType buckets', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const prose = message('prose-1', 'Hello');
  const pill: ChatDisplayMessage = { id: 'pill-1', text: 'Joined', timestamp: 2, isUser: false, isSystemNotice: true };
  const activity: ChatDisplayMessage = { id: 'act-1', text: 'Ran command', timestamp: 3, isUser: false, isAgentActivity: true };
  const card: ChatDisplayMessage = {
    id: 'card-1',
    text: 'Update',
    timestamp: 4,
    isUser: false,
    roomUpdate: { digest: 'd1' },
  };
  const renderItem = ({ item }: { item: ChatDisplayMessage }) => React.createElement('row', { id: item.id });

  act(() => {
    renderer = create(
      <RoomSendList preview={preview} data={[prose, pill, activity, card]} renderItem={renderItem} />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);

  // flashRenderItem returns the rendered row directly without wrapping in <React.Fragment key={rowKey}>.
  const rendered = list().props.renderItem({ item: prose, index: 0 });
  expect(rendered.type).toBe('row');
  expect(rendered.key).toBeNull();

  // Coarse buckets classify prose, pill, activity, and card.
  expect(list().props.getItemType(prose, 0)).toBe('prose');
  expect(list().props.getItemType(pill, 1)).toBe('pill');
  expect(list().props.getItemType(activity, 2)).toBe('activity');
  expect(list().props.getItemType(card, 3)).toBe('card');

  // Immutability: even if a prose or card row is later marked deleted, its bucket never flips for that key.
  const deletedProse: ChatDisplayMessage = { ...prose, deleted: true, isSystemNotice: true };
  const deletedCard: ChatDisplayMessage = { ...card, deleted: true, isSystemNotice: true };
  act(() => {
    renderer!.update(
      <RoomSendList preview={preview} data={[deletedProse, pill, activity, deletedCard]} renderItem={renderItem} />,
    );
  });
  expect(list().props.getItemType(deletedProse, 0)).toBe('prose');
  expect(list().props.getItemType(deletedCard, 3)).toBe('card');
});

it('returns measured computed content height directly and holds list-level pill-collapse anchor within 1 px', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const ref = React.createRef<RoomSendListRef>();
  const rows = [message('one'), message('pill-row')];

  // Initial measured heights: pill-row is expanded at 180 pt; total = 16 + 1744 + 40 = 1800.
  flashMock.layouts.set(0, { x: 0, y: 0, width: 390, height: 1564, isHeightMeasured: true });
  flashMock.layouts.set(1, { x: 0, y: 1564, width: 390, height: 180, isHeightMeasured: true });
  flashMock.childHeight = 1744;

  act(() => {
    renderer = create(
      <RoomSendList
        ref={ref}
        preview={preview}
        data={rows}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        pinTailOnLayout={() => true}
      />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);
  const scroll = (y: number, height: number) =>
    act(() => {
      list().props.onScroll({
        nativeEvent: {
          contentOffset: { y },
          contentSize: { width: 390, height },
          layoutMeasurement: { width: 390, height: 600 },
        },
      });
    });
  const slack = () => {
    const footer = list().props.ListFooterComponent as React.ReactElement<{
      children: (React.ReactElement<{ height: number }> | null)[];
    }> | null;
    const spacer = footer ? footer.props.children[1] : null;
    return spacer?.props.height ?? 0;
  };

  // Establish initial measured commit and rest at tail (y = 1200, content = 1800, viewport = 600).
  act(() => list().props.onCommitLayoutEffect());
  scroll(1200, 1800);
  expect(slack()).toBe(0);

  // Pill collapses in-place by 146 pt (180 -> 34) with zero per-widget scroll hooks.
  flashMock.scrollToOffset.mockClear();
  const removed = 146;
  flashMock.layouts.set(1, { x: 0, y: 1564, width: 390, height: 34, isHeightMeasured: true });
  flashMock.childHeight = 1744 - removed;
  act(() => list().props.onCommitLayoutEffect());

  // Tail slack holds the exact removed deficit and synchronously restores scrollY=1200
  // before paint in case the shrink commit clamped the host ScrollView downward.
  expect(slack()).toBe(removed);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1200,
    animated: false,
    skipFirstItemOffset: true,
  });
  const contentAfter = 1800 - removed + slack();
  const shift = Math.max(0, 1200 - (contentAfter - 600));
  expect(shift).toBeLessThanOrEqual(1);

  // A stale clamped scroll echo (1200 - 146 = 1054) must not wipe the collapse slack.
  scroll(1200 - removed, 1800 - removed);
  expect(slack()).toBe(removed);

  // Scrolling up away from the tail trims slack strictly from below the viewport.
  scroll(1100, contentAfter);
  expect(slack()).toBe(46);
  scroll(900, 1800 - removed + 46);
  expect(slack()).toBe(0);

  // Once slack is 0, getContentHeight() returns FlashList's shrunk computed height directly (no stale Math.max).
  expect(ref.current!.getContentHeight()).toBe(1800 - removed);

  // Mid-chat collapse (plenty of content below viewport) adds zero slack.
  scroll(400, 1800 - removed);
  flashMock.layouts.set(0, { x: 0, y: 0, width: 390, height: 1484, isHeightMeasured: true });
  flashMock.childHeight = 1744 - removed - 80;
  act(() => list().props.onCommitLayoutEffect());
  expect(slack()).toBe(0);
  expect(ref.current!.getContentHeight()).toBe(1800 - removed - 80);
});

it('head-aligns short threads while keeping a consistent head gutter across empty and filled states', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const lead = React.createElement('lead-block');
  const pad = { paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 };

  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[]}
        headAligned
        renderItem={() => null}
        ListHeaderComponent={lead}
        contentContainerStyle={pad}
      />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);

  expect(list().props.ListHeaderComponent).toBe(lead);
  expect(flashMock.mounts).toHaveLength(1);
  expect(list().props.contentContainerStyle).toEqual({
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 40,
    flexGrow: 1,
    justifyContent: 'flex-start',
  });

  act(() => {
    renderer!.update(
      <RoomSendList
        preview={preview}
        data={[message('first')]}
        headAligned
        renderItem={() => null}
        ListHeaderComponent={lead}
        contentContainerStyle={pad}
      />,
    );
  });
  expect(list().props.ListHeaderComponent).toBe(lead);
  expect(flashMock.mounts).toHaveLength(1);
  expect(list().props.contentContainerStyle).toEqual({
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 40,
    flexGrow: 1,
    justifyContent: 'flex-start',
  });

  // ListPad consumes `headAligned` and passes `justifyContent: 'flex-end'` inside
  // `contentContainerStyle`; RoomSendList detects that marker and head-aligns cleanly.
  act(() => {
    renderer!.update(
      <RoomSendList
        preview={preview}
        data={[message('first')]}
        renderItem={() => null}
        ListHeaderComponent={lead}
        contentContainerStyle={{ ...pad, flexGrow: 1, justifyContent: 'flex-end' }}
      />,
    );
  });
  expect(list().props.contentContainerStyle).toEqual({
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 40,
    flexGrow: 1,
    justifyContent: 'flex-start',
  });
});

it('hands FlashList the landing row index only as a first-render hint, resolved by id', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const rows = [message('one'), message('unread'), message('three')];
  const list = () => renderer!.root.findByType('flash-list' as never);
  const render = (landing: React.ComponentProps<typeof RoomSendList>['landing'], data = rows) =>
    <RoomSendList preview={preview} data={data} renderItem={() => null} landing={landing} />;

  act(() => { renderer = create(render({ kind: 'message', id: 'unread' })); });
  expect(list().props.initialScrollIndex).toBe(1);
  expect(list().props.initialScrollIndexParams).toBeUndefined();
  // Rows put above the target before the first layout move the hint with it.
  act(() => renderer!.update(render({ kind: 'message', id: 'unread' }, [message('zero'), ...rows])));
  expect(list().props.initialScrollIndex).toBe(2);
  act(() => renderer!.update(render({ kind: 'tail' })));
  expect(list().props.initialScrollIndex).toBe(2);
  expect(list().props.initialScrollIndexParams).toBeUndefined();
  expect(list().props.maintainVisibleContentPosition.startRenderingFromBottom).toBe(false);

  // Once the list has laid out, FlashList gets no index to re-apply.
  act(() => list().props.onCommitLayoutEffect());
  expect(list().props.initialScrollIndex).toBeUndefined();
});

const setRow = (i: number, y: number, height: number, isHeightMeasured = true) =>
  flashMock.layouts.set(i, { x: 0, y, width: 390, height, isHeightMeasured });
const setRows = (heights: number[]) => {
  flashMock.childHeight = heights.reduce((y, h, i) => { setRow(i, y, h); return y + h; }, 0);
};

function scrollEvent(y: number, content = 1632, viewport = 600) {
  return { nativeEvent: { contentOffset: { y }, contentSize: { height: content }, layoutMeasurement: { height: viewport } } };
}

it.each(['drag', 'wheel', 'touch', 'key'] as const)(
  'keeps an opening landing on its message id when rows are inserted above it, until the reader scrolls by %s',
  (inputKind) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    platform.OS = inputKind === 'drag' ? 'android' : 'web';
    try {
      const preview = new RoomSendPreview();
      const ref = React.createRef<RoomSendListRef>();
      const onScroll = vi.fn();
      let rows = [message('one'), message('unread'), message('three')];
      setRows([800, 400, 400]);
      const render = () => (
        <RoomSendList ref={ref} preview={preview} data={rows} renderItem={() => null}
          landing={{ kind: 'message', id: 'unread' }} onScroll={onScroll} />
      );
      act(() => { renderer = create(render()); });
      const list = () => renderer!.root.findByType('flash-list' as never);
      // The row on screen is the one whose span holds the viewport top.
      const rowAtTop = (offset: number) => {
        for (const [index, layout] of flashMock.layouts) {
          const top = flashMock.firstItemOffset + layout.y;
          if (offset >= top && offset < top + layout.height) return rows[index]!.id;
        }
        return undefined;
      };
      const lastOffset = () => flashMock.scrollToOffset.mock.lastCall?.[0].offset as number;

      act(() => list().props.onCommitLayoutEffect());
      expect(lastOffset()).toBe(816);
      expect(rowAtTop(lastOffset())).toBe('unread');
      act(() => list().props.onScroll(scrollEvent(816)));

      // The server read puts two rows (1000 px) above the landed row.
      rows = [message('older-1'), message('older-2'), ...rows];
      setRows([500, 500, 800, 400, 400]);
      act(() => renderer!.update(render()));
      act(() => list().props.onCommitLayoutEffect());
      expect(lastOffset()).toBe(1816);
      expect(rowAtTop(lastOffset())).toBe('unread');

      // A scroll the reader did not make (FlashList's queued opening scroll,
      // whatever its shape) is put back on the same message.
      flashMock.scrollToOffset.mockClear();
      act(() => list().props.onScroll(scrollEvent(816, 2632)));
      expect(lastOffset()).toBe(1816);
      expect(onScroll.mock.lastCall?.[1]).toEqual({ layoutLag: true });
      act(() => list().props.onScroll(scrollEvent(1816, 2632)));

      // The reader scrolls: nothing moves them after that.
      act(() => {
        if (inputKind === 'drag') list().props.onScrollBeginDrag(scrollEvent(1816, 2632));
        else if (inputKind === 'wheel') list().props.onWheel({ deltaY: -80 });
        else if (inputKind === 'touch') list().props.onTouchMove({});
        else list().props.onKeyDown({ key: 'PageUp' });
      });
      flashMock.scrollToOffset.mockClear();
      setRow(3, 1900, 400);
      act(() => list().props.onScroll(scrollEvent(900, 2632)));
      act(() => list().props.onCommitLayoutEffect());
      expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
      expect(list().props.initialScrollIndex).toBeUndefined();

      // An explicit app scroll (jump to newest) still works.
      act(() => ref.current!.scrollToEnd());
      expect(flashMock.scrollToOffset).toHaveBeenCalledTimes(1);
    } finally {
      platform.OS = 'android';
    }
  },
);

it('keeps a message landing whose row is still loading, then lands on that id when it arrives', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  // A link to m-5, outside the cached window m-20..m-21.
  let rows = [message('m-20'), message('m-21')];
  setRows([500, 500]);
  const render = () => (
    <RoomSendList preview={preview} data={rows} renderItem={() => null} landing={{ kind: 'message', id: 'm-5' }} />
  );
  act(() => { renderer = create(render()); });
  const list = () => renderer!.root.findByType('flash-list' as never);
  const lastOffset = () => flashMock.scrollToOffset.mock.lastCall?.[0].offset as number;
  // While the anchor read loads, the list rests at the newest cached rows.
  expect(list().props.initialScrollIndex).toBe(1);
  act(() => list().props.onCommitLayoutEffect());
  expect(lastOffset()).toBe(416);
  act(() => list().props.onScroll(scrollEvent(416, 1016)));

  // The anchor read opens a window around m-5: the landing finds it by id.
  rows = [message('m-4'), message('m-5'), message('m-6')];
  setRows([300, 400, 600]);
  act(() => renderer!.update(render()));
  act(() => list().props.onCommitLayoutEffect());
  expect(lastOffset()).toBe(316);
});

it('holds a tail landing below a tall newest row until the app scrolls elsewhere', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const ref = React.createRef<RoomSendListRef>();
  const onScroll = vi.fn();
  const rows = [message('one'), message('tall')];
  setRows([400, 1200]);
  act(() => {
    renderer = create(
      <RoomSendList ref={ref} preview={preview} data={rows} renderItem={() => null} landing={{ kind: 'tail' }} onScroll={onScroll} />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);
  const lastOffset = () => flashMock.scrollToOffset.mock.lastCall?.[0].offset as number;
  act(() => list().props.onCommitLayoutEffect());
  expect(lastOffset()).toBe(1016);
  act(() => list().props.onScroll(scrollEvent(1016)));

  // FlashList re-applying its index lands on the top of the tall row, not the
  // newest end. The landing puts it back without reporting a reader scroll.
  flashMock.scrollToOffset.mockClear();
  act(() => list().props.onScroll(scrollEvent(416)));
  expect(lastOffset()).toBe(1016);
  expect(onScroll.mock.lastCall?.[1]).toEqual({ layoutLag: true });
  act(() => list().props.onScroll(scrollEvent(1016)));

  // The server read adds newer rows. The commit's scroll can stop at the old
  // end before native has the new height; the native size report lands it.
  setRow(2, 1600, 300);
  flashMock.childHeight = 1900;
  flashMock.scrollToOffset.mockClear();
  act(() => list().props.onContentSizeChange(390, 1916));
  expect(lastOffset()).toBe(1316);
  act(() => list().props.onScroll(scrollEvent(1316, 1916)));

  // An app scroll elsewhere (the scrubber) ends the landing.
  act(() => ref.current!.scrollToOffset({ offset: 100 }));
  flashMock.scrollToOffset.mockClear();
  act(() => list().props.onScroll(scrollEvent(100)));
  act(() => list().props.onCommitLayoutEffect());
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
});

it('discards a departing preview cleanly on dispose and accepts the next visit after activate', async () => {
  const preview = new RoomSendPreview();
  await preview.show(message('first'));
  expect(preview.snapshot()?.message.id).toBe('first');
  preview.dispose();
  expect(preview.snapshot()).toBeNull();
  preview.activate();
  await preview.show(message('second'));
  expect(preview.snapshot()?.message.id).toBe('second');
  preview.remove('second');
  expect(preview.snapshot()).toBeNull();
});

it('passes keyboard lift behavior only to the native scroll component', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const ref = React.createRef<RoomSendListRef>();
  const render = () => <RoomSendList ref={ref} data={[]} preview={preview} pinTailOnLayout={() => true} keyboardOffset={24} />;
  try {
    act(() => { renderer = create(render()); });
    const list = () => renderer!.root.findByType('flash-list');
    expect(list().props.renderScrollComponent).toBe('KeyboardChatScrollView');
    expect(list().props.extraContentPadding).toBeUndefined();
    expect(list().props.offset).toBe(24);
    expect(list().props.keyboardLiftBehavior).toBe('whenAtEnd');
    act(() => list().props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
    act(() => list().props.onContentInsetChange({ bottom: 240 }));
    expect(ref.current?.getViewportHeight()).toBe(360);
    // The keyboard inset can arrive before the native scroll reaches it.
    // Intermediate frames must not jump ahead or flip readingHistory.
    const scroll = (y: number) => list().props.onScroll({ nativeEvent: {
      contentOffset: { y }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
    } });
    act(() => scroll(1260));
    flashMock.scrollToOffset.mockClear();
    act(() => scroll(1300));
    expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
    expect(list().props.keyboardLiftBehavior).toBe('whenAtEnd');
    expect(list().props.ScrollViewComponent).toBeDefined();
    platform.OS = 'ios';
    act(() => renderer!.update(render()));
    expect(list().props.ScrollViewComponent).toBeUndefined();
    expect(list().props.onContentInsetChange).toBeTypeOf('function');
    platform.OS = 'web';
    act(() => renderer!.update(render()));
    expect(list().props.renderScrollComponent).toBeUndefined();
  } finally {
    platform.OS = 'android';
  }
});

it('keeps the tail when the composer resizes the list', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const ref = React.createRef<RoomSendListRef>();
  let pinned = true;
  act(() => {
    renderer = create(<RoomSendList ref={ref} data={[message('old'), message('new')]} preview={new RoomSendPreview()}
      pinTailOnLayout={() => pinned} />);
  });
  const list = () => renderer!.root.findByType('flash-list');
  act(() => list().props.onScroll({ nativeEvent: {
    contentOffset: { y: 1200 }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
  } }));
  act(() => {
    list().props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list().props.onCommitLayoutEffect();
  });
  flashMock.scrollToOffset.mockClear();
  // A taller composer shortens the list by 80: the reader at the tail stays there.
  act(() => {
    list().props.onLayout({ nativeEvent: { layout: { height: 520 } } });
    list().props.onCommitLayoutEffect();
  });
  const [{ offset }] = flashMock.scrollToOffset.mock.lastCall!;
  expect(offset).toBe(ref.current!.getContentHeight() - 520);
  // A reader who scrolled away keeps their place.
  pinned = false;
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list().props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list().props.onCommitLayoutEffect();
  });
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
});

it('keeps native jumps, row visibility and keyboard lift in visible chronological coordinates', () => {
  const ref = React.createRef<RoomSendListRef>();
  const data = [message('old'), message('new')];
  const viewable = vi.fn();
  const onScroll = vi.fn();
  flashMock.layouts.set(0, { x: 0, y: 0, width: 390, height: 100, isHeightMeasured: true });
  flashMock.layouts.set(1, { x: 0, y: 520, width: 390, height: 100, isHeightMeasured: true });
  act(() => {
    renderer = create(<RoomSendList ref={ref} data={data} preview={new RoomSendPreview()}
      contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
      keyboardPinThreshold={8} onScroll={onScroll} onViewableItemsChanged={viewable} />);
  });
  const list = () => renderer!.root.findByType('flash-list');
  act(() => {
    list().props.onContentInsetChange({ bottom: 240 });
    list().props.onViewableItemsChanged({
      viewableItems: data.map((item, index) => ({ key: item.id, item, index, isViewable: true })),
      changed: [],
    });
  });
  expect(viewable.mock.lastCall?.[0].viewableItems.map((token: { key: string }) => token.key)).toEqual(['old']);
  act(() => list().props.onScroll({ nativeEvent: {
    contentOffset: { y: 1200 }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
  } }));
  expect(onScroll.mock.lastCall?.[0].nativeEvent.contentOffset.y).toBe(1200);
  expect(list().props.keyboardLiftBehavior).toBe('never');
  expect(ref.current?.getContentHeight()).toBe(1800);
  expect(ref.current?.getRowLayout('new')).toEqual({ y: 536, height: 100 });
  act(() => ref.current?.scrollToEnd());
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1440, animated: false, skipFirstItemOffset: true });
  // Center index 1 (y=536, height=100) inside visible viewport 360: 536 - (360 - 100) * 0.5 = 406.
  act(() => ref.current?.scrollToIndex({ index: 1, viewPosition: 0.5 }));
  expect(flashMock.scrollToIndex).not.toHaveBeenCalled();
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({ offset: 406, animated: false, skipFirstItemOffset: true });
});

it('remounts FlashList across cold 0 -> 5 unread open, keeps holdLanding alive through scrollController, and recovers short displaced offsets', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const ref = React.createRef<RoomSendListRef>();
  const offsetRef = { current: 0 };
  const hydrated: ChatDisplayMessage[] = [
    message('m-1', 'emptyproofBeta'), message('m-2', 'doubleproofBeta'),
    message('m-3', 'navproofBeta'), message('m-4', 'unrelatedproofBeta'),
    { id: 'join-5', text: '@fathom joined', timestamp: 1700, isUser: false, isSystemNotice: true, presentation: 'system' },
  ];
  let rows: ChatDisplayMessage[] = [];
  const adapter = phoneTranscriptList(() => ref.current, (id) => Boolean(ref.current?.isRowMeasured(id)), () => offsetRef, {
    row: (id) => ref.current?.getRowLayout(id),
    viewportHeight: () => ref.current?.getViewportHeight() ?? 640,
    contentHeight: () => ref.current?.getContentHeight() ?? 0,
  });
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    list: () => adapter, rows: () => rows, holdsLanding: () => true, schedule: () => {},
    rowIndex: (target, listRows) => listRows.findIndex((row) => row.id === target.messageId),
  });
  const pad = { paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 };
  const view = (data: ChatDisplayMessage[], landing: React.ComponentProps<typeof RoomSendList>['landing'], header: React.ReactElement | null = null) => (
    <RoomSendList ref={ref} preview={new RoomSendPreview()} data={data} landing={landing} ListHeaderComponent={header}
      contentContainerStyle={pad} renderItem={() => null}
      onLayoutCommitted={() => { if (controller.isLanding() || controller.isHoldingLanding()) controller.observeLayout(); }}
      onScroll={(event) => { offsetRef.current = event.nativeEvent.contentOffset.y; controller.observeScroll(); }} />
  );

  // Frame 1: cold empty open disables MVCP; Frame 2 hydrates 0 -> 5 with fresh FlashList + initialScrollIndex 4.
  flashMock.windowHeight = 640; flashMock.childHeight = 0; flashMock.firstItemOffset = 578;
  act(() => { renderer = create(view([], { kind: 'tail' })); });
  const list = () => renderer!.root.findByType('flash-list' as never);
  expect(flashMock.mounts).toEqual([{ initialScrollIndex: undefined, dataLength: 0, isInitialScrollComplete: true }]);
  expect(list().props.maintainVisibleContentPosition.disabled).toBe(true);

  rows = hydrated; flashMock.firstItemOffset = 16; flashMock.childHeight = 870;
  controller.request({ kind: 'firstUnread', messageId: 'join-5' });
  act(() => renderer!.update(view(hydrated, { kind: 'message', id: 'join-5' })));
  expect(flashMock.mounts).toHaveLength(2);
  expect(flashMock.mounts[1]).toEqual({ initialScrollIndex: 4, dataLength: 5, isInitialScrollComplete: false });
  expect(list().props.maintainVisibleContentPosition.disabled).toBe(false);

  // Opening scrollToIndex (unmeasured) and scrollToOffset (measured) keep holdLanding alive.
  for (const measured of [false, true]) {
    setRow(4, 800, 70, measured);
    flashMock.scrollToOffset.mockClear();
    act(() => list().props.onCommitLayoutEffect());
    expect(flashMock.scrollToOffset.mock.lastCall?.[0].offset).toBe(286);
  }

  // Short measured convergence (382 <= 640) with displaced offset (-528) snaps back to 0.
  setRows([100, 56, 58, 58, 54]);
  flashMock.scrollToOffset.mockClear();
  act(() => list().props.onScroll(scrollEvent(-528, 382, 640)));
  expect(flashMock.scrollToOffset.mock.lastCall?.[0].offset).toBe(0);

  // Transient header (older-history line) does not remount the populated FlashList.
  act(() => renderer!.update(view(hydrated, { kind: 'message', id: 'join-5' }, React.createElement('history-line'))));
  expect(flashMock.mounts).toHaveLength(2);

  // Explicit offset (scrubber) while content fits (every scroll clamps to 0) must still end
  // the opening hold so later older-history layout growth cannot yank back to the unread row.
  act(() => list().props.onScroll(scrollEvent(0, 382, 640)));
  act(() => controller.request({ kind: 'offset', offset: 0 }));
  rows = [message('older-1'), message('older-2'), ...hydrated];
  setRows([500, 500, 100, 56, 58, 58, 54]);
  flashMock.scrollToOffset.mockClear();
  act(() => renderer!.update(view(rows, { kind: 'message', id: 'join-5' })));
  act(() => list().props.onCommitLayoutEffect());
  act(() => list().props.onScroll(scrollEvent(0, 1382, 640)));
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
});
