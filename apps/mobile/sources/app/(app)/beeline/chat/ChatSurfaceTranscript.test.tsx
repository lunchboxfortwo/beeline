import { createPhoneOpeningLandingMachine } from '@/buzz/phone-transcript-scroll';
import { useNewMessageControl } from '@/buzz/use-new-message-control';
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
    expect(list.props.showsVerticalScrollIndicator).toBe(true);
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
  const opening = createPhoneOpeningLandingMachine({ kind: 'message', id: 'history' });
  act(() => renderer.update(<ChatSurfaceTranscript {...props} landing={{ kind: 'message', id: 'history' }} openingLanding={opening} />));
  expect(list().props.pinTailOnLayout()).toBe(false);
  opening.end();
  expect(list().props.pinTailOnLayout()).toBe(true);
  list().props.onLayoutCommitted();
  expect(observeLayout).toHaveBeenCalledTimes(2);
});

it('opens an unread room at the tail', () => {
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
  expect(landings[0]).toEqual({ kind: 'tail' });
  expect(list.props.landing).toEqual({ kind: 'tail' });
  expect(list.props.pinTailOnLayout()).toBe(true);
  expect(controller.active()).toBeNull();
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

it('anchors a short thread at the head instead of leaving blank space above them', () => {
  const props = { desktopTranscript: false, leadBlock: <header>Thread</header>, transcriptMessages: [{ id: 'one', text: 'one', timestamp: 1, isUser: false }], scrollController: {}, starPrompt: { prompt: null }, renderItem: () => null } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} />));
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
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

it.each([0, 10])('recognizes only a desktop scrollbar press until mouseup (clientLeft %i)', clientLeft => {
  const controller = createTranscriptScrollController({
    list: () => null, rows: () => [], rowIndex: () => -1,
  });
  const owner = new EventTarget();
  const scroller = {
    clientLeft, clientWidth: 100, scrollHeight: 800, clientHeight: 400,
    getBoundingClientRect: () => ({ left: 20 }), ownerDocument: { defaultView: owner },
  };
  const props = { desktopTranscript: true, transcriptMessages: [], scrollController: controller,
    starPrompt: { prompt: null } } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const press = (x: number) => renderer.root.findByType('DesktopScroll').props.onMouseDownCapture({
    currentTarget: scroller, target: scroller, button: 0, clientX: x,
  });
  const returnToTail = () => {
    controller.observeTailPinned(false);
    return controller.observeTailPinned(true);
  };
  press(70);
  expect(returnToTail()).toBe(false);
  press(clientLeft ? 25 : 125);
  expect(returnToTail()).toBe(true);
  owner.dispatchEvent(new Event('mouseup'));
  expect(returnToTail()).toBe(false);
});

it('waits for first visibility and counts off-tail arrivals until the newest row is visible', () => {
  const row = (id: string): ChatDisplayMessage => ({ id, timestamp: 1, text: id, isUser: false });
  const old = row('old');
  const newest = row('new');
  const latest = row('latest');
  let pinned = false;
  let control!: ReturnType<typeof useNewMessageControl>;
  function Room({ arrived }: { arrived: boolean }) {
    const arrivals = React.useMemo(() => new Set(arrived ? ['latest'] : []), [arrived]);
    const messages = React.useMemo(() => arrived ? [old, newest, latest] : [old, newest], [arrived]);
    control = useNewMessageControl({ roomId: 'r', newestMessageId: messages.at(-1)!.id,
      queueableMessages: messages, arrivingIds: arrivals, isPinnedToTail: () => pinned });
    return null;
  }
  act(() => { renderer = create(<Room arrived={false} />); });
  act(() => control.observeTailPinned(false));
  expect(control.discVisible).toBe(false);
  act(() => control.observeVisibleMessages([old]));
  expect(control.discVisible).toBe(true);
  expect(control.badgeCount).toBe(0);
  act(() => renderer.update(<Room arrived />));
  expect(control.badgeCount).toBe(1);
  pinned = true;
  act(() => { control.observeVisibleMessages([latest]); control.observeTailPinned(true); });
  expect(control.discVisible).toBe(false);
  expect(control.badgeCount).toBe(0);
});
