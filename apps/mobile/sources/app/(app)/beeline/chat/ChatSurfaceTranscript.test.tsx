import React from 'react';
import { Platform } from 'react-native';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { useRoomMessageStore } from '@/buzz/room-message-store';
import { createTranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import { useDesktopTranscriptScroll } from '@/buzz/desktop-transcript-scroll';
import { usePhoneTranscriptScroll } from '@/buzz/phone-transcript-scroll';

vi.mock('react-native', () => ({ View: 'View', FlatList: 'FlatList', Platform: { OS: 'android' } }));
vi.mock('tamagui', () => ({ YStack: 'YStack' }));
vi.mock('@/ui/grammar', async () => {
  const { createElement } = await import('react');
  return {
    KeyboardChatControls: 'KeyboardChatControls',
    DesktopScroll: 'DesktopScroll',
    ListPad: ({ list, x: _x, y: _y, emptyGrow: _grow, ...rest }: any) => createElement(list, rest),
  };
});
vi.mock('@/buzz/activity-timeline', () => ({ buildTurnActivity: vi.fn() }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_MAX_INPUT_HEIGHT: 100, COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 40 }));
vi.mock('@/buzz/room-send-list', () => ({ RoomSendList: 'RoomSendList' }));
vi.mock('@/buzz/room-scroll-follow', () => ({
  useScrollFollowOnArrival: () => 'hold',
}));
vi.mock('@/components/buzz/StarPromptCard', () => ({ StarPromptCard: () => null }));
vi.mock('@/components/buzz/RoomUnreadControls', () => ({ RoomUnreadControls: () => null }));
vi.mock('@/components/buzz/TranscriptScrubber', () => ({ TranscriptScrubber: () => null }));

import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';
import { PHONE_TRANSCRIPT_TAIL_PADDING } from '@/buzz/room-bottom-chrome';

type Props = React.ComponentProps<typeof ChatSurfaceTranscript>;
let renderer: ReactTestRenderer;
afterEach(() => { if (renderer) act(() => renderer.unmount()); });

it('cold desktop open keeps the newest page when the unread boundary predates it', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const tail: RoomViewMessage[] = Array.from({ length: 30 }, (_, index) => ({
    id: `newest-${index}`, text: `Newest ${index}`, createdAt: 1000 + index,
    presentation: 'message', author: { pubkey: 'reader', kind: 'human', name: 'Reader' },
  }));
  const client = { history: vi.fn(async () => ({ roomId: 'room', messages: [] })) };
  const frames: Array<() => void> = [];
  let history!: ReturnType<typeof useRoomMessageStore>;
  let displayed: ChatDisplayMessage[] = [];
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => displayed,
    rowIndex: (destination, rows) => rows.findIndex(row => row.id === destination.messageId),
    list: () => ({ toRow: () => true, toNewest() {}, toOffset() {}, toEstimatedRow() {} }),
    onUnreachable: () => history.loadOlder(displayed.length),
    schedule: work => { frames.push(work); },
  });
  const noop = () => {};
  function ColdOpen() {
    history = useRoomMessageStore({ roomId: 'room', tailMessages: tail, roomClient: client,
      enabled: true, initialVisibleCount: 30 });
    displayed = [...history.rows, ...tail].map(row => ({
      id: row.id, text: row.text, timestamp: row.createdAt, isUser: false,
    }));
    useDesktopTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      observeVisibleTranscriptMessages: noop,
      transcriptMessages: displayed,
      transcriptMessagesRef: { current: displayed },
      transcriptJump: null,
      firstUnreadMessageId: 'oldest-unread',
      messageAnchorId: '',
      decodedId: 'room',
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      loadNewerTranscriptMessages: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: displayed,
      notificationResponseId: undefined,
      notificationMessageId: undefined,
      notificationTarget: undefined,
      externalHandledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      roomClient: client,
      cacheViewerPubkey: 'reader',
      roomSurface: { room: { id: 'room' } },
      jumpToTranscriptMessage: history.jumpTo,
      anchoredSegmentActive: false,
      newMessageHasObservedVisibility: false,
      transcriptNewerStatus: 'complete',
      raiseSourceLandingFlash: noop,
      raiseArrivalFlash: noop,
      landingFlashesArrival: false,
      tailPinThreshold: 32,
    } as unknown as Parameters<typeof useDesktopTranscriptScroll>[0]);
    return null;
  }
  await act(async () => { renderer = create(<ColdOpen />); });
  await act(async () => { while (frames.length) frames.shift()!(); });
  expect(client.history).not.toHaveBeenCalled();
  expect(displayed.map(row => row.id)).toEqual(tail.map(row => row.id));
  // Older history remains available when the reader actually asks for it.
  await act(async () => history.loadOlder(displayed.length));
  expect(client.history).toHaveBeenCalledExactlyOnceWith('room', { createdAt: 1000, id: 'newest-0' });
});

