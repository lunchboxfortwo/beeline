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
    renders: 0,
    mounts: [] as Array<{ initialScrollIndex: number | undefined; dataLength: number; isInitialScrollComplete: boolean }>,
    layouts: new Map<number, { x: number; y: number; width: number; height: number; isHeightMeasured: boolean }>(),
    firstItemOffset: 16,
    windowHeight: 600,
    childHeight: 1744,
  };
});

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('../app/(app)/beeline/chat/chat-surface-values', () => ({ TAIL_PIN_THRESHOLD: 8 }));
vi.mock('@/components/buzz/RoomUnreadControls', () => ({ RoomUnreadControls: () => null }));
vi.mock('@/components/buzz/StarPromptCard', () => ({ StarPromptCard: () => null }));
vi.mock('@/ui/grammar-overlay', () => ({ KeyboardChatControls: () => null }));
vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView' }));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Keyboard: { addListener: () => ({ remove() {} }) },
  PixelRatio: { getPixelSizeForLayoutSize: (size: number) => Math.round(size * 2) },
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
    flashMock.renders++;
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
      getAdjustmentMargin: () => 0,
      getFirstItemOffset: () => flashMock.firstItemOffset,
      getWindowSize: () => ({ width: 390, height: flashMock.windowHeight }),
      getChildContainerDimensions: () => ({ width: 390, height: flashMock.childHeight }),
    }));
    const render = props.renderItem as (info: { item: string; index: number }) => React.ReactNode;
    return ReactMod.createElement('flash-list', props, (props.data as string[]).map((item, index) => ReactMod.createElement(ReactMod.Fragment, { key: item }, render({ item, index }))));
  });
  return { FlashList };
});

vi.mock('tamagui', () => ({
  YStack: (props: Record<string, unknown>) => React.createElement('y-stack', props),
}));
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { RecyclerViewManager } from '@shopify/flash-list/dist/recyclerview/RecyclerViewManager';
import { useRecyclerViewController } from '@shopify/flash-list/dist/recyclerview/hooks/useRecyclerViewController';
import { TRANSCRIPT_TAIL_PADDING } from './room-bottom-chrome';
import { ChatSurfaceTranscript } from '../app/(app)/beeline/chat/ChatSurfaceTranscript';
import { useBoundDetection } from '@shopify/flash-list/dist/recyclerview/hooks/useBoundDetection';
import { useTranscriptRowState } from './transcript-row-identity';
import { RoomSendList, TranscriptCell } from './room-send-list';
import { createRoomTranscriptStore } from './room-transcript-store';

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

it('loads older history in a short room only when the reader taps the header', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  const loadEarlier = vi.fn();
  act(() => { renderer = create(<RoomSendList store={store} loadEarlier={loadEarlier} renderItem={() => null} />); });
  const list = () => renderer!.root.findByType('flash-list' as never);
  act(() => list().props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  act(() => list().props.onContentSizeChange(390, 230));
  const button = list().props.ListHeaderComponent.props.children[0];
  expect(button.props.label).toBe('Load earlier messages');
  expect(loadEarlier).toHaveBeenCalledTimes(0);
  act(() => button.props.onPress());
  expect(loadEarlier).toHaveBeenCalledTimes(1);
  act(() => list().props.onContentSizeChange(390, 1200));
  expect(list().props.ListHeaderComponent).toBeUndefined();
});

