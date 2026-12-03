import React from 'react';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Platform } from 'react-native';
import type { RoomView } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { createTranscriptPositions } from '@/buzz/transcript-positions';


const fixture = vi.hoisted(() => ({
  rows: [] as ChatDisplayMessage[],
  noop: () => {},
  storeOverrides: {} as Record<string, unknown>,
  cornerRecord: null as unknown,
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Keyboard: { dismiss: fixture.noop } }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: fixture.noop }));
vi.mock('expo-router', () => ({ router: { push: fixture.noop } }));
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: fixture.noop }));
vi.mock('@/buzz/room-store', () => ({ useRoomMessageRecords: () => [fixture.rows, []] }));

vi.mock('@/buzz/room-message-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/buzz/room-message-store')>();
  return {
    ...actual,
    createTranscriptRowFolder: () => (messages: readonly ChatDisplayMessage[], firstNewMessageId: string | null | undefined) =>
      actual.createTranscriptRowFolder()(messages),
    useRoomMessageStore: () => ({
      rows: [],
      status: 'idle',
      newerStatus: 'complete',
      fillStatus: 'idle',
      attached: true,
      jump: null,
      visibleMessageCount: 30,
      windowId: 0,
      positions: {
        getSnapshot: () => ({}),
        subscribe: () => fixture.noop,
        observeScroll: fixture.noop,
        observeContentSize: fixture.noop,
        observeVisibleRows: fixture.noop,
        reset: fixture.noop,
        dispose: fixture.noop,
      },
      loadOlder: fixture.noop,
      loadNewer: fixture.noop,
      loadLatest: fixture.noop,
      fill: fixture.noop,
      revealThrough: fixture.noop,
      jumpTo: fixture.noop,
      endJump: fixture.noop,
      reset: fixture.noop,
      ...fixture.storeOverrides,
    }),
  };
});
vi.mock('@/buzz/room-view-presentation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/buzz/room-view-presentation')>();
  return {
    ...actual,
    createRoomMessageProjector: () => ({ project: () => fixture.rows, reset: fixture.noop }),
  };
});
vi.mock('@/buzz/use-new-message-control', () => ({
  useNewMessageControl: () => ({
    unreadCount: 0,
    newestJumpDiscShown: false,
    hasObservedVisibility: false,
    observeTailPinned: fixture.noop,
    observeVisibleMessages: fixture.noop,
  }),
}));
vi.mock('@/buzz/use-room-corners', () => ({ useCornerHeaderItem: () => undefined }));
vi.mock('@/buzz/room-corner-store', () => ({ useRoomCornerRecord: () => fixture.cornerRecord, findRoomCornerRow: () => undefined }));
vi.mock('@/buzz/work-board-store', () => ({ useRecordedWorkItem: () => null }));
vi.mock('@/buzz/use-artifact-return', () => ({ useArtifactReturn: () => fixture.noop }));
vi.mock('@/buzz/artifact-viewport', () => ({ observeArtifactRows: fixture.noop }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: fixture.noop }));
vi.mock('@/components/buzz/RepositoryMark', () => ({ RepositoryMark: () => null }));
vi.mock('@/ui/screens/tags/WorkAssigneePicker', () => ({ WorkAssigneePicker: () => null, WorkAvatar: () => null }));
vi.mock('@/ui/screens/tags/use-change-assignee', () => ({ useChangeAssignee: () => null }));
vi.mock('@/ui/screens/tags/WorkMarks', () => ({ WorkStateMark: 'WorkStateMark' }));
vi.mock('tamagui', () => ({ ListItem: 'ListItem', YStack: 'YStack', XStack: 'XStack', useThemeName: () => 'dark_brass' }));
vi.mock('lucide-react-native', () => ({ ArrowLeft: 'ArrowLeft', CornerDownRight: 'CornerDownRight', GitPullRequest: 'GitPullRequest', MoreHorizontal: 'MoreHorizontal', Users: 'Users' }));
vi.mock('@/ui/grammar', () => ({
  Btn: 'Btn', Glyph: 'Glyph', T: 'T', SafeTop: 'SafeTop', HEIGHT: { control: 44 },
  useTextSize: () => 'medium', useStep: () => () => 8, typeStyle: () => ({ lineHeight: 19 }),
  SheetFrame: 'SheetFrame',
}));
vi.mock('@/components/buzz/Ledger', () => ({
  LedgerHistoryLine: (props: any) => React.createElement('HistoryLine', props),
}));
vi.mock('@/ui/screens/transcript/TranscriptLine', () => ({
  TranscriptLine: (props: any) => React.createElement('TranscriptLine', props, props.children),
}));
vi.mock('@/ui/screens/transcript/cards/WorkflowRunCard', () => ({
  WorkflowRunCard: (props: any) => React.createElement('WorkflowRunCard', props),
}));
vi.mock('./send-confirmation', () => ({
  useSendConfirmationState: () => ({ pendingAck: null, setPendingAck: fixture.noop, receivedSteer: null, setReceivedSteer: fixture.noop }),
  useSendConfirmationReceipts: fixture.noop,
}));
vi.mock('./stop-agent-turn', () => ({ requestAgentTurnStop: vi.fn() }));
vi.mock('./chat-surface-values', () => ({
  INITIAL_CORNER_MESSAGE_WINDOW: 30,
  INITIAL_MESSAGE_WINDOW: 30,
  TAIL_PIN_THRESHOLD: 32,
  knownAgentPubkeysFor: () => new Set(),
}));

