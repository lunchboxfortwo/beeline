import { afterEach, expect, it, vi } from 'vitest';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ChatDisplayMessage } from './room-view-presentation';

const flashMock = vi.hoisted(() => ({
  scrollToOffset: vi.fn(),
  scrollToIndex: vi.fn(),
  layouts: new Map<number, { x: number; y: number; width: number; height: number; isHeightMeasured: boolean }>(),
  firstItemOffset: 16,
  windowHeight: 600,
  childHeight: 1744,
}));

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('../../modules/chat-chrome', () => ({ ChatChromeHost: 'ChatChromeHost' }));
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
    ReactMod.useImperativeHandle(ref, () => ({
      scrollToOffset: flashMock.scrollToOffset,
      scrollToIndex: flashMock.scrollToIndex,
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

import { IOSChatScrollView } from '@/ui/grammar-chat-keyboard';
import { RoomSendList, RoomSendPreview, type RoomSendListRef } from './room-send-list';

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
  flashMock.scrollToOffset.mockClear();
  flashMock.scrollToIndex.mockClear();
  flashMock.layouts.clear();
  flashMock.firstItemOffset = 16;
  flashMock.windowHeight = 600;
  flashMock.childHeight = 1744;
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
    disabled: false,
    startRenderingFromBottom: false,
  });

  // 0 -> 1: provisional message lands directly inside FlashList data without a separate header preview.
  let settled!: Promise<void>;
  act(() => {
    settled = preview.show(message('pending-1', 'Hello'));
  });
  await settled;
  expect(list().props.inverted).toBe(false);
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

  // Reconcile pending-2 -> server-2 (input data is newest-first: [server2, server1]).
  act(() => {
    preview.reconcile('pending-2', 'server-2');
  });
  const server2 = message('server-2', 'Second');
  act(() => {
    renderer!.update(
      <RoomSendList
        preview={preview}
        data={[server2, server1]}
        renderItem={renderItem}
        ListEmptyComponent={empty}
        contentContainerStyle={pad}
      />,
    );
  });
  expect(list().props.data.map((m: ChatDisplayMessage) => m.id)).toEqual(['server-1', 'server-2']);
  expect(list().props.keyExtractor(list().props.data[1], 1)).toBe('pending-2');
});

it('translates chronological scroll offsets, row layouts, index jumps, and start-reached history paging', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  const ref = React.createRef<RoomSendListRef>();
  const onScroll = vi.fn();
  const onEndReached = vi.fn();
  const newest = message('newest');
  const middle = message('middle');
  const oldest = message('oldest');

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
        data={[newest, middle, oldest]}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        onScroll={onScroll}
        onEndReached={onEndReached}
        onEndReachedThreshold={0.5}
      />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Chronological scroll at bottom (y = 1200 of 1800 in 600px viewport) -> tailOffset 0.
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
        contentOffset: expect.objectContaining({ y: 0 }),
      }),
    }),
  );

  // Already at bottom (1200): scrollToOffset({ offset: 0 }) is a deduplicated no-op.
  ref.current!.scrollToOffset({ offset: 0, animated: false });
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();

  // Scrolled up to chronological y = 400 -> tailOffset = 800.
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
        contentOffset: expect.objectContaining({ y: 800 }),
      }),
    }),
  );

  // Imperative tail-offset scroll (tailOffset 400 -> chronological 800).
  ref.current!.scrollToOffset({ offset: 400, animated: false });
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 800,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Imperative scrollToIndex: data index 1 (middle, viewPosition 1 = top) -> chron index 1, viewPosition 0.
  ref.current!.scrollToIndex({ index: 1, viewPosition: 1, animated: false });
  expect(flashMock.scrollToIndex).toHaveBeenLastCalledWith({
    index: 1,
    viewPosition: 0,
    animated: false,
  });

  // Measured row layout: middle chronTop = 16 + 784 = 800, height = 100 -> tailRowY = 1800 - 900 = 900.
  expect(ref.current!.getRowLayout('middle')).toEqual({ y: 900, height: 100 });
  expect(ref.current!.isRowMeasured('middle')).toBe(true);
  // Unmeasured row returns undefined.
  expect(ref.current!.getRowLayout('newest')).toBeUndefined();
  expect(ref.current!.isRowMeasured('newest')).toBe(false);

  // Older history paging triggers from FlashList's onStartReached (visual top).
  act(() => {
    list.props.onStartReached();
  });
  expect(onEndReached).toHaveBeenCalledOnce();
});