it.each([600, 1600])('follows arrivals only within the effective bottom boundary in a %i point host', height => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  let held = false;
  const view = (headAligned: boolean) => <RoomSendList store={store} isLandingHeld={() => held} headAligned={headAligned} keyboardPinThreshold={8} tailPadding={TRANSCRIPT_TAIL_PADDING} ListFooterComponent={<footer />} renderItem={() => null} />;
  act(() => { renderer = create(view(false)); });
  const list = () => renderer!.root.findByType('flash-list' as never);
  act(() => list().props.onLayout({ nativeEvent: { layout: { height } } }));
  const footer = list().props.ListFooterComponent;
  act(() => footer.props.onLayout?.({ nativeEvent: { layout: { height: 80 } } }));
  const scrollToEnd = vi.fn();
  let offset = 0;
  let checkBounds!: () => void;
  let rowsHeight = 3000;
  const manager = {
    getDataLength: () => 1,
    props: list().props, hasLayout: () => true, getIsFirstLayoutComplete: () => true,
    isOffsetProjectionEnabled: true, firstItemOffset: 0, getAbsoluteLastScrollOffset: () => offset,
    getWindowSize: () => ({ height, width: 390 }), getChildContainerDimensions: () => ({ height: rowsHeight, width: 390 }),
  };
  const scroller = { current: { scrollToEnd } };
  function BoundDetection() {
    checkBounds = useBoundDetection(manager as never, scroller as never).checkBounds;
    return null;
  }
  let detector: ReactTestRenderer;
  act(() => { detector = create(<BoundDetection />); });
  for (const inset of [0, 300, 0]) {
    act(() => list().props.onContentInsetChange({ bottom: inset }));
    const config = list().props.maintainVisibleContentPosition;
    expect(config.startRenderingFromBottom).toBe(true);
    expect(config.animateAutoScrollToBottom).toBe(false);
    manager.props = { ...manager.props, maintainVisibleContentPosition: config };
    act(() => detector.update(<BoundDetection />));
    for (const distance of [7, 12, 100]) {
      offset = rowsHeight + TRANSCRIPT_TAIL_PADDING + 80 - (height - inset) - distance;
      checkBounds();
      manager.props = { ...manager.props, data: [...manager.props.data, 'arrival'] };
      act(() => detector.update(<BoundDetection />));
      act(() => vi.runAllTimers());
      expect(scrollToEnd).toHaveBeenCalledTimes(distance <= 8 ? 1 : 0);
      scrollToEnd.mockClear();
    }
  }
  // Taking a landing between the arrival and the queued animation frame cancels follow.
  offset = rowsHeight + TRANSCRIPT_TAIL_PADDING + 80 - height;
  checkBounds();
  manager.props = { ...manager.props, data: [...manager.props.data, 'while-landing'] };
  act(() => detector.update(<BoundDetection />));
  held = true;
  act(() => vi.runAllTimers());
  expect(scrollToEnd).not.toHaveBeenCalled();
  rowsHeight = 200;
  const margin = RecyclerViewManager.prototype.getAdjustmentMargin.call(manager as never);
  expect(rowsHeight + margin + TRANSCRIPT_TAIL_PADDING + 80).toBe(height);
  act(() => detector.unmount());
  act(() => renderer!.update(view(true)));
  expect(list().props.maintainVisibleContentPosition.startRenderingFromBottom).toBe(false);
});

it('keeps the transcript subtree stationary through ten interactive keyboard frames', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  const commits = vi.fn();
  const props = {
    transcriptStore: store, hasTranscriptMessages: true, renderItem: () => null,
    starPrompt: {}, scrollController: { isLanding: () => false, isHoldingLanding: () => false },
    phoneListHeightRef: { current: 0 },
  } as unknown as React.ComponentProps<typeof ChatSurfaceTranscript>;
  act(() => { renderer = create(<React.Profiler id="transcript" onRender={commits}>
    <ChatSurfaceTranscript {...props} />
  </React.Profiler>); });
  const list = renderer!.root.findByType('flash-list' as never);
  act(() => list.props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  const renders = flashMock.renders;
  commits.mockClear();
  for (let frame = 1; frame <= 10; frame++) {
    act(() => list.props.onContentInsetChange({ bottom: frame * 25 }));
  }
  expect(props.phoneListHeightRef.current).toBe(350);
  expect(commits).not.toHaveBeenCalled();
  expect(flashMock.renders).toBe(renders);
});

