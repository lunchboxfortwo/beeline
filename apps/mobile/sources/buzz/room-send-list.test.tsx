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
import ViewabilityManager from '@shopify/flash-list/dist/recyclerview/viewability/ViewabilityManager';
import { MultiTypeAverageWindow } from '@shopify/flash-list/dist/utils/AverageWindow';
import { setArtifactViewportActive, useArtifactRowVisible } from './artifact-viewport';
import { READ_CURSOR_DEBOUNCE_MS, ReadCursorAdvancer } from './read-cursor-advance';
import { createTranscriptPositions } from './transcript-positions';
import { useTranscriptRowState } from './transcript-row-identity';
import { TranscriptCellPart } from './transcript-row-part';
import { RoomSendList, TranscriptCell, transcriptItemType } from './room-send-list';
import { createRoomTranscriptStore } from './room-transcript-store';
import { useNewMessageControl } from './use-new-message-control';

const message = (id: string, text = id): ChatDisplayMessage => ({
  id,
  text,
  timestamp: 1,
  isUser: true,
});

it('publishes a new own tail row before the Room projects its history again', () => {
  const store = createRoomTranscriptStore();
  const earlier = { ...message('earlier'), timestamp: 1 };
  const submitted = { ...message('submitted'), timestamp: 2, isUser: true };
  store.projectTranscriptRows([earlier]);
  store.append([submitted]);
  expect(store.getState().orderedIds).toEqual(['earlier', 'submitted']);
  expect(store.getState().rowsById.get('submitted')).toMatchObject({ isPendingSend: true });
  store.projectTranscriptRows([earlier, submitted]);
  expect(store.getState().orderedIds).toEqual(['earlier', 'submitted']);
});

it('keeps a long Android message from changing the estimated height of short prose', () => {
  const short = transcriptItemType(message('short', 'The target message'));
  const long = transcriptItemType(message('long', 'A long streamed answer '.repeat(480)));
  const measuredHeights = new MultiTypeAverageWindow(5, 200);
  measuredHeights.addValue(35, short);
  measuredHeights.addValue(6_448, long);
  expect(measuredHeights.getCurrentValue(short)).toBe(35);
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
  expect(renderer!.root.findByType('flash-list' as never).props.overrideProps.initialDrawBatchSize).toBe(6);
});

it('uses the normal tail placement when the opening target is the latest message', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('a'), message('b')]);
  act(() => { renderer = create(<RoomSendList store={store} initialRowId="b" followThreshold={0} renderItem={() => null} />); });
  expect(flashMock.mounts.at(-1)).toMatchObject({ dataLength: 4, initialScrollIndex: undefined });
});

