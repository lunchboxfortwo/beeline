import React from 'react';
import { useStore } from 'zustand';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { resolveTheme } from '@beeline/design-tokens';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Platform } from 'react-native';
import type { RoomView } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';


const fixture = vi.hoisted(() => ({
  rows: [] as ChatDisplayMessage[],
  noop: () => {},
  visits: null as { count: number } | null,
  storeOverrides: {} as Record<string, unknown>,
  cornerRecord: null as unknown,
  workflowMount: vi.fn(),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Keyboard: { dismiss: fixture.noop } }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: fixture.noop }));
vi.mock('expo-router', () => ({ router: { push: fixture.noop } }));
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: fixture.noop }));
vi.mock('@/sync/transport/live-connection', () => ({ sharedLiveConnection: () => ({ subscribeConnected: () => () => {} }) }));
vi.mock('@/buzz/room-view-presentation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/buzz/room-view-presentation')>();
  return {
    ...actual,
    createRoomMessageProjector: () => {
      if (!fixture.visits) return { project: () => fixture.rows, reset: fixture.noop };
      const projector = actual.createRoomMessageProjector();
      return { ...projector, project(...args: Parameters<typeof projector.project>) {
        const rows = projector.project(...args);
        for (const row of rows) {
          const id = row.id;
          Object.defineProperty(row, 'id', {
            configurable: true,
            get() {
              if (fixture.visits) fixture.visits.count++;
              return id;
            },
          });
        }
        return rows;
      } };
    },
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
  SheetFrame: 'SheetFrame', Copy: 'Copy',
}));
// The real pill renders, so the loading path is checked against its actual fill.
vi.mock('@/components/buzz/Ledger', async () => {
  const { HistoryPill } = await vi.importActual<typeof import('@/ui/screens/transcript/TranscriptMarkers')>('@/ui/screens/transcript/TranscriptMarkers');
  return { LedgerHistoryPill: HistoryPill };
});
vi.mock('@/ui/screens/transcript/TranscriptLine', () => ({
  TranscriptLine: (props: any) => React.createElement('TranscriptLine', props, props.children),
}));
vi.mock('@/ui/screens/transcript/cards/WorkflowRunCard', () => {
  function useWorkflow(roomId: string | undefined) {
    React.useEffect(() => { if (roomId) fixture.workflowMount(roomId); }, [roomId]);
    return undefined;
  }
  return {
    useWorkflowRunCardDetail: useWorkflow,
    WorkflowRunCard: ({ roomId }: { roomId: string }) => useWorkflow(roomId) ?? null,
  };
});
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

import { ledgerDayCaption } from '@/buzz/message-dates';
import { shouldShowReplyReference } from '@/buzz/reply-reference';
import { createTranscriptRowFolder } from '@/buzz/room-message-store';
import { ThreadBar } from '@/ui/screens/thread/ThreadHeader';
import { buildMessageIndexes } from './chat-roster';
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
    history: { rows: [], status: 'idle', loadOlder: fixture.noop, retryOlder: fixture.noop, ...fixture.storeOverrides },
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
  fixture.visits = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.assign(Platform, { OS: 'android' });
});