it('clips native visibility at the keyboard inset and restores the tail on dismissal', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('upper'), message('lower')]);
  flashMock.firstItemOffset = 0;
  for (const [index, y] of [100, 400].entries()) {
    flashMock.layouts.set(index, { x: 0, y, width: 300, height: 60, isHeightMeasured: true });
  }
  const visible = vi.fn();
  act(() => { renderer = create(<RoomSendList store={store} renderItem={() => null} onViewableItemsChanged={visible} />); });
  const list = renderer!.root.findByType('flash-list' as never);
  const tokens = ['upper', 'lower'].map((id, index) => ({ item: id, key: id, index, isViewable: true }));
  act(() => {
    list.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list.props.onViewableItemsChanged({ viewableItems: tokens, changed: tokens });
    list.props.onScrollBeginDrag({ nativeEvent: {} });
    list.props.onContentInsetChange({ bottom: 250 });
    for (let y = 0; y < 10; y++) list.props.onScroll({ nativeEvent: { contentOffset: { y }, layoutMeasurement: { height: 600 } } });
    expect(visible).toHaveBeenCalledTimes(1);
    list.props.onMomentumScrollEnd({ nativeEvent: {} });
  });
  expect(visible.mock.lastCall?.[0].viewableItems.map((t: any) => t.item.id)).toEqual(['upper']);
  act(() => { list.props.onContentInsetChange({ bottom: 0 }); list.props.onViewableItemsChanged({ viewableItems: tokens }); });
  expect(visible.mock.lastCall?.[0].viewableItems.map((t: any) => t.item.id)).toEqual(['upper', 'lower']);
});

it('starts a cold long thread at the newest row when the first page arrives', () => {
  const store = createRoomTranscriptStore();
  act(() => { renderer = create(<RoomSendList store={store} headAligned renderItem={() => null} />); });
  act(() => store.projectTranscriptRows(Array.from({ length: 50 }, (_, index) => message(String(index)))));
  expect(flashMock.mounts.at(-1)).toMatchObject({ dataLength: 50, initialScrollIndex: 49 });
});

it('recycles the row host while clearing its disclosure and ignoring a late update', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('old'), message('new')]);
  let mounts = 0;
  let toggle!: (open: boolean) => void;
  function Disclosure() {
    const [open, setOpen] = useTranscriptRowState(false);
    toggle = setOpen;
    React.useEffect(() => { mounts++; }, []);
    return React.createElement('disclosure', { open });
  }
  const render = () => <Disclosure />;
  const cell = (id: string) => <TranscriptCell store={store} rowId={id} renderItem={render} />;
  act(() => { renderer = create(cell('old')); });
  const previous = toggle;
  act(() => previous(true));
  expect(renderer!.root.findByType('disclosure').props.open).toBe(true);
  act(() => renderer!.update(cell('new')));
  act(() => previous(true));
  expect(mounts).toBe(1);
  expect(renderer!.root.findByType('disclosure').props.open).toBe(false);
});