it('starts a cold room on its first page when it arrives', () => {
  const store = createRoomTranscriptStore();
  act(() => { renderer = create(<RoomSendList store={store} followThreshold={0} renderItem={() => null} />); });
  act(() => store.projectTranscriptRows(Array.from({ length: 50 }, (_, index) => message(String(index)))));
  expect(flashMock.mounts.at(-1)).toMatchObject({ dataLength: 100, initialScrollIndex: undefined });
  expect(renderer!.root.findByType('flash-list' as never).props.overrideProps.initialDrawBatchSize).toBe(100);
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

function AttachmentPreview({ item }: { item: ChatDisplayMessage }) {
  const isBody = React.useContext(TranscriptCellPart) === 'body';
  const visible = useArtifactRowVisible(item.id, isBody && Boolean(item.attachments?.length), 'attachment');
  return visible && !item.attachmentUploadPending ? <span>{item.attachments?.[0]?.name}</span> : null;
}

it('shows the sent attachment on its first visible frame while the badge and read marker wait', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const roomId = 'attachment-preview-timing';
  const store = createRoomTranscriptStore(roomId);
  const withAttachment = (id: string, timestamp: number): ChatDisplayMessage => ({
    ...message(id), timestamp,
    attachments: [{ name: `${id}.txt`, url: `https://example.test/${id}.txt`, mimeType: 'text/plain', size: 10 }],
  });
  const rows = [
    withAttachment('offscreen', 1),
    { ...message('unread'), isUser: false, timestamp: 2 },
    withAttachment('sent', 3),
  ];
  store.projectTranscriptRows(rows);
  flashMock.firstItemOffset = 0;
  for (const [index, y] of [[1, -100], [3, 100], [5, 400]] as const) {
    flashMock.layouts.set(index, { x: 0, y, width: 300, height: 60, isHeightMeasured: true });
  }
  const writeReadMarker = vi.fn();
  const cursor = new ReadCursorAdvancer(writeReadMarker);
  const noArrivals = new Set<string>();
  const arrivingIds = new Set(['unread']);
  let pinned = false;
  function Chat({ arrived = false }: { arrived?: boolean }) {
    const unread = useNewMessageControl({
      roomId, queueableMessages: rows, arrivingIds: arrived ? arrivingIds : noArrivals,
      newestMessageId: 'sent', isPinnedToTail: () => pinned,
    });
    return <>
      <output>{unread.badgeCount}</output>
      <RoomSendList store={store} followThreshold={0} renderItem={({ item }) => <AttachmentPreview item={item} />}
        onViewableItemsChanged={({ viewableItems }) => {
          const visible = viewableItems.map(token => token.item);
          unread.observeVisibleMessages(visible);
          cursor.observe(rows, visible);
        }} />
    </>;
  }
  setArtifactViewportActive(roomId, true);
  try {
    act(() => { renderer = create(<Chat />); });
    act(() => renderer!.update(<Chat arrived />));
    const list = renderer!.root.findByType('flash-list' as never);
    const manager = new ViewabilityManager({
      get props() { return list.props; },
      firstItemOffset: 0,
      getAbsoluteLastScrollOffset: () => 0,
      getWindowSize: () => ({ width: 390, height: 600 }),
      getLayout: (index: number) => flashMock.layouts.get(index),
    } as ConstructorParameters<typeof ViewabilityManager<string>>[0]);
    const badge = () => renderer!.root.findByType('output').props.children;
    const previews = () => renderer!.root.findAllByType('span').map((node: { props: { children: string } }) => node.props.children);

    expect(badge()).toBe(1);
    expect(previews()).toEqual([]);
    pinned = true;
    act(() => manager.updateViewableItems([1, 3, 5]));
    expect(previews()).toEqual(['sent.txt']);
    act(() => vi.advanceTimersByTime(249));
    expect(badge()).toBe(1);
    expect(writeReadMarker).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(badge()).toBe(0);
    act(() => vi.advanceTimersByTime(READ_CURSOR_DEBOUNCE_MS - 1));
    expect(writeReadMarker).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(writeReadMarker).toHaveBeenCalledExactlyOnceWith('sent');

    act(() => list.props.onContentInsetChange({ bottom: 250 }));
    expect(previews()).toEqual([]);
    act(() => list.props.onContentInsetChange({ bottom: 0 }));
    expect(previews()).toEqual(['sent.txt']);
    manager.dispose();
  } finally {
    cursor.cancel();
    act(() => setArtifactViewportActive(roomId, false));
  }
});

it('shows the preview after sending during upload without a new visibility report', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const roomId = 'attachment-upload-handoff';
  const store = createRoomTranscriptStore(roomId);
  const earlier = message('earlier');
  const file = { name: 'sent.txt', mimeType: 'text/plain', size: 10 };
  const uploading = {
    ...message('provisional'), timestamp: 2, attachmentUploadPending: true,
    attachments: [{ ...file, url: 'blob:local' }],
  };
  const uploaded = {
    ...message('durable'), timestamp: 2,
    attachments: [{ ...file, url: 'https://example.test/sent.txt' }],
  };
  store.projectTranscriptRows([earlier]);
  setArtifactViewportActive(roomId, true);
  try {
    act(() => {
      renderer = create(<RoomSendList store={store} followThreshold={0}
        renderItem={({ item }) => <AttachmentPreview item={item} />} />);
    });
    act(() => store.append([uploading]));
    const list = renderer!.root.findByType('flash-list' as never);
    const data = list.props.data;
    const index = data.indexOf(uploading.id);
    const token = { item: uploading.id, key: uploading.id, index, isViewable: true };
    act(() => list.props.viewabilityConfigCallbackPairs[0].onViewableItemsChanged({ viewableItems: [token] }));
    expect(renderer!.root.findAllByType('span')).toHaveLength(0);

    act(() => {
      store.remove(uploading.id);
      store.append([{ ...uploaded, transcriptKey: uploading.id }]);
      store.projectTranscriptRows([earlier, uploaded]);
    });
    expect(list.props.data).toBe(data);
    expect(renderer!.root.findByType('span').props.children).toBe(file.name);
  } finally {
    act(() => setArtifactViewportActive(roomId, false));
  }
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