it('keeps phone transcript non-inverted through draft replacement and arrivals, pinning tail only when eligible (R1)', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const history = Array.from({ length: 20 }, (_, n) => row(`earlier-${n}`));
  let pinned = true;
  let dragging = false;
  let landing = false;
  let holding = false;
  const observeLayout = vi.fn();
  const scrollController = {
    isPinnedToTail: () => pinned,
    isUserDragging: () => dragging,
    isLanding: () => landing,
    isHoldingLanding: () => holding,
    observeLayout,
  };
  const props = {
    desktopTranscript: false, transcriptMessages: [...history, row('draft')],
    scrollController, starPrompt: { prompt: null },
    renderItem: ({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  expect(renderer.root.findAllByType('KeyboardChatControls')).toHaveLength(1);
  for (const messages of [props.transcriptMessages, [...history, row('committed')], [...history, row('committed'), row('next-draft')]]) {
    act(() => renderer.update(<ChatSurfaceTranscript {...props} transcriptMessages={messages} />));
    const list = renderer.root.findByType('RoomSendList');
    expect(list.props.inverted).toBeUndefined();
    expect(list.props.data).toEqual(messages);
    expect(list.props.pinTailOnLayout()).toBe(true);
  }
  const list = () => renderer.root.findByType('RoomSendList');
  pinned = false;
  expect(list().props.pinTailOnLayout()).toBe(false);
  pinned = true; dragging = true;
  expect(list().props.pinTailOnLayout()).toBe(false);
  dragging = false; landing = true;
  expect(list().props.pinTailOnLayout()).toBe(false);
  list().props.onLayoutCommitted();
  expect(observeLayout).toHaveBeenCalledTimes(1);
  landing = false; holding = true;
  expect(list().props.pinTailOnLayout()).toBe(false);
  // A held landing is put back after layout passes, so it is observed too.
  list().props.onLayoutCommitted();
  expect(observeLayout).toHaveBeenCalledTimes(2);
  holding = false;
  list().props.onLayoutCommitted();
  expect(observeLayout).toHaveBeenCalledTimes(2);
});

it('lands an unread open on the boundary row id and suppresses the tail pin on open', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const messages = [row('read-1'), row('read-2'), row('unread-1'), row('unread-2')];
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => messages,
    rowIndex: (destination, rows) => rows.findIndex((m) => m.id === destination.messageId),
    list: () => ({ toRow: () => true, toNewest() {}, toOffset() {}, toEstimatedRow() {} }),
    holdsLanding: () => true,
    schedule: (work) => frames.push(work),
  });
  const noop = () => {};
  const landings: unknown[] = [];

  function UnreadOpen() {
    const {
      observePhoneTailOffset, landing,
    } = usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: messages,
      transcriptMessagesRef: { current: messages },
      transcriptJump: null,
      transcriptHistoryStatus: 'idle',
      transcriptFillStatus: 'idle',
      visibleMessageCount: messages.length,
      firstUnreadMessageId: 'unread-1',
      messageAnchorId: '',
      decodedId: 'room-unread',
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      revealTranscriptThrough: noop,
      endTranscriptJump: noop,
      fillTranscript: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: messages,
      notificationResponseId: undefined,
      notificationMessageId: undefined,
      notificationTarget: undefined,
      externalHandledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      roomClient: null,
      cacheViewerPubkey: 'reader',
      roomSurface: { room: { id: 'room-unread' } },
      jumpToTranscriptMessage: noop,
      anchoredSegmentActive: false,
      raiseSourceLandingFlash: noop,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    landings.push(landing);
    return (
      <ChatSurfaceTranscript
        {...({
          desktopTranscript: false,
          transcriptMessages: messages,
          scrollController: controller,
          starPrompt: { prompt: null },
          phoneContentHeightRef: { current: 1800 },
          phoneScrollOffsetRef: { current: 0 },
          phoneListHeightRef: { current: 600 },
          observePhoneTailOffset,
          landing,
          renderItem: ({ item }: { item: ChatDisplayMessage }) => <>{item.text}</>,
        } as unknown as Props)}
      />
    );
  }

  act(() => { renderer = create(<UnreadOpen />); });
  const list = renderer.root.findByType('RoomSendList');
  expect(landings[0]).toEqual({ kind: 'message', id: 'unread-1' });
  expect(list.props.landing).toEqual({ kind: 'message', id: 'unread-1' });
  expect(list.props.pinTailOnLayout()).toBe(false);
  expect(controller.active()).toEqual({ kind: 'firstUnread', messageId: 'unread-1' });
});