it('reconciles rotation reflow from geometry updates even after many delayed frames, preserves scrolled-up position, and cancels on drag', () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('older'), message('tail')]);
  const onHostShrink = vi.fn();
  const onScroll = vi.fn();
  act(() => {
    renderer = create(
      <RoomSendList store={store} onHostShrink={onHostShrink} onScroll={onScroll} renderItem={() => null} />,
    );
  });
  const list = renderer!.root.findByType('flash-list' as never);

  // Initial landscape layout with keyboard inset, reader pinned at tail.
  // Ordinary keyboard inset changes outside rotation must not call onHostShrink.
  act(() => {
    list.props.onLayout({ nativeEvent: { layout: { width: 815, height: 176 } } });
    list.props.onContentSizeChange(815, 1100);
    list.props.onContentInsetChange({ bottom: 240 });
  });
  expect(onHostShrink).not.toHaveBeenCalled();

  // Rotate landscape -> portrait: host height grows and width narrows.
  act(() => {
    list.props.onLayout({ nativeEvent: { layout: { width: 411, height: 567 } } });
  });
  expect(onHostShrink).toHaveBeenCalledTimes(1);

  // Advance well beyond any fixed 3-frame window (20 frames / 320ms) before native reflow settles.
  act(() => { vi.advanceTimersByTime(320); });

  // An intermediate scroll with the new portrait viewport height and OLD landscape
  // content height looks like dist === 0, but must NOT end reconciliation before
  // delayed content reflow arrives.
  act(() => {
    list.props.onScroll({
      nativeEvent: { contentOffset: { y: 1100 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 567 } },
    });
  });
  expect(onScroll).not.toHaveBeenCalled();

  // A delayed transient off-tail scroll arriving after 20 frames must also not unpin the reader.
  act(() => {
    list.props.onScroll({
      nativeEvent: { contentOffset: { y: 1100 }, contentSize: { height: 2400 }, layoutMeasurement: { height: 567 } },
    });
  });
  expect(onScroll).not.toHaveBeenCalled();

  // Delayed content reflow and delayed inset update still trigger tail follow.
  act(() => {
    list.props.onContentSizeChange(411, 2400);
    list.props.onContentInsetChange({ bottom: 287 });
  });
  expect(onHostShrink).toHaveBeenCalledTimes(3);

  // Once the scroll arrives at the settled portrait tail, geometry reconciliation completes and scrolls resume.
  act(() => {
    list.props.onScroll({
      nativeEvent: { contentOffset: { y: 2120 }, contentSize: { height: 2400 }, layoutMeasurement: { height: 567 } },
    });
  });
  expect(onScroll).toHaveBeenCalledTimes(1);

  // Reader scrolls up into history; rotating again must NOT pull them back to the tail.
  onHostShrink.mockClear();
  onScroll.mockClear();
  act(() => {
    list.props.onScrollBeginDrag({ nativeEvent: {} });
    list.props.onScroll({
      nativeEvent: { contentOffset: { y: 400 }, contentSize: { height: 2400 }, layoutMeasurement: { height: 567 } },
    });
    list.props.onScrollEndDrag({ nativeEvent: { velocity: { y: 0 } } });
  });
  expect(onScroll).toHaveBeenCalledTimes(1);
  act(() => {
    list.props.onLayout({ nativeEvent: { layout: { width: 815, height: 176 } } });
    list.props.onContentSizeChange(815, 1100);
    list.props.onContentInsetChange({ bottom: 240 });
  });
  expect(onHostShrink).not.toHaveBeenCalled();

  // A user drag cancels an active tail rotation reconciliation immediately.
  onScroll.mockClear();
  act(() => {
    list.props.onScroll({
      nativeEvent: { contentOffset: { y: 1100 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 176 } },
    });
    list.props.onLayout({ nativeEvent: { layout: { width: 411, height: 567 } } });
    list.props.onScrollBeginDrag({ nativeEvent: {} });
    list.props.onScroll({
      nativeEvent: { contentOffset: { y: 400 }, contentSize: { height: 2400 }, layoutMeasurement: { height: 567 } },
    });
  });
  expect(onScroll).toHaveBeenCalledTimes(2);
});