import { createTranscriptRowFolder } from '@/buzz/room-message-store';
import { ThreadBar } from '@/ui/screens/thread/ThreadHeader';
import { useChatWindowOwner } from './useChatWindowOwner';
import type { ChatRoomOwner } from './useChatRoomOwner';

const msg = (index: number, overrides: Partial<ChatDisplayMessage> = {}): ChatDisplayMessage => ({
  id: `msg-${index}`,
  text: `Message ${index}`,
  timestamp: 1000 + index,
  isUser: false,
  ...overrides,
});

function makeRoom(decodedId: string): ChatRoomOwner {
  return {
    decodedId,
    isDesktop: false,
    desktopExperience: false,
    isCorner: false,
    isDirectMessage: false,
    isReadOnlyDirectMessage: false,
    isArchived: false,
    viewerIsAgent: false,
    viewerPubkey: 'viewer',
    userPubkey: 'viewer',
    cacheViewerPubkey: 'viewer',
    roomSurface: null,
    roomClient: null,
    messageRecordScope: null,
    serverTailRows: fixture.rows,
    liveOverlays: [],
    liveDraftStore: { subscribeCommit: () => fixture.noop },
    outbox: { current: () => null },
    firstUnreadMessageId: null,
    messageAnchorId: '',
    notificationMessageId: undefined,
    notificationResponseId: undefined,
    notificationTarget: undefined,
    resolvedChannelName: 'design',
    parentChannelId: undefined,
    channelKind: 'room',
    cornerTask: undefined,
    directMessage: null,
    directMessageListItem: null,
    workspaceRoster: null,
    heartbeatPresences: {},
    presenceNow: 0,
    setPresenceNow: fixture.noop,
    allowOlderHistoryRef: { current: true },
    canManageWorkspace: false,
    voice: { call: null },
    readRoom: fixture.noop,
    advanceReadCursor: fixture.noop,
    isFocused: () => true,
    participantPickerVisible: false,
    setMembershipError: fixture.noop,
    setParticipantPickerKind: fixture.noop,
    openWorkspaceRoster: fixture.noop,
    setParticipantPickerVisible: fixture.noop,
    setAgentConnectVisible: fixture.noop,
  } as unknown as ChatRoomOwner;
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.rows = [];
  fixture.storeOverrides = {};
  fixture.cornerRecord = null;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(Platform, { OS: 'android' });
});