it('does not redraw unchanged transcript rows when surrounding conversation state updates', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const renderItem = vi.fn(({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>);
  const props = {
    desktopTranscript: true,
    transcriptMessages: [{ id: 'one', text: 'one', timestamp: 1, isUser: false }],
    getDesktopRowRefCallback: () => undefined,
    scrollController: {}, starPrompt: { prompt: null }, renderItem,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  expect(renderItem).toHaveBeenCalledTimes(1);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} />));
  expect(renderItem).toHaveBeenCalledTimes(1);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} transcriptMessages={[
    ...props.transcriptMessages, { id: 'two', text: 'two', timestamp: 2, isUser: false },
  ]} />));
  expect(renderItem).toHaveBeenCalledTimes(3);
});

it('keeps an older notification target after native landing events, with 80 newer messages (R1)', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const row = (id: string, createdAt: number): RoomViewMessage => ({
    id, text: id, createdAt, presentation: 'message',
    author: { pubkey: 'ruby', kind: 'human', name: 'Ruby' },
  });
  const target = row('older-notification-target', 1);
  const newer = Array.from({ length: 80 }, (_, index) => row(`newer-${index}`, index + 2));
  const around = vi.fn(async () => ({ roomId: 'corner', messages: [target, ...newer] }));
  const client = { historyAround: around, history: vi.fn() };
  const frames: Array<() => void> = [];
  const displayed = { current: [] as ChatDisplayMessage[] };
  let history!: ReturnType<typeof useRoomMessageStore>;
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => displayed.current,
    rowIndex: (destination, rows) => rows.findIndex(message => message.id === destination.messageId),
    list: () => ({ toRow: () => true, toEstimatedRow() {}, toNewest() {}, toOffset() {} }),
    holdsLanding: () => !history.attached,
    onScrolled: () => history.endJump(),
    schedule: work => { frames.push(work); },
  });
  const noop = () => {};
  const drafts = { subscribeCommit: () => noop };
  const surface = { room: { id: 'corner' } };
  function Notification() {
    history = useRoomMessageStore({
      roomId: 'corner', tailMessages: newer, roomClient: client, enabled: true, initialVisibleCount: 200,
    });
    displayed.current = (history.attached ? newer : history.rows).map(message => ({
      id: message.id, text: message.text, timestamp: message.createdAt, isUser: false,
    }));
    const handled = React.useRef<string | null>(null);
    usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: displayed.current,
      transcriptMessagesRef: displayed,
      transcriptJump: history.jump,
      transcriptHistoryStatus: 'idle',
      transcriptFillStatus: 'idle',
      visibleMessageCount: displayed.current.length,
      firstUnreadMessageId: null,
      messageAnchorId: target.id,
      decodedId: 'corner',
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      revealTranscriptThrough: noop,
      endTranscriptJump: history.endJump,
      fillTranscript: noop,
      liveDraftStore: drafts,
      voiceCallId: null,
      foldedMessages: displayed.current,
      notificationResponseId: target.id,
      notificationMessageId: target.id,
      notificationTarget: 'corner',
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      roomClient: client,
      cacheViewerPubkey: 'viewer',
      roomSurface: surface,
      jumpToTranscriptMessage: history.jumpTo,
      anchoredSegmentActive: !history.attached,
      raiseSourceLandingFlash: noop,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    return <ChatSurfaceTranscript {...{
      desktopTranscript: false, transcriptMessages: displayed.current, anchoredSegmentActive: !history.attached,
      scrollController: controller, starPrompt: { prompt: null },
      phoneContentHeightRef: { current: 1800 }, phoneScrollOffsetRef: { current: 0 }, phoneListHeightRef: { current: 600 },
      observePhoneTailOffset: noop,
      transcriptPositions: history.positions, loadNewerTranscriptMessages: history.loadNewer,
      allowOlderHistoryRef: { current: false },
      renderItem: ({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>,
    } as unknown as Props} />;
  }
  await act(async () => { renderer = create(<Notification />); });
  const list = () => renderer.root.findByType('RoomSendList');
  expect(around).toHaveBeenCalledExactlyOnceWith('corner', target.id);
  await act(async () => { while (frames.length) frames.shift()!(); });
  const targetRow = displayed.current.find(message => message.id === target.id)!;
  act(() => controller.observeVisibleRows([targetRow]));
  expect(controller.isHoldingLanding()).toBe(true);
  const landedRows = list().props.data;
  // Android queues an old chronological tail-offset event (y = 1200, content = 1800, viewport = 600)
  // behind the programmatic landing. It is not a reader asking to page toward the 80 newer messages.
  const tailEvent = { nativeEvent: {
    contentOffset: { y: 1200 }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
  } };
  act(() => list().props.onScroll(tailEvent));
  expect(list().props.data).toEqual(landedRows);
  // A real reader gesture releases the held landing and may load the next page.
  act(() => list().props.onScrollBeginDrag());
  act(() => list().props.onScroll(tailEvent));
  expect(list().props.data.length).toBeGreaterThan(landedRows.length);
});