it.each([
  { name: 'chat', headAligned: false, initialScrollIndex: undefined },
  { name: 'long thread', headAligned: true, initialScrollIndex: 49 },
])('lands $name at true bottom through tall last row measurement and keeps autoscroll pinned until drag (chat-open-tip-2)', ({ headAligned, initialScrollIndex }) => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const data = Array.from({ length: 50 }, (_, i) => `m-${i}`);
  const props = {
    data, horizontal: false, keyExtractor: (id: string) => id,
    initialScrollIndex,
    maintainVisibleContentPosition: {
      startRenderingFromBottom: !headAligned,
      initialScrollToEnd: true,
      trailingOffset: 36,
      autoscrollToBottomThreshold: 32 / 600,
      animateAutoScrollToBottom: false,
    },
  };
  const manager = new RecyclerViewManager(props as never);
  manager.updateLayoutParams({ width: 390, height: 600 }, 16);
  const makeLayouts = (lastHeight: number) => data.map((_, index) => ({
    index, dimensions: { width: 390, height: index === 49 ? lastHeight : 80 },
  }));
  manager.modifyChildrenLayout(makeLayouts(760), data.length);
  (manager as any).isFirstLayoutComplete = true;

  const scrolledTo: number[] = [];
  const scrollToEnd = vi.fn();
  const scrollViewRef = {
    current: {
      scrollTo: ({ y }: { y: number }) => {
        scrolledTo.push(y);
        manager.updateScrollOffset(y);
      },
      scrollToEnd,
    },
  };
  const scrollAnchorRef = { current: { scrollBy: vi.fn() } };
  let ctrl!: ReturnType<typeof useRecyclerViewController<string>>;
  let bounds!: ReturnType<typeof useBoundDetection<string>>;
  function Harness() {
    ctrl = useRecyclerViewController(manager as never, { current: null } as never, scrollViewRef as never, scrollAnchorRef as never);
    bounds = useBoundDetection(manager as never, scrollViewRef as never);
    return null;
  }
  act(() => { renderer = create(<Harness />); });
  act(() => { ctrl.applyInitialScrollIndex(); bounds.checkBounds(); });
  act(() => vi.advanceTimersByTime(150));
  // 49 * 80 + 760 + 16 (firstItemOffset) + 36 (trailingOffset) - 600 = 4132 (NOT layout(49).y = 3920 + 16)
  expect(scrolledTo.at(-1)).toBe(4132);

  // Even past 100ms, further opening measurement growth keeps settling to true bottom before first user drag.
  manager.modifyChildrenLayout(makeLayouts(960), data.length);
  act(() => { ctrl.applyInitialScrollIndex(); bounds.checkBounds(); });
  act(() => vi.runAllTimers());
  expect(scrolledTo.at(-1)).toBe(4332);

  // Subsequent authoritative append sees isNearBottom === true and calls scrollToEnd.
  manager.updateProps({ ...props, data: [...data, 'm-50'] } as never);
  act(() => { renderer!.update(<Harness />); });
  act(() => vi.runAllTimers());
  expect(scrollToEnd).toHaveBeenCalledOnce();
  scrollToEnd.mockClear();

  // If an authoritative append queues scrollToEnd and a drag cancels tail settling before
  // the queued frame runs, the stale bottom-follow frame must not fire.
  act(() => bounds.checkBounds());
  manager.updateProps({ ...props, data: [...data, 'm-50', 'm-51'] } as never);
  act(() => { renderer!.update(<Harness />); });
  act(() => ctrl.cancelTailLanding());
  act(() => vi.runAllTimers());
  expect(scrollToEnd).not.toHaveBeenCalled();

  // Later layout commits after drag never yank back to bottom.
  scrolledTo.length = 0;
  manager.modifyChildrenLayout(makeLayouts(1100), data.length);
  act(() => ctrl.applyInitialScrollIndex());
  expect(scrolledTo).toEqual([]);

  // After returning near bottom, another drag starting before a queued follow frame also cancels it.
  manager.updateScrollOffset(manager.getTailScrollOffset());
  act(() => bounds.checkBounds());
  manager.updateProps({ ...props, data: [...data, 'm-50', 'm-51', 'm-52'] } as never);
  act(() => { renderer!.update(<Harness />); });
  act(() => ctrl.cancelTailLanding());
  act(() => vi.runAllTimers());
  expect(scrollToEnd).not.toHaveBeenCalled();

  // Without an intervening drag, returning near bottom resumes autoscroll on the next arrival.
  manager.updateScrollOffset(manager.getTailScrollOffset());
  act(() => bounds.checkBounds());
  manager.updateProps({ ...props, data: [...data, 'm-50', 'm-51', 'm-52', 'm-53'] } as never);
  act(() => { renderer!.update(<Harness />); });
  act(() => vi.runAllTimers());
  expect(scrollToEnd).toHaveBeenCalledOnce();
});

it('keeps exact top-of-target initialScrollIndex for message jumps without tail override', () => {
  vi.useFakeTimers();
  const data = Array.from({ length: 50 }, (_, i) => `m-${i}`);
  const props = {
    data, horizontal: false, keyExtractor: (id: string) => id,
    initialScrollIndex: 20,
    maintainVisibleContentPosition: {
      startRenderingFromBottom: false,
      initialScrollToEnd: false,
      trailingOffset: 36,
    },
  };
  const manager = new RecyclerViewManager(props as never);
  manager.updateLayoutParams({ width: 390, height: 600 }, 16);
  manager.modifyChildrenLayout(data.map((_, index) => ({ index, dimensions: { width: 390, height: 80 } })), data.length);
  (manager as any).isFirstLayoutComplete = true;
  const scrolledTo: number[] = [];
  const scrollViewRef = { current: { scrollTo: ({ y }: { y: number }) => scrolledTo.push(y) } };
  let ctrl!: ReturnType<typeof useRecyclerViewController<string>>;
  function Harness() {
    ctrl = useRecyclerViewController(manager as never, { current: null } as never, scrollViewRef as never, { current: { scrollBy: vi.fn() } } as never);
    return null;
  }
  act(() => { renderer = create(<Harness />); });
  act(() => ctrl.applyInitialScrollIndex());
  // Index 20 top = 20 * 80 = 1600 + 16 (firstItemOffset) = 1616
  expect(scrolledTo).toEqual([1616]);
});

