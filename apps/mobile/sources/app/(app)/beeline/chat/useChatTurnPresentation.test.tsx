import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { RoomViewAgentTurn } from '@beeline/api-contract/phone';

const { operation, alert, MonolithRequestTimeoutError, noop } = vi.hoisted(() => ({
  operation: vi.fn(),
  alert: vi.fn(),
  MonolithRequestTimeoutError: class extends Error {},
  noop: () => undefined,
}));

vi.mock('react-native', () => ({ Platform: { OS: 'android' }, Keyboard: { dismiss: noop } }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: noop }));
vi.mock('expo-router', () => ({ router: { push: noop } }));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Warning: 'warning' },
}));
vi.mock('@/modal', () => ({ Modal: { alert: (...args: unknown[]) => alert(...args) } }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: noop }));
vi.mock('@/auth/monolith-session', () => ({ MonolithRequestTimeoutError }));
vi.mock('./send-confirmation', () => ({
  useSendConfirmationState: () => ({ pendingAck: null, setPendingAck: noop, receivedSteer: null, setReceivedSteer: noop }),
  useSendConfirmationReceipts: noop,
}));
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: (...args: unknown[]) => operation(...args),
  phoneOperationFailureReason: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock('@/buzz/room-store', () => ({ useRoomMessageRecords: () => [[], []] }));
vi.mock('@/buzz/room-send-frame', () => ({
  useRoomSendFrame: () => ({ frame: { optimistic: [] }, append: noop, reconcile: noop, remove: noop, clear: noop }),
}));
vi.mock('@/buzz/room-message-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/buzz/room-message-store')>();
  return {
    ...actual,
    useRoomMessageStore: () => ({
      rows: [], status: 'idle', newerStatus: 'complete', fillStatus: 'idle', attached: true,
      jump: null, visibleCount: 30, windowId: 0,
      positions: { getSnapshot: () => ({}), subscribe: () => noop, observeScroll: noop, observeContentSize: noop, observeVisibleRows: noop, reset: noop, dispose: noop },
      loadOlder: noop, loadNewer: noop, loadLatest: noop, fill: noop, revealThrough: noop,
      jumpTo: noop, endJump: noop, reset: noop, compactVisibleCount: noop,
    }),
  };
});
vi.mock('@/buzz/use-new-message-control', () => ({
  useUnreadLineControl: () => ({ dividerMessageId: null, retire: noop }),
  useNewMessageControl: () => ({
    unreadCount: 0, newestJumpDiscShown: false, hasObservedVisibility: false,
    observeTailPinned: noop, observeVisibleMessages: noop,
  }),
}));
vi.mock('@/buzz/use-room-corners', () => ({ useCornerHeaderItem: () => undefined }));
vi.mock('@/buzz/room-corner-store', () => ({ useRoomCornerRecord: () => null, findRoomCornerRow: () => undefined }));
vi.mock('@/buzz/work-board-store', () => ({ useRecordedWorkItem: () => null }));
vi.mock('@/buzz/use-artifact-return', () => ({ useArtifactReturn: () => noop }));
vi.mock('@/buzz/artifact-viewport', () => ({ observeArtifactRows: noop }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: noop }));
vi.mock('@/ui/screens/thread/ThreadHeader', () => ({ ThreadTitleBlock: () => null }));
vi.mock('@/ui/screens/thread/useTitleBlockVisibility', () => ({
  useTitleBlockVisibility: () => ({ collapsed: false, expand: noop, barRef: { current: null }, onBarLayout: noop }),
}));
vi.mock('@/components/buzz/Ledger', () => ({ LedgerHistoryLine: () => null }));
vi.mock('@/ui/screens/transcript/TranscriptLine', () => ({ TranscriptLine: () => null }));
vi.mock('@/ui/screens/transcript/cards/WorkflowRunCard', () => ({ WorkflowRunCard: () => null }));
vi.mock('./chat-surface-values', () => ({
  INITIAL_CORNER_MESSAGE_WINDOW: 30,
  INITIAL_MESSAGE_WINDOW: 30,
  PHONE_FIRST_RENDER_ROWS: 16,
  TAIL_PIN_THRESHOLD: 32,
  knownAgentPubkeysFor: () => new Set(),
}));

import { buildMessageIndexes } from './chat-roster';
import { useChatWindowOwner } from './useChatWindowOwner';
import type { ChatRoomOwner } from './useChatRoomOwner';