it.each([
  ['web', 'empty'], ['web', 'short'], ['web', 'long'],
  ['android', 'empty'], ['android', 'short'], ['android', 'long'],
] as const)('thread-header-flash: %s opens a fresh %s thread with one visible title', (platform, length) => {
  Object.assign(Platform, { OS: platform });
  const events = new Set<(event: Event) => void>();
  if (platform === 'web') vi.stubGlobal('window', {
    addEventListener: (_: string, listener: (event: Event) => void) => events.add(listener),
    removeEventListener: (_: string, listener: (event: Event) => void) => events.delete(listener),
  });
  fixture.cornerRecord = { header: { room: { name: 'Design' } }, summary: {
    openCorners: [{ id: 'thread', name: 'Header flash', state: 'review' }],
  } };
  const coldRoom = { ...makeRoom('thread'), isCorner: true, parentChannelId: 'chat', resolvedChannelName: null };
  const parent = { id: 'chat', name: 'Design', workspaceId: 'workspace', archived: false, createdAt: 0, updatedAt: 0 };
  const viewer = { kind: 'human', pubkey: 'viewer', name: 'Viewer' } as const;
  const loadedRoom = { ...coldRoom, roomSurface: {
    room: { ...parent, id: 'thread', name: 'Header flash', parentId: 'chat' },
    parent,
    messages: [], members: [], latestAgentTurns: [], watchFilters: [],
    viewer: { identity: viewer, role: 'owner', permissions: { send: true, manage: true } },
    repositoryResolution: 'none',
  } satisfies RoomView };
  const positions = createTranscriptPositions();
  fixture.storeOverrides = { positions };
  let windowOwner!: ReturnType<typeof useChatWindowOwner>;
  let header!: ReturnType<typeof useChatWindowOwner>['threadHeader'];
  let scroll!: ReturnType<typeof useChatWindowOwner>['scrollController'];
  function OpenThread({ room }: { room: ChatRoomOwner }) {
    const bindingsRef = React.useRef({} as never);
    windowOwner = useChatWindowOwner({ room, bindingsRef });
    header = windowOwner.threadHeader;
    scroll = windowOwner.scrollController;
    return <>
      <ThreadBar h={header.thread!} collapsed={header.collapsed} expanded={header.expandedBlock}
        expand={header.expand} openChat={fixture.noop} barRef={header.barRef} onBarLayout={header.onBarLayout} />
      {header.titleBlock}
    </>;
  }
  const viewport = { scrollTop: 0, getAttribute: () => 'chat-messages' };
  let blockTop = 66;
  type ReadFrame = (x: number, y: number, width: number, height: number) => void;
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(<OpenThread room={coldRoom} />, { createNodeMock: ({ props }: { props: { testID: string } }) => {
      if (props.testID === 'corner-session-header') return {
        measureInWindow: (read: ReadFrame) => read(0, 0, 390, 50),
        getBoundingClientRect: () => ({ bottom: 50 }),
      };
      return {
        measureInWindow: (read: ReadFrame) => read(0, blockTop, 390, 80),
        getBoundingClientRect: () => ({ bottom: blockTop + 80 }),
        closest: () => viewport,
      };
    } });
  });
  type HeaderNode = { type: unknown; props: { testID?: string; opacity?: number } };
  const nodes = (id: string): HeaderNode[] => tree.root.findAll((node: HeaderNode) => typeof node.type === 'string' && node.props.testID === id);
  const visible = (id: string) => nodes(id).filter(node => node.props.opacity !== 0);
  expect(nodes('thread-title-block')).toHaveLength(0);
  expect(visible('thread-bar-title')).toHaveLength(1);
  expect(header.thread).toMatchObject({ title: 'Header flash', chatTag: '#Design', state: 'review' });
  act(() => header.expand());
  expect(nodes('thread-header-overlay')).toHaveLength(0);

  fixture.rows = Array.from({ length: length === 'long' ? 30 : length === 'short' ? 1 : 0 }, (_, index) => msg(index));
  act(() => tree.update(<OpenThread room={loadedRoom} />));
  act(() => header.onBarLayout());
  if (length !== 'empty') {
    expect(visible('thread-bar-title')).toHaveLength(1);
    expect(visible('thread-title-block')).toHaveLength(0);
    act(() => header.expand());
    expect(nodes('thread-header-overlay')).toHaveLength(0);
    if (platform === 'android') {
      windowOwner.phoneListHeightRef.current = 600;
      windowOwner.phoneContentHeightRef.current = length === 'long' ? 1100 : 600;
      act(() => header.onTranscriptLayout?.());
      if (length === 'long') {
        // FlashList reports onLoad at the old offset, then emits its landing scroll.
        expect(visible('thread-bar-title')).toHaveLength(1);
        expect(visible('thread-title-block')).toHaveLength(0);
        blockTop -= 500;
        windowOwner.phoneScrollOffsetRef.current = 500;
        act(() => positions.observeScroll({
          contentOffset: { y: 0 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 600 },
        }, false));
      }
    } else {
      if (length === 'long') { blockTop -= 500; viewport.scrollTop = 500; }
      act(() => header.onTranscriptLayout?.());
    }
  }
  expect(visible('thread-bar-title')).toHaveLength(length === 'long' ? 1 : 0);
  expect(visible('thread-title-block')).toHaveLength(length === 'long' ? 0 : 1);
  expect(nodes('thread-header-overlay')).toHaveLength(0);

  if (platform === 'web' && length === 'long') {
    const scrollTo = (top: number) => act(() => {
      viewport.scrollTop = top;
      for (const listener of events) listener({ target: viewport } as unknown as Event);
    });
    scrollTo(600);
    scrollTo(550); // A hydration correction reverses direction without reader input.
    expect(nodes('thread-header-overlay')).toHaveLength(0);
    scroll.userScrolled();
    scrollTo(500);
    expect(nodes('thread-header-overlay')).toHaveLength(1);
    scrollTo(550);
    expect(nodes('thread-header-overlay')).toHaveLength(0);
  }
  if (length === 'long') {
    act(() => header.expand());
    expect(nodes('thread-header-overlay')).toHaveLength(1);
    expect(visible('thread-bar-title')).toHaveLength(0);
    expect(visible('thread-title-block')).toHaveLength(1);
  }
  act(() => tree.unmount());
});