it('sets initialScrollToEnd on RoomSendList for chat/thread tails and disables it for message jumps', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('a'), message('b')]);
  act(() => { renderer = create(<RoomSendList store={store} landing={{ kind: 'tail' }} renderItem={() => null} />); });
  expect(renderer!.root.findByType('flash-list' as never).props.maintainVisibleContentPosition.initialScrollToEnd).toBe(true);
  act(() => { renderer!.update(<RoomSendList store={store} headAligned landing={{ kind: 'tail' }} renderItem={() => null} />); });
  expect(renderer!.root.findByType('flash-list' as never).props.maintainVisibleContentPosition.initialScrollToEnd).toBe(true);
  act(() => { renderer!.update(<RoomSendList store={store} landing={{ kind: 'message', id: 'a' }} renderItem={() => null} />); });
  expect(renderer!.root.findByType('flash-list' as never).props.maintainVisibleContentPosition.initialScrollToEnd).toBe(false);
});

it('keeps FlashList unrendered and prop objects stable when unread controls update', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  const baseProps = {
    desktopTranscript: false,
    desktopExperience: false,
    isArchived: false,
    transcriptStore: store,
    hasTranscriptMessages: true,
    renderItem: () => null,
    starPrompt: {},
    scrollController: { isLanding: () => false, isHoldingLanding: () => false },
    phoneListHeightRef: { current: 0 },
    newMessageBadgeCount: 0,
    newestJumpDiscShown: false,
  } as unknown as React.ComponentProps<typeof ChatSurfaceTranscript>;
  act(() => { renderer = create(<ChatSurfaceTranscript {...baseProps} />); });
  const initialList = renderer!.root.findByType('flash-list' as never);
  const initialContainer = initialList.props.contentContainerStyle;
  const initialMvcp = initialList.props.maintainVisibleContentPosition;
  const rendersBefore = flashMock.renders;

  act(() => { renderer!.update(<ChatSurfaceTranscript {...baseProps} newMessageBadgeCount={3} newestJumpDiscShown />); });
  act(() => { renderer!.update(<ChatSurfaceTranscript {...baseProps} newMessageBadgeCount={0} newestJumpDiscShown={false} />); });

  const afterList = renderer!.root.findByType('flash-list' as never);
  expect(flashMock.renders).toBe(rendersBefore);
  expect(afterList.props.contentContainerStyle).toBe(initialContainer);
  expect(afterList.props.maintainVisibleContentPosition).toBe(initialMvcp);
});

it.each([
  { name: 'normal newest message', lastHeight: 80 },
  { name: 'tall newest message exceeding effective viewport', lastHeight: 420 },
])('scrollToEnd lands at the true bottom with keyboard inset for a $name without dipping short', async ({ lastHeight }) => {
  vi.useFakeTimers();
  const data = Array.from({ length: 50 }, (_, i) => `m-${i}`);
  const inset = 300;
  const props = {
    data, horizontal: false, keyExtractor: (id: string) => id,
    maintainVisibleContentPosition: {
      startRenderingFromBottom: true,
      initialScrollToEnd: false,
      trailingOffset: TRANSCRIPT_TAIL_PADDING,
      autoscrollBottomInset: inset,
      animateAutoScrollToBottom: false,
    },
  };
  const manager = new RecyclerViewManager(props as never);
  manager.updateLayoutParams({ width: 390, height: 600 }, 16);
  const layouts = data.map((_, index) => ({
    index, dimensions: { width: 390, height: index === 49 ? lastHeight : 80 },
  }));
  manager.modifyChildrenLayout(layouts, data.length);
  (manager as any).isFirstLayoutComplete = true;
  // Scroll up into history so lastIndex (49) is not in engagedIndices.
  manager.updateScrollOffset(0);
  expect(manager.getEngagedIndices().includes(49)).toBe(false);

  const expectedBottom = 49 * 80 + lastHeight + 16 + TRANSCRIPT_TAIL_PADDING - (600 - inset);
  expect(manager.getMaxScrollOffset()).toBe(expectedBottom);
  expect(manager.getTailScrollOffset()).toBe(expectedBottom);

  const scrolledTo: number[] = [];
  const scrollToEnd = vi.fn();
  const scrollViewRef = {
    current: {
      scrollTo: ({ y }: { y: number }) => {
        scrolledTo.push(y);
        manager.updateScrollOffset(y);
      },
      scrollToEnd,
    },
  };
  let ctrl!: ReturnType<typeof useRecyclerViewController<string>>;
  function Harness() {
    ctrl = useRecyclerViewController(manager as never, { current: null } as never, scrollViewRef as never, { current: { scrollBy: vi.fn() } } as never);
    React.useLayoutEffect(() => { ctrl.applyOffsetCorrection(); });
    return null;
  }
  act(() => { renderer = create(<Harness />); });
  let done!: Promise<void>;
  act(() => { done = Promise.resolve(ctrl.handlerMethods.scrollToEnd({ animated: false })); });
  await act(async () => {
    await vi.runAllTimersAsync();
    await done;
  });
  // Before the deferred native scrollToEnd runs, scrollToIndex must land at the exact bottom
  // including autoscrollBottomInset and trailingOffset (never short by inset).
  expect(scrolledTo.at(-1)).toBe(expectedBottom);
  expect(scrollToEnd).toHaveBeenCalledOnce();
});

