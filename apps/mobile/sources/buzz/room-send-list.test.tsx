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
    scrollToEnd: vi.fn(),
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
      scrollToEnd: flashMock.scrollToEnd,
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

import { ChatSurfaceTranscript } from '../app/(app)/beeline/chat/ChatSurfaceTranscript';
import { useBoundDetection } from '@shopify/flash-list/dist/recyclerview/hooks/useBoundDetection';
import { createTranscriptPositions } from './transcript-positions';
import { useTranscriptRowState } from './transcript-row-identity';
import { RoomSendList, TranscriptCell, useOlderPageHold } from './room-send-list';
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

function transcript(store = createRoomTranscriptStore(), extra: Record<string, unknown> = {}) {
  const props = {
    transcriptStore: store, hasTranscriptMessages: store.getState().orderedIds.length > 0, renderItem: () => null,
    starPrompt: {}, transcriptPositions: createTranscriptPositions(), allowOlderHistoryRef: { current: false },
    loadOlderTranscriptMessages: vi.fn(), retryOlderTranscriptMessages: vi.fn(),
    navigation: {
      listRef: { current: null }, initialRowId: undefined, onLoad: vi.fn(), observeScroll: vi.fn(),
      readerScrolled: vi.fn(), isJumping: () => false, isReaderScrolling: () => false, followTail: vi.fn(),
    },
    ...extra,
  } as unknown as React.ComponentProps<typeof ChatSurfaceTranscript>;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  return { props, list: () => renderer!.root.findByType('flash-list' as never) };
}

it('opens at the newest row and follows arrivals only within the pin threshold', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('a'), message('b')]);
  const { list } = transcript(store);
  expect(list().props.initialScrollIndex).toBeUndefined();
  expect(list().props.maintainVisibleContentPosition).toEqual({
    startRenderingFromBottom: true, autoscrollToBottomThreshold: 0, animateAutoScrollToBottom: false,
  });
  act(() => list().props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  expect(list().props.maintainVisibleContentPosition.autoscrollToBottomThreshold).toBe(8 / 600);
});

it('opens a message jump on its row', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('a'), message('b'), message('c')]);
  act(() => { renderer = create(<RoomSendList store={store} initialRowId="b" followThreshold={0} renderItem={() => null} />); });
  // It opens on the target's head row, then its body.
  expect(flashMock.mounts.at(-1)).toMatchObject({ dataLength: 6, initialScrollIndex: 2 });
});

it('starts a cold room on its first page when it arrives', () => {
  const store = createRoomTranscriptStore();
  act(() => { renderer = create(<RoomSendList store={store} followThreshold={0} renderItem={() => null} />); });
  act(() => store.projectTranscriptRows(Array.from({ length: 50 }, (_, index) => message(String(index)))));
  expect(flashMock.mounts.at(-1)).toMatchObject({ dataLength: 100, initialScrollIndex: undefined });
  expect(renderer!.root.findByType('flash-list' as never).props.maintainVisibleContentPosition.startRenderingFromBottom).toBe(true);
});

it('loads one older page in a short chat without a gesture, then waits for the reader', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  const { props, list } = transcript(store);
  const load = props.loadOlderTranscriptMessages as ReturnType<typeof vi.fn>;
  act(() => list().props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  act(() => list().props.onContentSizeChange(390, 230));
  act(() => list().props.onStartReached());
  act(() => list().props.onStartReached());
  expect(load).toHaveBeenCalledTimes(1);
  act(() => list().props.onContentSizeChange(390, 1200));
  act(() => list().props.onStartReached());
  expect(load).toHaveBeenCalledTimes(1);
  const retry = props.retryOlderTranscriptMessages as ReturnType<typeof vi.fn>;
  act(() => list().props.onScrollBeginDrag({ nativeEvent: {} }));
  act(() => list().props.onStartReached());
  act(() => list().props.onStartReached());
  expect(load).toHaveBeenCalledTimes(1);
  expect(retry).toHaveBeenCalledTimes(1);
});

