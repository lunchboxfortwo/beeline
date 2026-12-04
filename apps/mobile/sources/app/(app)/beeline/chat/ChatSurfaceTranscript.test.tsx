import { createRoomTranscriptStore } from '@/buzz/room-transcript-store';
import { useNewMessageControl } from '@/buzz/use-new-message-control';
import React from 'react';
import { Platform } from 'react-native';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { useRoomMessageStore } from '@/buzz/room-message-store';
import { createTranscriptScrollController } from '@/buzz/transcript-navigation';
import { useDesktopTranscriptScroll } from '@/buzz/desktop-transcript-scroll';
import { usePhoneTranscriptScroll } from '@/buzz/use-transcript-navigation';

vi.mock('react-native', () => ({ View: 'View', FlatList: 'FlatList', Platform: { OS: 'android' } }));
vi.mock('tamagui', () => ({ YStack: 'YStack' }));
vi.mock('@/ui/grammar', () => ({
  KeyboardChatControls: 'KeyboardChatControls',
  DesktopScroll: 'DesktopScroll',
  STEP: { '3': 12 },
}));
vi.mock('@/buzz/activity-timeline', () => ({ buildTurnActivity: vi.fn() }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_MAX_INPUT_HEIGHT: 100, COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 40 }));
vi.mock('@/buzz/room-send-list', () => ({ RoomSendList: 'RoomSendList' }));

vi.mock('@/components/buzz/StarPromptCard', () => ({ StarPromptCard: () => null }));
vi.mock('@/components/buzz/RoomUnreadControls', () => ({ RoomUnreadControls: () => null }));

import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';
import { DesktopTranscriptWindow } from '@/buzz/desktop-transcript-window';
import { TRANSCRIPT_TAIL_PADDING } from '@/buzz/room-bottom-chrome';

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
    onUnreachable: () => history.loadOlder(),
    schedule: work => { frames.push(work); },
  });
  const noop = () => {};
  function ColdOpen() {
    history = useRoomMessageStore({ roomId: 'room', tailMessages: tail, roomClient: client,
      enabled: true });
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
      decodedId: 'room',
      loadNewerTranscriptMessages: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: displayed,
      externalHandledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      anchoredSegmentActive: false,
      newMessageHasObservedVisibility: false,
      transcriptNewerStatus: 'complete',
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      notification: {
        messageAnchorId: '',
        notificationResponseId: undefined,
        notificationMessageId: undefined,
        notificationTarget: undefined,
        raiseSourceLandingFlash: noop,
      },
      history: {
        roomClient: client,
        cacheViewerPubkey: 'reader',
        roomSurface: { room: { id: 'room' } },
      },
    } as unknown as Parameters<typeof useDesktopTranscriptScroll>[0]);
    return null;
  }
  await act(async () => { renderer = create(<ColdOpen />); });
  await act(async () => { while (frames.length) frames.shift()!(); });
  expect(client.history).not.toHaveBeenCalled();
  expect(displayed.map(row => row.id)).toEqual(tail.map(row => row.id));
  // Older history remains available when the reader actually asks for it.
  await act(async () => history.loadOlder());
  expect(client.history).toHaveBeenCalledExactlyOnceWith('room', { createdAt: 1000, id: 'newest-0' });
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
      visibleMessageCount: messages.length,
      firstUnreadMessageId: 'unread-1',
      decodedId: 'room-unread',
      revealTranscriptThrough: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: messages,
      externalHandledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      anchoredSegmentActive: false,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
      notification: {
        messageAnchorId: '',
        notificationResponseId: undefined,
        notificationMessageId: undefined,
        notificationTarget: undefined,
        raiseSourceLandingFlash: noop,
      },
      history: {
        roomClient: null,
        cacheViewerPubkey: 'reader',
        roomSurface: { room: { id: 'room-unread' } },
      },
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    landings.push(landing);
    return (
      <ChatSurfaceTranscript
        {...({
          desktopTranscript: false,
          hasTranscriptMessages: messages.length > 0,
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
  expect(controller.active()).toBeNull();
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
      desktopTranscript: false, hasTranscriptMessages: false,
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
  const props = { desktopTranscript: false, leadBlock: { content: <header>Thread</header> }, hasTranscriptMessages: true, scrollController: {}, starPrompt: { prompt: null }, renderItem: () => null } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} />));
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
});