it.each(['lands', 'cancelled'])('waits for the complete killed-notification target window: %s (R1)', async (outcome) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const row = (id: string, createdAt: number): RoomViewMessage => ({
    id, text: id, createdAt, presentation: 'message',
    author: { pubkey: 'ruby', kind: 'human', name: 'Ruby' },
  });
  const target = row('fresh-killed-notification-target', 1);
  const newer = Array.from({ length: 80 }, (_, i) => row(`newer-${i + 1}`, i + 2));
  type Page = { roomId: string; messages: RoomViewMessage[] };
  let answerAround!: (page: Page) => void;
  let answerAfter!: (page: Page) => void;
  const client = {
    history: vi.fn(),
    historyAround: vi.fn(() => new Promise<Page>(resolve => { answerAround = resolve; })),
    historyAfter: vi.fn(() => new Promise<Page>(resolve => { answerAfter = resolve; })),
  };
  const frames: Array<() => void> = [];
  let history!: ReturnType<typeof useRoomMessageStore>;
  const rows = { current: [] as ChatDisplayMessage[] };
  const scroll = vi.fn(() => true);
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => rows.current,
    rowIndex: (destination, messages) => messages.findIndex(m => m.id === destination.messageId),
    list: () => ({ toRow: scroll, toEstimatedRow() {}, toNewest() {}, toOffset() {} }),
    holdsLanding: () => !history.attached,
    onScrolled: () => history.endJump(),
    onCancelled: () => history.endJump(),
    schedule: callback => { frames.push(callback); },
  });
  const noop = () => {};
  const drafts = { subscribeCommit: () => noop };
  function ColdNotification() {
    history = useRoomMessageStore({
      roomId: 'corner', tailMessages: newer.slice(-30), roomClient: client, enabled: true, initialVisibleCount: 200,
    });
    rows.current = (history.attached ? newer.slice(-30) : history.rows).map(m => ({
      id: m.id, text: m.text, timestamp: m.createdAt, isUser: false,
    }));
    const handled = React.useRef<string | null>(null);
    usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: rows.current,
      transcriptMessagesRef: rows,
      transcriptJump: history.jump,
      transcriptHistoryStatus: 'idle',
      transcriptFillStatus: 'idle',
      visibleMessageCount: rows.current.length,
      firstUnreadMessageId: null,
      messageAnchorId: target.id,
      decodedId: 'corner',
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      revealTranscriptThrough: noop,
      endTranscriptJump: history.endJump,
      fillTranscript: noop,
      liveDraftStore: drafts,
      voiceCallId: null,
      foldedMessages: rows.current,
      notificationResponseId: target.id,
      notificationMessageId: target.id,
      notificationTarget: 'corner',
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      roomClient: client,
      cacheViewerPubkey: 'viewer',
      roomSurface: { room: { id: 'corner' } },
      jumpToTranscriptMessage: history.jumpTo,
      anchoredSegmentActive: !history.attached,
      raiseSourceLandingFlash: noop,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    React.useLayoutEffect(() => controller.observeLayout(), [history.rows]);
    return null;
  }
  await act(async () => { renderer = create(<ColdNotification />); });
  act(() => { while (frames.length) frames.shift()!(); });
  expect(scroll).not.toHaveBeenCalled();
  // The server returns at most fourteen newer rows around the target. Finish
  // the bounded window first before declaring the first page ready.
  await act(async () => answerAround({ roomId: 'corner', messages: [target, ...newer.slice(0, 14)] }));
  expect(history.jump).toEqual({ messageId: target.id, status: 'loading' });
  expect(client.historyAfter).toHaveBeenCalledExactlyOnceWith('corner', newer[13]!.id);
  expect(scroll).not.toHaveBeenCalled();
  if (outcome === 'cancelled') act(() => controller.cancel());
  await act(async () => answerAfter({ roomId: 'corner', messages: newer.slice(14, 44) }));
  if (outcome === 'cancelled') {
    expect(history.attached).toBe(true);
    expect(history.jump).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    return;
  }
  expect(rows.current).toHaveLength(21);
  // Chronological order: target is at index 0.
  expect(scroll).toHaveBeenCalledWith(0, target.id, 'top');
  const targetRow = rows.current.find(m => m.id === target.id)!;
  act(() => controller.observeVisibleRows([targetRow]));
  expect(controller.isHoldingLanding()).toBe(true);
  expect(client.historyAround).toHaveBeenCalledOnce();
  expect(client.historyAfter).toHaveBeenCalledOnce();
});