it('loads a page when a reader scrolls up inside the start zone the list opened in, and retries after a failed page', () => {
  // The real FlashList bounds hook, fed the transcript's own props.
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows(Array.from({ length: 20 }, (_, index) => message(String(index))));
  const { props, list } = transcript(store);
  const load = props.loadOlderTranscriptMessages as ReturnType<typeof vi.fn>;
  const retry = props.retryOlderTranscriptMessages as ReturnType<typeof vi.fn>;
  act(() => list().props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  act(() => list().props.onContentSizeChange(390, 3000));
  const geometry = { offset: 200 };
  const manager = {
    get props() { return list().props; },
    getIsFirstLayoutComplete: () => true,
    hasLayout: () => true,
    getAbsoluteLastScrollOffset: () => geometry.offset,
    getChildContainerDimensions: () => ({ width: 390, height: 3000 }),
    getWindowSize: () => ({ width: 390, height: 600 }),
    firstItemOffset: 0,
    isOffsetProjectionEnabled: true,
    ignoreScrollEvents: false,
  };
  let checkBounds!: () => void;
  function Bounds() {
    checkBounds = useBoundDetection(manager as never, { current: null } as never).checkBounds;
    return null;
  }
  const scroll = (y: number) => {
    geometry.offset = y;
    list().props.onScroll({ nativeEvent: { contentOffset: { y }, contentSize: { height: 3000 }, layoutMeasurement: { height: 600 } } });
    checkBounds();
  };
  let bounds!: ReactTestRenderer;
  act(() => { bounds = create(<Bounds />); });
  try {
    // The list opens just inside the start zone: FlashList asks once, before any reader gesture.
    act(() => scroll(200));
    expect(load).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    // The reader scrolls up without leaving the zone; FlashList does not ask again.
    act(() => list().props.onScrollBeginDrag({ nativeEvent: {} }));
    act(() => scroll(120));
    act(() => scroll(40));
    expect(retry).toHaveBeenCalledTimes(1);
    // That page failed. The next upward scroll asks again, which retries it.
    act(() => list().props.onScrollBeginDrag({ nativeEvent: {} }));
    act(() => scroll(0));
    expect(retry).toHaveBeenCalledTimes(2);
    expect(load).not.toHaveBeenCalled();
  } finally {
    act(() => bounds.unmount());
  }
});

it('keeps the transcript subtree stationary through ten interactive keyboard frames', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  const commits = vi.fn();
  const { props } = transcript(store);
  act(() => renderer!.update(<React.Profiler id="transcript" onRender={commits}><ChatSurfaceTranscript {...props} /></React.Profiler>));
  const list = renderer!.root.findByType('flash-list' as never);
  act(() => list.props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  const renders = flashMock.renders;
  commits.mockClear();
  for (let frame = 1; frame <= 10; frame++) {
    act(() => list.props.onContentInsetChange({ bottom: frame * 25 }));
  }
  expect(commits).not.toHaveBeenCalled();
  expect(flashMock.renders).toBe(renders);
});

it('does not report rows under the keyboard as read, and reports them again when it closes', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('upper'), message('lower')]);
  flashMock.firstItemOffset = 0;
  for (const [index, y] of [100, 400].entries()) {
    flashMock.layouts.set(index, { x: 0, y, width: 300, height: 60, isHeightMeasured: true });
  }
  const visible = vi.fn();
  act(() => { renderer = create(<RoomSendList store={store} followThreshold={0} renderItem={() => null} onViewableItemsChanged={visible} />); });
  const list = renderer!.root.findByType('flash-list' as never);
  const tokens = ['upper', 'lower'].map((id, index) => ({ item: id, key: id, index, isViewable: true }));
  act(() => {
    list.props.onContentInsetChange({ bottom: 250 });
    list.props.onScroll({ nativeEvent: { contentOffset: { y: 0 }, contentSize: { height: 700 }, layoutMeasurement: { height: 600 } } });
    list.props.onViewableItemsChanged({ viewableItems: tokens, changed: tokens });
  });
  expect(visible.mock.lastCall?.[0].viewableItems.map((t: any) => t.item.id)).toEqual(['upper']);
  act(() => list.props.onContentInsetChange({ bottom: 0 }));
  expect(visible.mock.lastCall?.[0].viewableItems.map((t: any) => t.item.id)).toEqual(['upper', 'lower']);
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

it.each([[0, true], [200, false]])('keeps the newest message above a keyboard that opens %ipx up the transcript', (above, follows) => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('a'), message('b')]);
  flashMock.scrollToEnd.mockClear();
  act(() => { renderer = create(<RoomSendList store={store} followThreshold={0} renderItem={() => null} />); });
  const list = renderer!.root.findByType('flash-list' as never);
  act(() => list.props.onScroll({ nativeEvent: { contentOffset: { y: 1400 - above }, contentSize: { height: 2000 }, layoutMeasurement: { height: 600 } } }));
  act(() => list.props.onContentInsetChange({ bottom: 300 }));
  expect(flashMock.scrollToEnd).toHaveBeenCalledTimes(follows ? 1 : 0);
});

it('on web, puts the message the reader was on back in place after an older page loads, until the reader scrolls', () => {
  platform.OS = 'web';
  try {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', () => { frames.length = 0; });
    const runFrame = () => frames.splice(0).forEach(callback => callback(0));
    const listeners = new Map<string, () => void>();
    const scroller = {
      scrollTop: 50,
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      removeEventListener: (type: string) => listeners.delete(type),
      dispatchEvent: vi.fn(),
    };
    // Where the list has laid each row out.
    let y: Record<string, number> = { 'b#head': 0, b: 79, 'c#head': 114, c: 114 };
    let ids = ['b#head', 'b', 'c#head', 'c'];
    const list = {
      current: {
        getScrollableNode: () => scroller,
        getFirstItemOffset: () => 0,
        computeVisibleIndices: () => ({ startIndex: 0, endIndex: ids.length - 1 }),
        getLayout: (index: number) => ({ x: 0, y: y[ids[index]!]!, width: 390, height: 35 }),
      } as never,
    };
    function Transcript({ rows }: { rows: string[] }) {
      useOlderPageHold(list, rows);
      return null;
    }
    let renderer: any;
    act(() => { renderer = create(<Transcript rows={ids} />); });
    // The reader is on b: its text starts 29 px below the top.

    // An older page ends with the same speaker, so b's byline row empties, and
    // the list keeps that row's top in place: b's text rises by the byline.
    const joined = ['a#head', 'a', ...ids];
    y = { 'a#head': 0, a: 79, 'b#head': 1000, b: 1000, 'c#head': 1035, c: 1035 };
    ids = joined;
    act(() => renderer.update(<Transcript rows={joined} />));
    scroller.scrollTop = 1050;
    act(runFrame);
    expect(1000 - scroller.scrollTop).toBe(29);

    // Once the reader scrolls, the list is theirs again.
    act(() => listeners.get('wheel')!());
    scroller.scrollTop = 600;
    act(runFrame);
    expect(scroller.scrollTop).toBe(600);
    expect(scroller.dispatchEvent).toHaveBeenCalled();
    act(() => renderer.unmount());
  } finally {
    platform.OS = 'android';
    vi.unstubAllGlobals();
  }
});
