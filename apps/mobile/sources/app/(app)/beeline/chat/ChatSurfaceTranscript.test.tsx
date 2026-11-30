import React from 'react';
import { Platform } from 'react-native';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { RoomViewMessage } from '@beeline/buzz-client';
import { useRoomMessageStore } from '@/buzz/room-message-store';
import { createTranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import { useChatTranscriptLanding } from './useChatTranscriptLanding';

vi.mock('react-native', () => ({ View: 'View', FlatList: 'FlatList', Platform: { OS: 'android' } }));
vi.mock('@/ui/grammar-root', () => ({ ListCell: 'ListCell' }));
vi.mock('tamagui', () => ({ YStack: 'YStack' }));
vi.mock('@/ui/grammar', async () => {
  const { createElement } = await import('react');
  return {
    DesktopScroll: 'DesktopScroll',
    ListPad: ({ list, x: _x, y: _y, emptyGrow: _grow, ...rest }: any) => createElement(list, rest),
  };
});
vi.mock('@/buzz/activity-timeline', () => ({ buildTurnActivity: vi.fn() }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_MAX_INPUT_HEIGHT: 100, COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 40 }));
vi.mock('@/buzz/room-send-list', () => ({ RoomSendList: 'RoomSendList' }));
vi.mock('@/buzz/room-scroll-follow', () => ({
  phoneTranscriptTailPadding: () => 40,
  roomOpenLandsOnTail: () => false,
  useScrollFollowOnArrival: () => 'hold',
}));
vi.mock('@/components/buzz/StarPromptCard', () => ({ StarPromptCard: () => null }));
vi.mock('@/components/buzz/RoomUnreadControls', () => ({ RoomUnreadControls: () => null }));
vi.mock('@/components/buzz/TranscriptScrubber', () => ({ TranscriptScrubber: () => null }));