it.each(['onWheel', 'onTouchMove'])('pages older history after a narrow web %s gesture (history-14)', (gesture) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const previous = Platform.OS;
  Object.assign(Platform, { OS: 'web' });
  try {
    const allowOlderHistoryRef = { current: false };
    const loadOlder = vi.fn();
    const userScrolled = vi.fn();
    const props = {
      desktopTranscript: false, transcriptMessages: [],
      scrollController: { userScrolled }, starPrompt: { prompt: null },
      allowOlderHistoryRef,
      loadOlderTranscriptIfReaderAsked: () => { if (allowOlderHistoryRef.current) loadOlder(); },
    } as unknown as Props;
    act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
    const list = renderer.root.findByType('RoomSendList');
    act(() => list.props.onStartReached());
    expect(loadOlder).not.toHaveBeenCalled();
    act(() => list.props[gesture]());
    act(() => list.props.onStartReached());
    expect(loadOlder).toHaveBeenCalledOnce();
    expect(userScrolled).toHaveBeenCalledOnce();
  } finally {
    Object.assign(Platform, { OS: previous });
  }
});

it('anchors a short thread and detached jump windows at the head instead of leaving blank space above them', () => {
  const props = { desktopTranscript: false, leadBlock: <header>Thread</header>, transcriptMessages: [{ id: 'one', text: 'one', timestamp: 1, isUser: false }], scrollController: {}, starPrompt: { prompt: null }, renderItem: () => null } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} />));
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} anchoredSegmentActive />));
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(true);
});

it('uses the same non-inverted head gutter and keeps leadBlock mounted in ListHeaderComponent across 0 -> 1 -> 2 messages', () => {
  const props = {
    desktopTranscript: false, leadBlock: <header>Thread</header>, transcriptMessages: [],
    scrollController: {}, starPrompt: { prompt: null },
    emptyLedger: <aside>Start this thread</aside>, renderItem: () => null,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const empty = renderer.root.findByType('RoomSendList').props;
  expect(empty.inverted).toBeUndefined();
  expect(empty.top).toBe(PHONE_TRANSCRIPT_TAIL_PADDING);
  expect(empty.headAligned).toBe(true);
  expect(empty.ListHeaderComponent).toBeTruthy();
  act(() => renderer.update(<ChatSurfaceTranscript {...props} transcriptMessages={[
    { id: 'one', text: 'one', timestamp: 1, isUser: false },
  ]} />));
  const one = renderer.root.findByType('RoomSendList').props;
  expect(one.inverted).toBeUndefined();
  expect(one.top).toBe(PHONE_TRANSCRIPT_TAIL_PADDING);
  expect(one.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} transcriptMessages={[
    { id: 'one', text: 'one', timestamp: 1, isUser: false },
    { id: 'two', text: 'two', timestamp: 2, isUser: false },
  ]} />));
  const two = renderer.root.findByType('RoomSendList').props;
  expect(two.inverted).toBeUndefined();
  expect(two.top).toBe(PHONE_TRANSCRIPT_TAIL_PADDING);
  expect(two.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} />));
  expect(renderer.root.findByType('RoomSendList').props.top).toBe(PHONE_TRANSCRIPT_TAIL_PADDING);
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
});