it.each([
  ['web', 'empty'], ['web', 'short'], ['web', 'long'],
  ['android', 'empty'], ['android', 'short'], ['android', 'long'],
] as const)('thread-header-flash: %s opens a fresh %s thread with one visible title', (platform, length) => {
  const long = length === 'long';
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
  let windowOwner!: ReturnType<typeof useChatWindowOwner>;
  let header!: ReturnType<typeof useChatWindowOwner>['threadHeader'];
  function OpenThread({ room }: { room: ChatRoomOwner }) {
    const bindingsRef = React.useRef({} as never);
    windowOwner = useChatWindowOwner({ room, bindingsRef });
    header = windowOwner.threadHeader;
    return <>
      <ThreadBar h={header.thread!} collapsed={header.collapsed} expanded={header.expandedBlock}
        expand={header.expand} openChat={fixture.noop} barRef={header.barRef} onBarLayout={header.onBarLayout} />
      {header.titleBlock?.content}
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

  fixture.rows = Array.from({ length: long ? 30 : length === 'short' ? 1 : 0 }, (_, index) => msg(index));
  act(() => tree.update(<OpenThread room={{ ...loadedRoom, serverTailRows: fixture.rows as never }} />));
  act(() => header.onBarLayout());
  if (length !== 'empty') {
    expect(visible('thread-bar-title')).toHaveLength(1);
    expect(visible('thread-title-block')).toHaveLength(0);
    act(() => header.expand());
    expect(nodes('thread-header-overlay')).toHaveLength(0);
    // Web measures the block against the list's DOM scroller; the phone reads
    // the position store, whose offsets count from the tail.
    if (platform === 'web') {
      if (long) { blockTop -= 500; viewport.scrollTop = 500; }
      act(() => header.titleBlock?.onLayout());
    } else {
    act(() => windowOwner.transcriptPositions.observeScroll({
      contentOffset: { y: long ? 500 : 0 }, contentSize: { height: long ? 1100 : 600 }, layoutMeasurement: { height: 600 },
    }, false));
    act(() => header.titleBlock?.onLayout());
    if (long) {
      // FlashList reports onLoad at the old offset, then emits its landing scroll.
      expect(visible('thread-bar-title')).toHaveLength(1);
      expect(visible('thread-title-block')).toHaveLength(0);
      blockTop -= 500;
      act(() => windowOwner.transcriptPositions.observeScroll({
        contentOffset: { y: 0 }, contentSize: { height: 1100 }, layoutMeasurement: { height: 600 },
      }, false));
    }
    }
  }
  expect(visible('thread-bar-title')).toHaveLength(long ? 1 : 0);
  expect(visible('thread-title-block')).toHaveLength(long ? 0 : 1);
  expect(nodes('thread-header-overlay')).toHaveLength(0);

  if (long) {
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
  const pills = tree.root.findAll((node: any) => node.props.testID === 'transcript-history-pill' && typeof node.type === 'string');
  const lines = pills.map((pill: any) => ({ ...pill.props, text: pill.findByType('Copy').props.children }));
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
  const [pill, ...rest] = (await renderHistory('loading', 'idle')).lines;
  expect(rest).toEqual([]);
  expect(pill.text).toBe('Loading earlier messages…');
  // An opaque fill keeps the floating text off message text in both themes.
  expect(pill).toMatchObject({ backgroundColor: 'raised', borderRadius: 'full', borderColor: 'stroke' });
  for (const mode of ['light', 'dark'] as const) expect(resolveTheme(mode, 'brass').bgRaised).toMatch(/^#[0-9a-f]{6}$/i);
  expect((await renderHistory('idle', 'idle')).lines).toEqual([]);
  expect((await renderHistory('complete', 'loading')).lines.map((line: any) => line.text)).toEqual([]);
  expect((await renderHistory('idle', 'idle', 'missing')).lines.map((line: any) => line.text)).toEqual([]);
});

it('keeps the thread workflow subscription when its transcript footer remounts', async () => {
  const room = { ...makeRoom('thread'), isCorner: true, parentChannelId: 'chat' };
  fixture.workflowMount.mockClear();
  function Transcript({ listKey }: { listKey: string }) {
    const bindingsRef = React.useRef({} as any);
    const win = useChatWindowOwner({ room, bindingsRef });
    return <React.Fragment key={listKey}>{win.transcriptForwardLine}</React.Fragment>;
  }
  let tree: ReturnType<typeof create>;
  await act(async () => { tree = create(<Transcript listKey="empty" />); });
  await act(async () => tree.update(<Transcript listKey="messages" />));
  expect(fixture.workflowMount).toHaveBeenCalledExactlyOnceWith('thread');
  await act(async () => tree.unmount());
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
    const at = (tail: number) => win.navigation.observeScroll({
      contentOffset: { y: 400 - tail }, contentSize: { height: 1000 }, layoutMeasurement: { height: 600 },
    } as never);
    win.navigation.readerScrolled(true);
    at(80);
    win.navigation.readerScrolled(false);
    at(0);
    expect(advanceReadCursor).not.toHaveBeenCalled();
    at(80);
    if (input === 'chevron') win.landAtNewestMessage();
    else {
      // A wheel and a drag both reach the list as the reader scrolling.
      win.navigation.readerScrolled(true);
      at(0);
      at(0);
    }
    expect(advanceReadCursor).toHaveBeenCalledExactlyOnceWith(expect.any(Array), [expect.objectContaining({ id: 'msg-2' })], true);
  } finally { act(() => tree.unmount()); }
});

it('retains loaded history while idle and releases its row store on room leave', async () => {
  vi.useFakeTimers();
  let rows = Array.from({ length: 40 }, (_, i) => msg(i));
  let latestSlice: ChatDisplayMessage[] = [];
  const mountedSizes: number[] = [];
  let navigation!: ReturnType<typeof useChatWindowOwner>['navigation'];
  let projection!: ReturnType<typeof useChatWindowOwner>['transcriptStore'];

  function LiveTranscript({ roomId = 'room-live', data }: { roomId?: string; data: ChatDisplayMessage[] }) {
    fixture.rows = data;
    const bindingsRef = React.useRef({} as any);
    const result = useChatWindowOwner({ room: makeRoom(roomId), bindingsRef });
    projection = result.transcriptStore;
    mountedSizes.push(projection.getState().orderedIds.length);
    latestSlice = result.unprojectedMessages;
    navigation = result.navigation;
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
  act(() => navigation.observeScroll({
    contentOffset: { y: 400 }, contentSize: { height: 1000 }, layoutMeasurement: { height: 600 },
  } as never));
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
  expect(actual.createTranscriptRowFolder()(input)).toBe(nextVisit);
  const separator = msg(4);
  const rows = [...input, separator, pill('p5', 5), pill('p6', 6)];
  const before = folder(rows);
  const edited = [...rows.slice(0, -1), pill('changed', 7)];
  const after = folder(edited);
  expect(after).toEqual(actual.foldTranscriptRows(edited));
  expect(after.rows[0]).toBe(before.rows[0]);
  expect(createTranscriptRowFolder).toBeDefined();
});

it.each([32, 4096])('edits a history row, and advances a live tool and a turn heartbeat without walking history (%i rows)', async count => {
  const id = 'edit-' + count;
  const author = { pubkey: 'person', kind: 'human' as const, name: 'Person' };
  const history = Array.from({ length: count }, (_, index) => ({
    id: String(index), text: 'before', createdAt: index, author, presentation: 'message' as const,
    ...(index === count / 2 ? { reply: { channelId: id, eventId: '0', rootId: '0' } } : {}),
  }));
  fixture.visits = { count: 0 };
  const turn = { agentPubkey: 'agent', requestId: 'turn', status: 'working' as const, startedAt: count, createdAt: count };
  const draft = { kind: 'draft' as const, key: 'draft', stableId: 'draft', agentPubkey: 'agent', requestId: 'turn',
    closed: false, createdAt: count, activeTool: { kind: 'read' as const, id: 'a', progress: 1 } };
  const base = makeRoom(id);
  let room: ChatRoomOwner = { ...base, messageRecordScope: 'scope', serverTailRows: history.slice(-1),
    history: { ...base.history, rows: history.slice(0, -1) }, liveOverlays: [draft],
    roomSurface: { room: { id }, messages: [], members: [], latestAgentTurns: [turn], pendingAgentCommands: [],
      viewer: { permissions: { send: true } } } as unknown as ChatRoomOwner['roomSurface'] };
  let win!: ReturnType<typeof useChatWindowOwner>;
  function Chat() {
    win = useChatWindowOwner({ room, bindingsRef: React.useRef({} as any) });
    return <Output store={win.transcriptStore} />;
  }
  function Output({ store }: { store: typeof win.transcriptStore }) {
    const text = useStore(store, state => state.rowsById.get(String(count / 2))?.text);
    const progress = useStore(store, state => state.rowsById.get('active-turn-stream:agent:turn')?.activeTool?.progress);
    return <span>{text} {progress}</span>;
  }
  let tree: any;
  await act(async () => { tree = create(<Chat />); });
  try {
    const ids = win.transcriptStore.getState().orderedIds;
    const index = count / 2;
    const original = history[index]!;
    // The Room query hands the window a new page with the edited row.
    const edited = history.map(row => row === original ? { ...original, text: 'go' } : row);
    room = { ...room, history: { ...room.history, rows: edited.slice(0, -1) } };
    await act(async () => tree.update(<Chat />));
    expect(win.transcriptMessages[index]?.text).toBe('go');
    expect(win.visibleMessageById.get(original.id)?.text).toBe('go');
    expect(win.answerByMessageId.get('0')?.decision).toBe('open');
    expect(win.immediatelyPrecedingVisibleMessageById.get(String(index + 1))?.text).toBe('go');
    expect(win.transcriptStore.getState().rowsById.get(original.id)?.text).toBe('go');
    expect(win.transcriptStore.getState().orderedIds).toEqual(ids);
    expect(tree.root.findByType('span').children.join('')).toBe('go 1');
    fixture.visits.count = 0;
    room = { ...room, liveOverlays: [{ ...draft, activeTool: { ...draft.activeTool, progress: 2 } }] };
    await act(async () => tree.update(<Chat />));
    expect(tree.root.findByType('span').children.join('')).toBe('go 2');
    expect(fixture.visits.count).toBeLessThanOrEqual(16);
    const tail = { ...history[count - 1]!, text: 'tail edit' };
    await act(async () => {
      room = { ...room, serverTailRows: [tail] };
      tree.update(<Chat />);
    });
    expect(win.visibleMessageById.get(tail.id)?.text).toBe('tail edit');
    expect(win.immediatelyPrecedingVisibleMessageById.get('active-turn-stream:agent:turn')?.text).toBe('tail edit');
    const heartbeat = { ...turn, createdAt: count + 1, version: 2 };
    fixture.visits.count = 0;
    await act(async () => {
      room = { ...room, roomSurface: { ...room.roomSurface!, latestAgentTurns: [heartbeat] } };
      tree.update(<Chat />);
    });
    expect(fixture.visits.count).toBeLessThanOrEqual(16);
  } finally { act(() => tree.unmount()); }
});

it('gives same-day live, draft, and activity rows their preceding message without breaking reply-reference suppression or day rollovers', () => {
  const nowMs = new Date(2026, 11, 3, 15, 39, 0).getTime();
  const ts = (day: number, hour: number, minute: number) =>
    Math.floor(new Date(2026, 11, day, hour, minute, 0).getTime() / 1000);

  const yesterdayHuman = msg(1, {
    id: 'yesterday-human',
    timestamp: ts(2, 23, 55),
    isUser: true,
  });
  const todayHuman = msg(2, {
    id: 'today-human',
    timestamp: ts(3, 15, 35),
    isUser: true,
  });
  const todayReply = msg(3, {
    id: 'today-reply',
    timestamp: ts(3, 15, 36),
    pubkey: 'crayon',
    isAgentAuthor: true,
  });
  const durableActivity = msg(4, {
    id: 'durable-activity',
    timestamp: ts(3, 15, 37),
    pubkey: 'crayon',
    isAgentAuthor: true,
    isAgentActivity: true,
  });
  const draftRow = msg(5, {
    id: 'draft-row',
    timestamp: ts(3, 15, 38),
    pubkey: 'crayon',
    isAgentAuthor: true,
    isAgentActivity: true,
    isAgentDraft: true,
    isAgentLiveTurn: true,
  });
  const joinedLiveTurn = msg(6, {
    id: 'active-turn-stream:crayon:req-1',
    timestamp: ts(3, 15, 38),
    pubkey: 'crayon',
    isAgentAuthor: true,
    isAgentActivity: true,
    isAgentLiveTurn: true,
  });
  const followUpReply = msg(7, {
    id: 'follow-up-reply',
    timestamp: ts(3, 15, 39),
    pubkey: 'crayon',
    isAgentAuthor: true,
    replyToId: todayReply.id,
  });

  // Case 1 & 2: same-day activity/draft/joined rows get no "Today" caption,
  // while the ordinary agent reply after them still suppresses its reply quote.
  const combined = [yesterdayHuman, todayHuman, todayReply, durableActivity, draftRow, followUpReply];
  const visible = [yesterdayHuman, todayHuman, todayReply, durableActivity, joinedLiveTurn, followUpReply];
  const { preceding } = buildMessageIndexes(combined, visible);

  expect(ledgerDayCaption(yesterdayHuman.timestamp, preceding.get(yesterdayHuman.id)?.timestamp, nowMs)).toBe('Yesterday');
  expect(ledgerDayCaption(todayHuman.timestamp, preceding.get(todayHuman.id)?.timestamp, nowMs)).toBe('Today');
  expect(ledgerDayCaption(todayReply.timestamp, preceding.get(todayReply.id)?.timestamp, nowMs)).toBeNull();
  expect(preceding.get(durableActivity.id)).toBe(todayReply);
  expect(ledgerDayCaption(durableActivity.timestamp, preceding.get(durableActivity.id)?.timestamp, nowMs)).toBeNull();
  expect(preceding.get(draftRow.id)).toBe(durableActivity);
  expect(ledgerDayCaption(draftRow.timestamp, preceding.get(draftRow.id)?.timestamp, nowMs)).toBeNull();
  expect(preceding.get(joinedLiveTurn.id)).toBe(durableActivity);
  expect(ledgerDayCaption(joinedLiveTurn.timestamp, preceding.get(joinedLiveTurn.id)?.timestamp, nowMs)).toBeNull();
  expect(preceding.get(followUpReply.id)).toBe(todayReply);
  expect(shouldShowReplyReference({
    replyToId: followUpReply.replyToId,
    speaksAsAgent: true,
    immediatelyPrecedingMessage: preceding.get(followUpReply.id),
  })).toBe(false);

  // Case 3: genuine first row of a new day (ordinary or activity) still shows "Today",
  // and a second activity row right after it does not repeat "Today".
  const midnightActivity = msg(8, {
    id: 'midnight-activity',
    timestamp: ts(3, 0, 1),
    pubkey: 'crayon',
    isAgentAuthor: true,
    isAgentActivity: true,
    isAgentLiveTurn: true,
  });
  const secondMidnightActivity = msg(9, {
    id: 'midnight-activity-2',
    timestamp: ts(3, 0, 2),
    pubkey: 'crayon',
    isAgentAuthor: true,
    isAgentActivity: true,
  });
  const rollover = buildMessageIndexes(
    [yesterdayHuman, midnightActivity, secondMidnightActivity],
    [yesterdayHuman, midnightActivity, secondMidnightActivity],
  );
  expect(ledgerDayCaption(midnightActivity.timestamp, rollover.preceding.get(midnightActivity.id)?.timestamp, nowMs)).toBe('Today');
  expect(ledgerDayCaption(secondMidnightActivity.timestamp, rollover.preceding.get(secondMidnightActivity.id)?.timestamp, nowMs)).toBeNull();
});

it('attaches preceding message to a projected active-turn stream row in useChatWindowOwner', async () => {
  const nowMs = new Date(2026, 11, 3, 15, 39, 0).getTime();
  const baseTs = Math.floor(new Date(2026, 11, 3, 15, 36, 0).getTime() / 1000);
  const reply = msg(1, { id: 'crayon-1536', text: 'Here is the answer', timestamp: baseTs, pubkey: 'crayon', isAgentAuthor: true });
  fixture.rows = [reply];
  const turn = {
    agentPubkey: 'crayon',
    requestId: 'req-live',
    status: 'working' as const,
    startedAt: baseTs + 120,
    createdAt: baseTs + 120,
  };
  const draft = {
    kind: 'draft' as const,
    key: 'draft:crayon:req-live',
    stableId: 'draft:crayon:req-live',
    agentPubkey: 'crayon',
    requestId: 'req-live',
    closed: false,
    createdAt: baseTs + 120,
    activeTool: { kind: 'read' as const, id: 'tool-1', label: 'Checked files' },
  };
  const room: ChatRoomOwner = {
    ...makeRoom('live-day-room'),
    liveOverlays: [draft],
    roomSurface: {
      room: { id: 'live-day-room', name: 'beeline' },
      messages: [],
      members: [],
      latestAgentTurns: [turn],
      pendingAgentCommands: [],
      viewer: { permissions: { send: true } },
    } as unknown as ChatRoomOwner['roomSurface'],
  };
  let win!: ReturnType<typeof useChatWindowOwner>;
  function Harness() {
    win = useChatWindowOwner({ room, bindingsRef: React.useRef({} as any) });
    return null;
  }
  let tree: any;
  await act(async () => { tree = create(<Harness />); });
  try {
    const joined = win.visibleMessages.find((row) => row.id === 'active-turn-stream:crayon:req-live');
    expect(joined).toBeDefined();
    const prev = win.immediatelyPrecedingVisibleMessageById.get(joined!.id);
    expect(prev?.id).toBe(reply.id);
    expect(ledgerDayCaption(joined!.timestamp, prev?.timestamp, nowMs)).toBeNull();
  } finally {
    act(() => tree.unmount());
  }
});

it.each([
  ['failed', false],
  ['abandoned', false],
  ['done', true],
] as const)('keeps attribution on a same-agent live turn immediately after a hidden %s workflow handoff (continued=%s)', async (end, expectContinued) => {
  const crayon = { pubkey: 'crayon', kind: 'agent' as const, name: 'Crayon', handle: 'crayon' };
  const baseTs = Math.floor(new Date(2026, 11, 3, 15, 36, 0).getTime() / 1000);
  const open = msg(1, {
    id: 'open',
    text: 'Starting run',
    timestamp: baseTs,
    orderAtMs: baseTs * 1_000,
    pubkey: crayon.pubkey,
    authorIdentity: crayon,
    isAgentAuthor: true,
  });
  const hiddenHandoff = msg(2, {
    id: `wf-${end}`,
    text: `Crayon handed off ${end}`,
    timestamp: baseTs + 30,
    orderAtMs: (baseTs + 30) * 1_000,
    isSystemNotice: true,
    presentation: 'card',
    workflowRunEnd: end,
    systemEvent: { kind: 'workflow-handoff', verb: 'handed off', subject: { kind: 'agent', name: 'Crayon' } },
  });
  fixture.rows = [open, hiddenHandoff];
  const turn = {
    agentPubkey: crayon.pubkey,
    requestId: 'req-live',
    status: 'working' as const,
    startedAt: baseTs + 60,
    createdAt: baseTs + 60,
  };
  const draft = {
    kind: 'draft' as const,
    key: 'draft:crayon:req-live',
    stableId: 'draft:crayon:req-live',
    agentPubkey: crayon.pubkey,
    requestId: 'req-live',
    closed: false,
    createdAt: baseTs + 60,
    activeTool: { kind: 'read' as const, id: 'tool-1', label: 'Checked files' },
  };
  const baseRoom: ChatRoomOwner = {
    ...makeRoom(`wf-live-${end}`),
    liveOverlays: [],
    roomSurface: {
      room: { id: `wf-live-${end}`, name: 'beeline' },
      messages: [],
      members: [{ identity: crayon, role: 'member' }],
      latestAgentTurns: [],
      pendingAgentCommands: [],
      viewer: { permissions: { send: true } },
    } as unknown as ChatRoomOwner['roomSurface'],
  };
  let room = baseRoom;
  let win!: ReturnType<typeof useChatWindowOwner>;
  function Harness() {
    win = useChatWindowOwner({ room, bindingsRef: React.useRef({} as any) });
    return null;
  }
  let tree: any;
  await act(async () => { tree = create(<Harness />); });
  try {
    expect(win.visibleMessages.map((row) => row.id)).toEqual(['open']);
    room = {
      ...baseRoom,
      liveOverlays: [draft],
      roomSurface: { ...baseRoom.roomSurface!, latestAgentTurns: [turn] },
    };
    await act(async () => { tree.update(<Harness />); });
    expect(win.visibleMessages.map((row) => row.id)).toEqual(['open', 'active-turn-stream:crayon:req-live']);
    expect(win.continuedAttributionIds.has('active-turn-stream:crayon:req-live')).toBe(expectContinued);
  } finally {
    act(() => tree.unmount());
  }
});

it('preserves speaker-group breaks across hidden failed and abandoned workflow handoffs in useChatWindowOwner', async () => {
  const crayon = { pubkey: 'crayon', kind: 'agent' as const, name: 'Crayon', handle: 'crayon' };
  const handoff = (n: number, end: 'failed' | 'abandoned' | 'done') => msg(n, {
    id: `wf-${end}`, text: `Crayon handed off ${end}`, isSystemNotice: true, presentation: 'card',
    workflowRunEnd: end, systemEvent: { kind: 'workflow-handoff', verb: 'handed off', subject: { kind: 'agent', name: 'Crayon' } },
  });
  fixture.rows = [
    msg(1, { id: 'open', text: 'Starting run', pubkey: crayon.pubkey, authorIdentity: crayon, isAgentAuthor: true }),
    handoff(2, 'done'),
    msg(3, { id: 'after-done', text: 'Done follow-up', pubkey: crayon.pubkey, authorIdentity: crayon, isAgentAuthor: true }),
    handoff(4, 'failed'),
    msg(5, { id: 'after-failed', text: 'Escalated after failure', pubkey: crayon.pubkey, authorIdentity: crayon, isAgentAuthor: true }),
    handoff(6, 'abandoned'),
    msg(7, { id: 'after-abandoned', text: 'Stopped after abandon', pubkey: crayon.pubkey, authorIdentity: crayon, isAgentAuthor: true }),
  ];
  let room = makeRoom('wf-handoff-room');
  let win!: ReturnType<typeof useChatWindowOwner>;
  function Harness() {
    win = useChatWindowOwner({ room, bindingsRef: React.useRef({} as any) });
    return null;
  }
  let tree: any;
  await act(async () => { tree = create(<Harness />); });
  try {
    expect(win.visibleMessages.map((row) => row.id)).toEqual(['open', 'after-done', 'after-failed', 'after-abandoned']);
    expect(win.continuedAttributionIds.has('after-done')).toBe(true);
    expect(win.continuedAttributionIds.has('after-failed')).toBe(false);
    expect(win.continuedAttributionIds.has('after-abandoned')).toBe(false);
    // Appending a message directly after `after-abandoned` exercises localFold with `after-abandoned` as the left boundary.
    const next = msg(8, { id: 'tail', text: 'Next message', pubkey: crayon.pubkey, authorIdentity: crayon, isAgentAuthor: true });
    fixture.rows = [...fixture.rows, next];
    room = { ...room, serverTailRows: [] };
    await act(async () => { tree.update(<Harness />); });
    expect(win.visibleMessages.map((row) => row.id)).toEqual(['open', 'after-done', 'after-failed', 'after-abandoned', 'tail']);
    expect(win.continuedAttributionIds.has('after-failed')).toBe(false);
    expect(win.continuedAttributionIds.has('after-abandoned')).toBe(false);
    expect(win.continuedAttributionIds.has('tail')).toBe(true);
  } finally {
    act(() => tree.unmount());
  }
});