it.each([false, true])('floats older-history loading over the transcript instead of in the list (desktop=%s)', desktopTranscript => {
  const line = <span>Loading earlier messages…</span>;
  const props = { desktopTranscript, transcriptHistoryLine: line, hasTranscriptMessages: true, scrollController: {},
    starPrompt: { prompt: null }, renderItem: () => null, transcriptStore: createRoomTranscriptStore(), desktopWindow: {} } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const holders = renderer.root.findAll((node: any) => node.props.position === 'absolute' && node.findAllByType('span').length > 0);
  expect(holders).toHaveLength(1);
  expect(holders[0]!.props.pointerEvents).toBe('none');
  const list = desktopTranscript ? renderer.root.findByType('DesktopScroll') : renderer.root.findByType('RoomSendList');
  expect(list.findAllByType('span')).toHaveLength(0);
  if (!desktopTranscript) expect(list.props.ListHeaderComponent).toBeNull();
});

it('uses the same non-inverted head gutter and keeps leadBlock mounted in ListHeaderComponent across 0 -> 1 -> 2 messages', () => {
  const onLayout = vi.fn();
  const props = {
    desktopTranscript: false, leadBlock: { content: <header>Thread</header>, onLayout }, hasTranscriptMessages: false,
    scrollController: {}, starPrompt: { prompt: null },
    emptyLedger: <aside>Start this thread</aside>, renderItem: () => null,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const empty = renderer.root.findByType('RoomSendList').props;
  expect(empty.inverted).toBeUndefined();
  expect(empty.tailPadding).toBe(TRANSCRIPT_TAIL_PADDING);
  expect(empty.headAligned).toBe(true);
  expect(empty.ListHeaderComponent).toBeTruthy();
  expect(empty.onLoad).toBeUndefined();
  act(() => renderer.update(<ChatSurfaceTranscript {...props} hasTranscriptMessages />));
  const one = renderer.root.findByType('RoomSendList').props;
  expect(one.inverted).toBeUndefined();
  expect(one.tailPadding).toBe(TRANSCRIPT_TAIL_PADDING);
  expect(one.headAligned).toBe(true);
  expect(one.onLoad).toBe(onLayout);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} hasTranscriptMessages />));
  const two = renderer.root.findByType('RoomSendList').props;
  expect(two.inverted).toBeUndefined();
  expect(two.tailPadding).toBe(TRANSCRIPT_TAIL_PADDING);
  expect(two.headAligned).toBe(true);
  expect(two.onLoad).toBe(onLayout);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} />));
  expect(renderer.root.findByType('RoomSendList').props.tailPadding).toBe(TRANSCRIPT_TAIL_PADDING);
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
});

it('releases a held desktop landing on keyboard scroll keys and ignores non-scroll keys', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const userScrolled = vi.fn();
  const props = {
    desktopTranscript: true, transcriptStore: createRoomTranscriptStore(),
    hasTranscriptMessages: true,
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
  const props = { desktopTranscript: true, transcriptStore: createRoomTranscriptStore(), hasTranscriptMessages: false, scrollController: controller,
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
  // At offset zero the list can report rows before emitting any scroll frame.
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

it.each([
  { label: 'narrow active web', desktopExperience: false, isArchived: false, expected: '2' },
  { label: 'wide desktop web', desktopExperience: true, isArchived: false, expected: '2' },
  { label: 'narrow archived web', desktopExperience: false, isArchived: true, expected: '4' },
  { label: 'wide archived web', desktopExperience: true, isArchived: true, expected: '4' },
])('uses identical bottom breathing room ($expected) below DesktopRows on $label', ({ desktopExperience, isArchived, expected }) => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([{ id: 'm1', timestamp: 1, text: 'hello', isUser: true }]);
  const props = {
    desktopTranscript: true,
    desktopExperience,
    isArchived,
    transcriptStore: store,
    hasTranscriptMessages: true,
    scrollController: { userScrolled: vi.fn() },
    starPrompt: { prompt: null },
    renderItem: () => null,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const win = renderer.root.findByType(DesktopTranscriptWindow);
  expect(win.props.after.props.paddingBottom).toBe(expected);
});