it('releases a held desktop landing on keyboard scroll keys and ignores non-scroll keys', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const userScrolled = vi.fn();
  const props = {
    desktopTranscript: true,
    transcriptMessages: [{ id: 'one', text: 'one', timestamp: 1, isUser: false }],
    getDesktopRowRefCallback: () => undefined,
    scrollController: { userScrolled },
    starPrompt: { prompt: null },
    renderItem: () => null,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const scroller = renderer.root.findByType('DesktopScroll');
  act(() => scroller.props.onKeyDown({ key: 'a' }));
  act(() => scroller.props.onKeyDown({ key: 'Escape' }));
  expect(userScrolled).not.toHaveBeenCalled();
  act(() => scroller.props.onKeyDown({ key: 'ArrowDown' }));
  act(() => scroller.props.onKeyDown({ key: 'PageDown' }));
  act(() => scroller.props.onKeyDown({ key: ' ' }));
  expect(userScrolled).toHaveBeenCalledTimes(3);
});

it('pages newer messages only on deliberate downward desktop gestures when an undersized detached viewport has no overflow', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const userScrolled = vi.fn();
  const loadNewer = vi.fn();
  const undersized = { scrollTop: 0, scrollHeight: 320, clientHeight: 500 };
  const touch = (clientX: number, clientY: number) => ({ currentTarget: undersized, touches: [{ clientX, clientY }] });
  const props = {
    desktopTranscript: true,
    anchoredSegmentActive: true,
    loadNewerTranscriptMessages: loadNewer,
    transcriptMessages: [{ id: 'one', text: 'one', timestamp: 1, isUser: false }],
    getDesktopRowRefCallback: () => undefined,
    scrollController: { userScrolled },
    starPrompt: { prompt: null },
    renderItem: () => null,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const scroller = renderer.root.findByType('DesktopScroll');

  // Horizontal touch swipes and modifier shortcuts neither release the hold nor page forward.
  act(() => {
    scroller.props.onTouchStart(touch(100, 300));
    scroller.props.onTouchMove(touch(180, 295));
    scroller.props.onTouchEnd();
    scroller.props.onKeyDown({ currentTarget: undersized, key: 'ArrowDown', altKey: true });
    scroller.props.onKeyDown({ currentTarget: undersized, key: 'PageDown', ctrlKey: true });
    scroller.props.onKeyDown({ currentTarget: undersized, key: ' ', metaKey: true });
  });
  expect(userScrolled).not.toHaveBeenCalled();
  expect(loadNewer).not.toHaveBeenCalled();

  // Upward/horizontal wheel, downward touch (toward older rows), touch without a start point,
  // Shift+Space (scrolls up), and upward keys must never page forward.
  act(() => {
    scroller.props.onWheel({ currentTarget: undersized, deltaY: -80 });
    scroller.props.onWheel({ currentTarget: undersized, deltaY: 0 });
    scroller.props.onTouchStart(touch(100, 300));
    scroller.props.onTouchMove(touch(102, 380));
    scroller.props.onTouchEnd();
    scroller.props.onTouchMove(touch(100, 200));
    scroller.props.onKeyDown({ currentTarget: undersized, key: ' ', shiftKey: true });
    scroller.props.onKeyDown({ currentTarget: undersized, key: 'ArrowDown', shiftKey: true });
    scroller.props.onKeyDown({ currentTarget: undersized, key: 'ArrowUp' });
  });
  expect(userScrolled).toHaveBeenCalledTimes(7);
  expect(loadNewer).not.toHaveBeenCalled();

  // Deliberate downward wheel, unmodified forward keys, and upward touch drag (scrolling newer)
  // page forward even with no overflow to emit a DOM scroll event.
  act(() => {
    scroller.props.onWheel({ currentTarget: undersized, deltaY: 80 });
    scroller.props.onKeyDown({ currentTarget: undersized, key: 'PageDown' });
    scroller.props.onKeyDown({ currentTarget: undersized, key: ' ' });
    scroller.props.onTouchStart(touch(100, 300));
    scroller.props.onTouchMove(touch(102, 220));
    scroller.props.onTouchEnd();
  });
  expect(userScrolled).toHaveBeenCalledTimes(11);
  expect(loadNewer).toHaveBeenCalledTimes(4);
});