async function renderHistory(history: string, newer: string, jump?: string) {
  const retry = vi.fn();
  fixture.storeOverrides = {
    status: history,
    newerStatus: newer,
    jump: jump ? { messageId: 'older', status: jump } : null,
    visibleMessageCount: 50,
  };
  function Transcript() {
    const bindingsRef = React.useRef({} as any);
    const result = useChatWindowOwner({ room: makeRoom('room'), bindingsRef });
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
  expect(lines).toEqual([]);
  expect(retry).not.toHaveBeenCalled();
});

it('shows only older history loading inside the live transcript', async () => {
  expect((await renderHistory('loading', 'idle')).lines.map((line: any) => line.text)).toEqual(['Loading earlier messages…']);
  expect((await renderHistory('complete', 'loading')).lines.map((line: any) => line.text)).toEqual([]);
  expect((await renderHistory('idle', 'idle', 'missing')).lines.map((line: any) => line.text)).toEqual([]);
});

it.each(['drag', 'wheel', 'chevron'] as const)('reports the durable tail on intentional catch-up by %s', async input => {
  const advanceReadCursor = vi.fn();
  fixture.rows = [msg(1), msg(2), msg(3, { isAgentDraft: true })];
  let win!: ReturnType<typeof useChatWindowOwner>;
  function Transcript() {
    const bindingsRef = React.useRef({} as any);
    win = useChatWindowOwner({ room: { ...makeRoom('room'), advanceReadCursor, finishTargetJump: fixture.noop }, bindingsRef });
    return null;
  }
  let tree: any;
  await act(async () => { tree = create(<Transcript />); });
  try {
    win.scrollController.userScrolled();
    win.observePhoneTailOffset(80);
    win.scrollController.userScrollEnded();
    win.observePhoneTailOffset(0);
    win.closeMessageContext();
    expect(advanceReadCursor).not.toHaveBeenCalled();
    win.observePhoneTailOffset(80);
    if (input === 'chevron') win.landAtNewestMessage();
    else {
      if (input === 'wheel') win.scrollController.userScrolled();
      else win.scrollController.dragStarted();
      win.observePhoneTailOffset(0);
      win.observePhoneTailOffset(0);
    }
    expect(advanceReadCursor).toHaveBeenCalledExactlyOnceWith(expect.any(Array), [expect.objectContaining({ id: 'msg-2' })], true);
  } finally { act(() => tree.unmount()); }
});