it('pins the tail synchronously on layout commit only while pinned, leaving scrolled-up readers untouched', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  let pinned = true;
  const onLayoutCommitted = vi.fn();

  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[message('two'), message('one')]}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        pinTailOnLayout={() => pinned}
        onLayoutCommitted={onLayoutCommitted}
      />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Pinned at tail: layout commit advances directly to bottom (1800 - 600 = 1200).
  act(() => {
    list.props.onCommitLayoutEffect();
  });
  expect(onLayoutCommitted).toHaveBeenCalledTimes(1);
  expect(flashMock.scrollToOffset).toHaveBeenCalledExactlyOnceWith({
    offset: 1200,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Reader scrolls up (pinned = false) and a live draft grows by +120pt at the bottom.
  pinned = false;
  flashMock.scrollToOffset.mockClear();
  flashMock.childHeight += 120;
  act(() => {
    list.props.onCommitLayoutEffect();
  });
  expect(onLayoutCommitted).toHaveBeenCalledTimes(2);
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
});

it('re-issues the tail scroll on onContentSizeChange when a commit-time scroll clamps without emitting onScroll', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();

  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[message('two'), message('one')]}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        pinTailOnLayout={() => true}
      />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Confirm the viewport is resting at the previous bottom (1800 - 600 = 1200).
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1200 },
        contentSize: { width: 390, height: 1800 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
  });
  flashMock.scrollToOffset.mockClear();

  // A live draft grows by +160pt: onCommitLayoutEffect fires before the native
  // ScrollView updates contentSize, so the commit-time scroll clamps at 1200
  // and emits NO onScroll event.
  flashMock.childHeight += 160;
  act(() => {
    list.props.onCommitLayoutEffect();
  });
  expect(flashMock.scrollToOffset).toHaveBeenCalledTimes(1);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1360,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Native contentSize catches up next: because 1360 was never confirmed via
  // onScroll, onContentSizeChange must issue the follow-up tail scroll.
  act(() => {
    list.props.onContentSizeChange(390, 1960);
  });
  expect(flashMock.scrollToOffset).toHaveBeenCalledTimes(2);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1360,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Once the ScrollView confirms the new bottom offset, subsequent callbacks
  // at the same height are deduplicated.
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1360 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
    list.props.onCommitLayoutEffect();
    list.props.onContentSizeChange(390, 1960);
  });
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
});

it('does not unpin on content-growth or viewport-shrink scroll lag, while still unpinning on real upward scrolls', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  let pinned = true;
  const reportedOffsets: number[] = [];

  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[message('two'), message('one')]}
        renderItem={() => null}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16, paddingTop: 40 }}
        pinTailOnLayout={() => pinned}
        onScroll={(event) => {
          const tailOffset = event.nativeEvent.contentOffset.y;
          reportedOffsets.push(tailOffset);
          pinned = tailOffset <= 24;
        }}
      />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Cold-open initialScrollIndex can land short of the final measured bottom
  // on the very first onScroll (nativeY = 1040 vs bottom 1200). That settle
  // lag must not unpin the reader and must immediately catch up to 1200.
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1040 },
        contentSize: { width: 390, height: 1800 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
  });
  expect(pinned).toBe(true);
  expect(reportedOffsets.at(-1)).toBe(0);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1200,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Confirm resting at the bottom (1800 - 600 = 1200).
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
  flashMock.scrollToOffset.mockClear();

  // Live draft grows by +160pt and emits an onScroll with the old nativeY
  // against the grown contentSize. That layout lag must not unpin the tail and
  // must trigger a catch-up scroll to the new bottom (1960 - 600 = 1360).
  flashMock.childHeight += 160;
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1200 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
  });
  expect(pinned).toBe(true);
  expect(reportedOffsets.at(-1)).toBe(0);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1360,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Confirm settling at 1360, then shrink the viewport by 56pt (thinking bar).
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1360 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
    list.props.onLayout({ nativeEvent: { layout: { width: 390, height: 544 } } });
  });
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1416,
    animated: false,
    skipFirstItemOffset: true,
  });

  // A real upward scroll decreases nativeY (1360 -> 1000) and unpins immediately.
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 1000 },
        contentSize: { width: 390, height: 1960 },
        layoutMeasurement: { width: 390, height: 544 },
      },
    });
  });
  expect(pinned).toBe(false);
  expect(reportedOffsets.at(-1)).toBe(416);
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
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
        ListFooterComponent={lead}
        contentContainerStyle={pad}
      />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);

  expect(list().props.ListHeaderComponent).toBe(lead);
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
        ListFooterComponent={lead}
        contentContainerStyle={pad}
      />,
    );
  });
  expect(list().props.ListHeaderComponent).toBe(lead);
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
        ListFooterComponent={lead}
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