beforeEach(() => {
  operation.mockReset();
  alert.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([true, false])('resolves an offscreen parent on the first reply render (sender=%s)', (isUser) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const parent: ChatDisplayMessage = { id: 'turn:parent', relayId: 'parent', text: 'Original quote', timestamp: 1, isUser: false };
  const reply: ChatDisplayMessage = { id: 'reply', text: 'Answer', timestamp: 2, isUser, replyToId: 'parent' };
  const { byId: index } = buildMessageIndexes([parent, reply], [reply]);
  expect(index.get(reply.replyToId!)?.text).toBe('Original quote');
  expect(index.get(parent.id)).toBe(parent);
});

function renderStopHarness(readRoom: () => void | Promise<void>) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const workingTurn: RoomViewAgentTurn = {
    agentPubkey: 'carbon',
    requestId: 'req-1',
    generationId: 'gen-1',
    status: 'working',
    createdAt: 1_000,
    startedAt: 1_000,
  };
  let latestStopping = false;
  let latestHandleStop!: (stop: { agentPubkey: string; requestId: string }) => Promise<boolean>;
  function Harness({ active }: { active: RoomViewAgentTurn | undefined }) {
    const markers = active ? [active] : [{ ...workingTurn, status: 'cancelled' as const }];
    const roomSurface = {
      room: { id: 'room-a', name: 'Corner' },
      members: [{ identity: { pubkey: 'carbon', kind: 'agent', name: 'Carbon', handle: 'carbon' }, role: 'member' }],
      messages: [],
      latestAgentTurns: markers,
      viewer: { identity: { pubkey: 'viewer', kind: 'human' }, permissions: { send: true } },
      pendingAgentCommands: [],
    };
    const room = {
      decodedId: 'room-a',
      isDesktop: false,
      desktopExperience: false,
      isCorner: true,
      isDirectMessage: false,
      isReadOnlyDirectMessage: false,
      isArchived: false,
      viewerIsAgent: false,
      viewerPubkey: 'viewer',
      userPubkey: 'viewer',
      cacheViewerPubkey: 'viewer',
      roomSurface,
      roomClient: null,
      messageRecordScope: null,
      serverTailRows: [],
      liveOverlays: [],
      liveDraftStore: { subscribeCommit: () => noop },
      outbox: { current: () => null },
      firstUnreadMessageId: null,
      messageAnchorId: '',
      resolvedChannelName: 'Corner',
      parentChannelId: 'parent',
      channelKind: 'corner',
      directMessage: null,
      directMessageListItem: null,
      workspaceRoster: null,
      heartbeatPresences: {},
      presenceNow: 0,
      setPresenceNow: noop,
      allowOlderHistoryRef: { current: false },
      canManageWorkspace: false,
      voice: { call: null },
      readRoom,
      advanceReadCursor: noop,
      isFocused: () => true,
      participantPickerVisible: false,
    } as unknown as ChatRoomOwner;
    const bindingsRef = React.useRef({} as any);
    ({ stoppingThisTurn: latestStopping, handleStopTurn: latestHandleStop } = useChatWindowOwner({
      room,
      bindingsRef,
    }));
    return <span data-stopping={String(latestStopping)} />;
  }
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<Harness active={workingTurn} />); });
  return {
    stopTarget: { agentPubkey: 'carbon', requestId: 'req-1' },
    stopping: () => latestStopping,
    handleStop: () => latestHandleStop,
    clearTurn: () => act(() => { tree.update(<Harness active={undefined} />); }),
    unmount: () => act(() => { tree.unmount(); }),
  };
}

it('clears stopping state and rereads the Room when Stop times out', async () => {
  let rejectStop!: (err: unknown) => void;
  operation.mockReturnValue(new Promise((_, reject) => { rejectStop = reject; }));
  const readRoom = vi.fn();
  const harness = renderStopHarness(readRoom);
  try {
    let pending!: Promise<boolean>;
    act(() => { pending = harness.handleStop()(harness.stopTarget); });
    expect(harness.stopping()).toBe(true);
    await act(async () => {
      rejectStop(new MonolithRequestTimeoutError('timed out'));
      expect(await pending).toBe(false);
    });
    expect(harness.stopping()).toBe(false);
    expect(readRoom).toHaveBeenCalledTimes(1);
    expect(alert).toHaveBeenCalledWith('Stop result unknown', 'timed out');
  } finally {
    harness.unmount();
  }
});

it('does not add a Room read when a live turn-delta arrives after Stop succeeds', async () => {
  vi.useFakeTimers();
  operation.mockResolvedValue(undefined);
  const readRoom = vi.fn();
  const harness = renderStopHarness(readRoom);
  try {
    await act(async () => {
      expect(await harness.handleStop()(harness.stopTarget)).toBe(true);
    });
    expect(harness.stopping()).toBe(true);
    harness.clearTurn();
    expect(harness.stopping()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(readRoom).not.toHaveBeenCalled();
  } finally {
    harness.unmount();
  }
});

it('reconciles once with readRoom and releases stopping when a live turn-delta is missed after Stop succeeds', async () => {
  vi.useFakeTimers();
  operation.mockResolvedValue(undefined);
  let resolveRead!: () => void;
  const readRoom = vi.fn(() => new Promise<void>((resolve) => { resolveRead = resolve; }));
  const harness = renderStopHarness(readRoom);
  try {
    await act(async () => {
      expect(await harness.handleStop()(harness.stopTarget)).toBe(true);
    });
    expect(harness.stopping()).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(readRoom).not.toHaveBeenCalled();
    expect(harness.stopping()).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(readRoom).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRead();
      await Promise.resolve();
    });
    expect(harness.stopping()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(readRoom).toHaveBeenCalledTimes(1);
  } finally {
    harness.unmount();
  }
});