it('accounts for getAdjustmentMargin in short chats when the keyboard opens and when scrolled up', () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const data = ['m-0', 'm-1'];
  let inset = 300;
  const props = {
    data, horizontal: false, keyExtractor: (id: string) => id,
    maintainVisibleContentPosition: {
      startRenderingFromBottom: true,
      initialScrollToEnd: true,
      trailingOffset: TRANSCRIPT_TAIL_PADDING,
      autoscrollToBottomThreshold: 24 / 300,
      get autoscrollBottomInset() { return inset; },
      animateAutoScrollToBottom: false,
    },
  };
  const manager = new RecyclerViewManager(props as never);
  manager.updateLayoutParams({ width: 390, height: 600 }, 16);
  manager.modifyChildrenLayout(
    [{ index: 0, dimensions: { width: 390, height: 75 } }, { index: 1, dimensions: { width: 390, height: 75 } }],
    data.length,
  );
  (manager as any).isFirstLayoutComplete = true;

  // 600 - 150 - 16 - TRANSCRIPT_TAIL_PADDING (8) = 426 adjustment margin; total content height = 600.
  expect(manager.getAdjustmentMargin()).toBe(600 - 150 - 16 - TRANSCRIPT_TAIL_PADDING);
  expect(manager.getTailScrollOffset()).toBe(300);
  expect(manager.getMaxScrollOffset()).toBe(300);

  const scrolledTo: number[] = [];
  const scrollToEnd = vi.fn();
  const scrollViewRef = {
    current: {
      scrollTo: ({ y }: { y: number }) => {
        scrolledTo.push(y);
        manager.updateScrollOffset(y);
      },
      scrollToEnd,
    },
  };
  let ctrl!: ReturnType<typeof useRecyclerViewController<string>>;
  let bounds!: ReturnType<typeof useBoundDetection<string>>;
  function Harness() {
    ctrl = useRecyclerViewController(manager as never, { current: null } as never, scrollViewRef as never, { current: { scrollBy: vi.fn() } } as never);
    bounds = useBoundDetection(manager as never, scrollViewRef as never);
    return null;
  }
  act(() => { renderer = create(<Harness />); });
  act(() => { ctrl.applyInitialScrollIndex(); bounds.checkBounds(); });
  act(() => vi.runAllTimers());
  // Short chat with 300pt keyboard inset must stay scrolled to 300 (never slammed back to 0).
  expect(scrolledTo.at(-1)).toBe(300);

  // Scrolled up to offset 0 while keyboard is open (300pt away from tail) must not autoscroll.
  act(() => { ctrl.cancelTailLanding(); manager.updateScrollOffset(0); bounds.checkBounds(); });
  manager.updateProps({ ...props, data: [...data, 'm-2'] } as never);
  act(() => { renderer!.update(<Harness />); });
  act(() => vi.runAllTimers());
  expect(scrollToEnd).not.toHaveBeenCalled();

  // Keyboard closes: tail offset returns cleanly to 0.
  inset = 0;
  expect(manager.getTailScrollOffset()).toBe(0);
});