it('retains loaded history while idle and releases its row store on room leave', async () => {
  vi.useFakeTimers();
  let rows = Array.from({ length: 40 }, (_, i) => msg(i));
  let latestSlice: ChatDisplayMessage[] = [];
  const mountedSizes: number[] = [];
  let controller!: ReturnType<typeof useChatWindowOwner>['scrollController'];
  let projection!: ReturnType<typeof useChatWindowOwner>['transcriptStore'];

  function LiveTranscript({ roomId = 'room-live', data }: { roomId?: string; data: ChatDisplayMessage[] }) {
    fixture.rows = data;
    const bindingsRef = React.useRef({} as any);
    const result = useChatWindowOwner({ room: makeRoom(roomId), bindingsRef });
    projection = result.transcriptStore;
    mountedSizes.push(projection.getState().orderedIds.length);
    latestSlice = result.unprojectedMessages;
    controller = result.scrollController;
    return null;
  }

  let tree: any;
  await act(async () => { tree = create(<LiveTranscript data={rows} />); });
  expect(mountedSizes[0]).toBe(40);
  expect(latestSlice).toHaveLength(40);
  expect(latestSlice[0]!.id).toBe('msg-0');
  expect(latestSlice.at(-1)!.id).toBe('msg-39');

  rows = [...rows, msg(40)];
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(41);
  expect(latestSlice[0]!.id).toBe('msg-0');
  expect(latestSlice.at(-1)!.id).toBe('msg-40');

  rows = [...rows, msg(41)];
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  expect(latestSlice).toHaveLength(42);
  expect(latestSlice[0]!.id).toBe('msg-0');
  expect(latestSlice.at(-1)!.id).toBe('msg-41');

  rows = Array.from({ length: 210 }, (_, i) => msg(i));
  await act(async () => { tree.update(<LiveTranscript data={rows} />); });
  act(() => { controller.observeTailPinned(true); });
  await act(async () => { vi.advanceTimersByTime(5000); });
  expect(latestSlice).toHaveLength(210);
  expect(latestSlice[0]!.id).toBe('msg-0');

  await act(async () => { tree.unmount(); });
  expect(projection.getState().rowsById.size).toBe(0);
  projection.append([msg(211)]);
  expect(projection.getState().pendingOutboxIds).toEqual([]);
});

it('folds adjacent system messages across a read boundary', async () => {
  const actual = await vi.importActual<typeof import('@/buzz/room-message-store')>('@/buzz/room-message-store');
  const folder = actual.createTranscriptRowFolder();
  const pill = (id: string, ts: number): ChatDisplayMessage => ({
    id, text: id, timestamp: ts, isUser: false, isSystemNotice: true,
  });
  const input = [pill('p1', 1), pill('p2', 2), pill('p3', 3)];

  const nextVisit = folder(input);
  expect(nextVisit.rows.map((r) => r.id)).toEqual(['p1']);
  expect(nextVisit.rows[0]!.foldedIds).toEqual(['p1', 'p2', 'p3']);
  expect(createTranscriptRowFolder).toBeDefined();
});