it('opens populated transcripts with a tail-clamping viewOffset and suppresses initial tail scroll during landings', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const preview = new RoomSendPreview();
  let allowTail = true;
  act(() => {
    renderer = create(
      <RoomSendList
        preview={preview}
        data={[message('two'), message('one')]}
        renderItem={() => null}
        pinTailOnLayout={() => allowTail}
      />,
    );
  });
  const list = () => renderer!.root.findByType('flash-list' as never);
  expect(list().props.initialScrollIndex).toBe(1);
  expect(list().props.initialScrollIndexParams).toEqual({ viewOffset: 100_000 });

  allowTail = false;
  act(() => {
    renderer!.update(
      <RoomSendList
        preview={preview}
        data={[message('two'), message('one')]}
        renderItem={() => null}
        pinTailOnLayout={() => allowTail}
      />,
    );
  });
  expect(list().props.initialScrollIndex).toBeUndefined();
  expect(list().props.initialScrollIndexParams).toBeUndefined();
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

it('passes live chrome padding and keyboard lift behavior only to the native scroll component', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const padding = { value: 54 } as import('react-native-reanimated').SharedValue<number>;
  const preview = new RoomSendPreview();
  const ref = React.createRef<RoomSendListRef>();
  const render = () => <RoomSendList ref={ref} data={[]} preview={preview} pinTailOnLayout={() => true} extraContentPadding={padding} keyboardOffset={24} />;
  try {
    act(() => { renderer = create(render()); });
    const list = () => renderer!.root.findByType('flash-list');
    expect(list().props.renderScrollComponent).toBe('KeyboardChatScrollView');
    expect(list().props.extraContentPadding).toBe(padding);
    expect(list().props.offset).toBe(24);
    expect(list().props.keyboardLiftBehavior).toBe('whenAtEnd');
    expect(list().props.freeze).toBe(true);
    expect(list().props.onContentInsetChange).toBeUndefined();
    act(() => list().props.onNativeChromeInset({ bottom: 240 }));
    expect(ref.current?.getViewportHeight()).toBe(360);
    // Android reports the final inset before the native scroll reaches it.
    // A second intermediate frame must not jump ahead to the final offset.
    const scroll = (y: number) => list().props.onScroll({ nativeEvent: {
      contentOffset: { y }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
    } });
    act(() => scroll(1260));
    flashMock.scrollToOffset.mockClear();
    act(() => scroll(1300));
    expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
    expect(list().props.ScrollViewComponent).toBeDefined();
    expect(list().props.chromePadding).toBe(padding);
    platform.OS = 'ios';
    act(() => renderer!.update(render()));
    expect(list().props.ScrollViewComponent).toBe(IOSChatScrollView);
    expect(list().props.chromePadding).toBe(padding);
    expect(list().props.keyboardOffset).toBe(24);
    expect(list().props.freeze).toBeUndefined();
    expect(list().props.onContentInsetChange).toBeTypeOf('function');
    expect(list().props.extraContentPadding).toBe(padding);
    platform.OS = 'web';
    act(() => renderer!.update(render()));
    expect(list().props.renderScrollComponent).toBeUndefined();
    expect(list().props.extraContentPadding).toBeUndefined();
  } finally {
    platform.OS = 'android';
  }
});

it('keeps native jumps, row visibility and keyboard lift in visible transcript coordinates', () => {
  const ref = React.createRef<RoomSendListRef>();
  const padding = { value: 80 } as import('react-native-reanimated').SharedValue<number>;
  const data = [message('new'), message('old')];
  const viewable = vi.fn();
  const onScroll = vi.fn();
  flashMock.layouts.set(0, { x: 0, y: 0, width: 390, height: 100, isHeightMeasured: true });
  flashMock.layouts.set(1, { x: 0, y: 520, width: 390, height: 100, isHeightMeasured: true });
  act(() => {
    renderer = create(<RoomSendList ref={ref} data={data} preview={new RoomSendPreview()}
      extraContentPadding={padding} keyboardPinThreshold={8} onScroll={onScroll} onViewableItemsChanged={viewable} />);
  });
  const list = () => renderer!.root.findByType('flash-list');
  act(() => {
    list().props.onNativeChromeInset({ bottom: 240 });
    list().props.onViewableItemsChanged({
      viewableItems: [data[1], data[0]].map((item, index) => ({ key: item.id, item, index, isViewable: true })),
      changed: [],
    });
  });
  expect(viewable.mock.lastCall?.[0].viewableItems.map((token: { key: string }) => token.key)).toEqual(['old']);
  act(() => list().props.onScroll({ nativeEvent: {
    contentOffset: { y: 1200 }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
  } }));
  expect(onScroll.mock.lastCall?.[0].nativeEvent.contentOffset.y).toBe(240);
  expect(list().props.keyboardLiftBehavior).toBe('never');
  expect(ref.current?.getContentHeight()).toBe(1800);
  expect(ref.current?.getRowLayout('new')).toEqual({ y: 1164, height: 100 });
  act(() => ref.current?.scrollToEnd());
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({ offset: 1440, animated: false, skipFirstItemOffset: true });
  act(() => ref.current?.scrollToIndex({ index: 0, viewPosition: 0.5 }));
  expect(flashMock.scrollToIndex).toHaveBeenLastCalledWith({ index: 1, viewPosition: 0.5, viewOffset: 120, animated: false });
});