import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';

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
    list: () => ({ toRow: () => true, toNewest() {}, toOffset() {}, toEstimatedRow() {}, shiftBy() {} }),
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
    useChatTranscriptLanding([
      controller, noop, true, noop, displayed, null, false, 'oldest-unread', '', 'room',
      noop, { subscribeCommit: () => noop }, { call: null }, displayed, undefined, undefined,
      undefined, { current: null }, { current: new Map() }, () => true, client, 'reader',
      { room: { id: 'room' } }, history.jumpTo, false, 'complete', { current: null }, noop,
    ] as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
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

it('suppresses initial tail pin on opening unread landing and aligns the first unread row directly at top', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const rows: ChatDisplayMessage[] = [
    { id: 'newest', text: 'newest', timestamp: 3, isUser: false },
    { id: 'unread', text: 'unread', timestamp: 2, isUser: false },
    { id: 'read', text: 'read', timestamp: 1, isUser: false },
  ];
  const frames: Array<() => void> = [];
  const toRow = vi.fn(() => true);
  const toNewest = vi.fn();
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => rows,
    rowIndex: (destination, candidates) => candidates.findIndex(row => row.id === destination.messageId),
    list: () => ({ toRow, toNewest, toOffset() {}, toEstimatedRow() {}, shiftBy() {} }),
    holdsLanding: () => true,
    schedule: work => { frames.push(work); },
  });
  const noop = () => {};
  const observedPinAtRender: boolean[] = [];
  function UnreadOpen() {
    const [, observePhoneTailOffset, landAtNewestMessage, openingLandingPending] = useChatTranscriptLanding([
      controller, noop, false, noop, rows, null, false, 'unread', '', 'room-unread-direct',
      noop, { subscribeCommit: () => noop }, { call: null }, [...rows].reverse(), undefined, undefined,
      undefined, { current: null }, { current: new Map() }, () => true, null, '', null, noop, false,
      'idle', { current: null }, noop,
    ] as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
    observedPinAtRender.push(!openingLandingPending);
    return <ChatSurfaceTranscript {...{
      desktopTranscript: false, transcriptMessages: rows, scrollController: controller,
      phoneScrollList: {}, starPrompt: { prompt: null }, phoneScrollOffsetRef: { current: 0 },
      observePhoneTailOffset, landAtNewestMessage, openingLandingPending,
      transcriptPositions: { observeScroll: noop, observeContentSize: noop, observeVisibleRows: noop },
      allowOlderHistoryRef: { current: false }, phoneListHeightRef: { current: 600 },
      phoneUnderfill: { observeListHeight: noop, observeContentHeight: noop },
      detachedFillMeasuredRef: { current: true }, holdPhoneLanding: noop,
      renderItem: ({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>,
    } as unknown as Props} />;
  }
  await act(async () => { renderer = create(<UnreadOpen />); });
  // On the opening render before layout effects run, tail pinning is already suppressed.
  expect(observedPinAtRender[0]).toBe(false);
  expect(renderer.root.findByType('RoomSendList').props.pinTailOnLayout()).toBe(false);
  await act(async () => { while (frames.length) frames.shift()!(); });
  expect(toRow).toHaveBeenCalledExactlyOnceWith(1, 'unread', 'top');
  expect(toNewest).not.toHaveBeenCalled();
});

it('keeps cold-open phone transcripts pinned to the tail through hydration until the reader drags away', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const rows: ChatDisplayMessage[] = [
    { id: 'newest', text: 'newest', timestamp: 2, isUser: false },
    { id: 'older', text: 'older', timestamp: 1, isUser: false },
  ];
  let displayed: ChatDisplayMessage[] = [];
  const toNewest = vi.fn();
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => displayed,
    rowIndex: (destination, candidates) => candidates.findIndex(row => row.id === destination.messageId),
    list: () => ({ toRow: () => true, toNewest, toOffset() {}, toEstimatedRow() {}, shiftBy() {} }),
    schedule: work => work(),
  });
  const noop = () => {};
  function ColdReadOpen({ messages }: { messages: ChatDisplayMessage[] }) {
    displayed = messages;
    const [, observePhoneTailOffset, landAtNewestMessage, openingLandingPending] = useChatTranscriptLanding([
      controller, noop, false, noop, messages, null, false, null, '', 'room-cold-read',
      noop, { subscribeCommit: () => noop }, { call: null }, [...messages].reverse(), undefined, undefined,
      undefined, { current: null }, { current: new Map() }, () => true, null, '', null, noop, false,
      'idle', { current: null }, noop,
    ] as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
    return <ChatSurfaceTranscript {...{
      desktopTranscript: false, transcriptMessages: messages, scrollController: controller,
      phoneScrollList: {}, starPrompt: { prompt: null }, phoneScrollOffsetRef: { current: 0 },
      observePhoneTailOffset, landAtNewestMessage, openingLandingPending,
      transcriptPositions: { observeScroll: noop, observeContentSize: noop, observeVisibleRows: noop },
      allowOlderHistoryRef: { current: false }, phoneListHeightRef: { current: 600 },
      phoneUnderfill: { observeListHeight: noop, observeContentHeight: noop },
      detachedFillMeasuredRef: { current: true }, holdPhoneLanding: noop,
      renderItem: ({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>,
    } as unknown as Props} />;
  }
  await act(async () => { renderer = create(<ColdReadOpen messages={[]} />); });
  const list = () => renderer.root.findByType('RoomSendList');
  expect(list().props.pinTailOnLayout()).toBe(true);
  await act(async () => renderer.update(<ColdReadOpen messages={rows} />));
  expect(list().props.pinTailOnLayout()).toBe(true);
  // A real reader drag immediately releases the tail pin.
  act(() => list().props.onScrollBeginDrag());
  expect(list().props.pinTailOnLayout()).toBe(false);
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
    desktopTranscript: false, transcriptMessages: [row('draft'), ...history],
    scrollController, phoneScrollList: {}, starPrompt: { prompt: null },
    renderItem: ({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  for (const messages of [props.transcriptMessages, [row('committed'), ...history], [row('next-draft'), row('committed'), ...history]]) {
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
  list().props.onLayoutCommitted();
  expect(observeLayout).toHaveBeenCalledTimes(1);
});

it('does not redraw unchanged transcript rows when surrounding conversation state updates', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const renderItem = vi.fn(({ item }: { item: ChatDisplayMessage }) => <React.Fragment>{item.text}</React.Fragment>);
  const props = {
    desktopTranscript: true,
    transcriptMessages: [{ id: 'one', text: 'one', timestamp: 1, isUser: false }],
    getDesktopRowRefCallback: () => undefined,
    scrollController: {}, phoneScrollList: {}, starPrompt: { prompt: null }, renderItem,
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
    list: () => ({ toRow: () => true, toEstimatedRow() {}, toNewest() {}, toOffset() {}, shiftBy() {} }),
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
    displayed.current = [...(history.attached ? newer : history.rows)].reverse().map(message => ({
      id: message.id, text: message.text, timestamp: message.createdAt, isUser: false,
    }));
    const handled = React.useRef<string | null>(null);
    useChatTranscriptLanding([
      controller, noop, false, noop, displayed.current, history.jump, true, null, target.id, 'corner',
      noop, drafts, { call: null }, [...displayed.current].reverse(), target.id, target.id, 'corner',
      handled, { current: new Map() }, () => true, client, 'viewer', surface, history.jumpTo,
      !history.attached, history.newerStatus, { current: null }, history.loadNewer,
    ] as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
    return <ChatSurfaceTranscript {...{
      desktopTranscript: false, transcriptMessages: displayed.current, anchoredSegmentActive: !history.attached,
      scrollController: controller, phoneScrollList: {}, starPrompt: { prompt: null },
      phoneScrollOffsetRef: { current: 0 }, observePhoneTailOffset: noop,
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
  // Android queues this old tail-offset event behind the programmatic landing.
  // It is not a reader asking to page toward the 80 newer messages.
  const tailEvent = { nativeEvent: {
    contentOffset: { y: 0 }, contentSize: { height: 1800 }, layoutMeasurement: { height: 600 },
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
    list: () => ({ toRow: scroll, toEstimatedRow() {}, toNewest() {}, toOffset() {}, shiftBy() {} }),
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
    rows.current = [...(history.attached ? newer.slice(-30) : history.rows)].reverse().map(m => ({
      id: m.id, text: m.text, timestamp: m.createdAt, isUser: false,
    }));
    const handled = React.useRef<string | null>(null);
    useChatTranscriptLanding([
      controller, noop, false, noop, rows.current, history.jump, true, null, target.id, 'corner',
      noop, drafts, { call: null }, [...rows.current].reverse(), target.id, target.id, 'corner',
      handled, { current: new Map() }, () => true, client, 'viewer', { room: { id: 'corner' } }, history.jumpTo,
      !history.attached, history.newerStatus, { current: null }, history.loadNewer,
    ] as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
    React.useLayoutEffect(() => controller.observeLayout(), [history.rows]);
    return null;
  }
  await act(async () => { renderer = create(<ColdNotification />); });
  act(() => { while (frames.length) frames.shift()!(); });
  expect(scroll).not.toHaveBeenCalled();
  // The server returns at most fourteen newer rows around the target. That
  // short page can trigger native underfill after landing. Finish the bounded
  // window first, instead of declaring that first page ready.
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
  expect(scroll).toHaveBeenCalledWith(20, target.id, 'top');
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
      scrollController: { userScrolled }, phoneScrollList: {}, starPrompt: { prompt: null },
      allowOlderHistoryRef,
      loadOlderTranscriptIfReaderAsked: () => { if (allowOlderHistoryRef.current) loadOlder(); },
    } as unknown as Props;
    act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
    const list = renderer.root.findByType('RoomSendList');
    act(() => list.props.onEndReached());
    expect(loadOlder).not.toHaveBeenCalled();
    act(() => list.props[gesture]());
    act(() => list.props.onEndReached());
    expect(loadOlder).toHaveBeenCalledOnce();
    expect(userScrolled).toHaveBeenCalledOnce();
  } finally {
    Object.assign(Platform, { OS: previous });
  }
});

it('anchors a short thread and detached jump windows at the head instead of leaving blank space above them', () => {
  const props={desktopTranscript:false,leadBlock:<header>Thread</header>,transcriptMessages:[{id:'one',text:'one',timestamp:1,isUser:false}],scrollController:{},phoneScrollList:{},starPrompt:{prompt:null},renderItem:()=>null} as unknown as Props;
  act(()=>{renderer=create(<ChatSurfaceTranscript {...props}/>);});
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(true);
  act(()=>renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null}/>));
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
  act(()=>renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} anchoredSegmentActive/>));
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(true);
});


it('uses the same non-inverted head gutter and keeps leadBlock mounted across 0 -> 1 -> 2 messages', () => {
  const props = {
    desktopTranscript: false, leadBlock: <header>Thread</header>, transcriptMessages: [],
    scrollController: {}, phoneScrollList: {}, starPrompt: { prompt: null },
    emptyLedger: <aside>Start this thread</aside>, renderItem: () => null,
  } as unknown as Props;
  act(() => { renderer = create(<ChatSurfaceTranscript {...props} />); });
  const empty = renderer.root.findByType('RoomSendList').props;
  // Chronological list: never inverted, headAligned stays true, and top (mapped
  // to visual bottom tail padding) stays uniform across 0 -> 1 -> 2 messages.
  expect(empty.inverted).toBeUndefined();
  expect(empty.top).toBe(40);
  expect(empty.headAligned).toBe(true);
  expect(empty.ListFooterComponent).toBeTruthy();
  act(() => renderer.update(<ChatSurfaceTranscript {...props} transcriptMessages={[
    { id: 'one', text: 'one', timestamp: 1, isUser: false },
  ]} />));
  const one = renderer.root.findByType('RoomSendList').props;
  expect(one.inverted).toBeUndefined();
  expect(one.top).toBe(40);
  expect(one.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} transcriptMessages={[
    { id: 'two', text: 'two', timestamp: 2, isUser: false },
    { id: 'one', text: 'one', timestamp: 1, isUser: false },
  ]} />));
  const two = renderer.root.findByType('RoomSendList').props;
  expect(two.inverted).toBeUndefined();
  expect(two.top).toBe(40);
  expect(two.headAligned).toBe(true);
  act(() => renderer.update(<ChatSurfaceTranscript {...props} leadBlock={null} />));
  // Ordinary chats keep their tail padding and bottom-anchored alignment.
  expect(renderer.root.findByType('RoomSendList').props.top).toBe(40);
  expect(renderer.root.findByType('RoomSendList').props.headAligned).toBe(false);
});

it('holds the same streaming cell through growth and collapse until another row can anchor it', async () => {
  const { useChatScrollState } = await import('./useChatScrollState');
  const live = { id: 'live', text: 'Draft', timestamp: 1, isUser: false };
  const other = { ...live, id: 'earlier' };
  const offset = { current: 25 };
  const scrollToOffset = vi.fn();
  let controller!: ReturnType<typeof useChatScrollState>[1];
  function Transcript({ cellKey }: { cellKey: string }) {
    const noop = () => undefined;
    const args = [{ key: (id: string) => id }, noop, noop, () => false, () => ({ current: [live, other] }),
      noop, noop, noop, noop, noop, noop, noop, noop, noop, noop, () => offset, noop, noop, noop, noop, noop, noop];
    const [, scroll, , list, , Cell] = useChatScrollState(args as unknown as Parameters<typeof useChatScrollState>[0]);
    controller = scroll;
    list.current = { scrollToOffset } as never;
    return <Cell cellKey={cellKey} index={0} item={live} />;
  }
  act(() => { renderer = create(<Transcript cellKey="live" />); });
  const layout = (height: number) => act(() => {
    renderer.root.findAllByType('ListCell')[0]!
      .props.onLayout({ nativeEvent: { layout: { height } } });
  });
  controller.observeTailPinned(false);
  controller.observeVisibleRows([live]);
  layout(1200);
  layout(1230);
  controller.observeVisibleRows([live, other]);
  layout(1280);
  controller.observeVisibleRows([live]);
  layout(1260);
  act(() => renderer.update(<Transcript cellKey="replacement" />));
  layout(250);
  expect(scrollToOffset.mock.calls.map(([arg]) => arg.offset)).toEqual([55, 35]);
});
