import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import { isRoomView, type RoomView, type WorkspaceView } from '@beeline/api-contract/phone';

const viewer = vi.hoisted(() => ({ relayUrl: 'https://local.invalid', viewerPubkey: 'a'.repeat(64) }));
const params = vi.hoisted(() => ({
  value: { channelId: 'room', title: 'Room' as string | undefined, parent: undefined as string | undefined, communityId: undefined as string | undefined },
}));
const desktopFlag = vi.hoisted(() => ({ value: false }));

vi.mock('@/auth/buzz-identity-storage', () => ({
  peekBuzzViewerContext: () => viewer,
  getEffectiveRelayUrl: async () => viewer.relayUrl,
}));
vi.mock('@/auth/github-auth-session', () => ({ githubInstallationRedirectUri: () => '' }));
vi.mock('@/auth/github-installation-host', () => ({
  useGitHubInstallationSession: () => ({
    handleAddGitHubAccount: vi.fn(),
    handleManageGitHubInstallation: vi.fn(),
  }),
}));
vi.mock('@/buzz/github-access-surface', () => ({
  useGitHubAccess: () => null,
  readGitHubAccess: vi.fn(),
  updateGitHubAccess: vi.fn(),
  writeGitHubAccess: vi.fn(),
}));
const storage = vi.hoisted(() => new Map<string, string>());
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), selectionAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/buzz/surface-storage', async () => {
  const { SurfaceRegistry, SurfaceResponseCache } = await import('@/buzz/surface-registry');
  return {
    mobileSurfaceCache: new SurfaceRegistry(
      new SurfaceResponseCache({
        get: async (key) => storage.get(key) ?? null,
        set: async (key, value) => {
          storage.set(key, value);
        },
        remove: async (key) => {
          storage.delete(key);
        },
      }),
    ),
    surfaceAddress: (
      relayOrigin: string,
      viewerPubkey: string,
      endpoint: string,
      p: Record<string, string>,
    ) => ({ relayOrigin, viewerPubkey, endpoint, params: p }),
  };
});
vi.mock('expo-router', async () => {
  const ReactMod = await import('react');
  return {
    router: { push: vi.fn(), back: vi.fn(), replace: vi.fn() },
    useLocalSearchParams: () => params.value,
    useNavigation: () => ({
      addListener: () => vi.fn(),
      getState: () => ({ index: 0, routes: [] }),
      isFocused: () => true,
    }),
    useFocusEffect: (effect: React.EffectCallback) => ReactMod.useEffect(effect, []),
  };
});
vi.mock('@react-navigation/native', async () => ({
  useFocusEffect: (await import('expo-router')).useFocusEffect,
}));
const desktopLayout = vi.hoisted(() => ({ content: null as unknown, select: () => ({ placement: 'primary' }) }));
vi.mock('@/buzz/desktop-layout-state', () => ({ useDesktopLayout: () => desktopLayout }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ view: () => vi.fn() }),
}));
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: vi.fn(),
  phoneOperationFailureReason: vi.fn(),
}));
vi.mock('@/sync/persistence', () => ({ storeTempText: vi.fn() }));
vi.mock('@/buzz/chat-list-store', () => ({ useChatList: () => null, readChatList: vi.fn() }));
vi.mock('@/buzz/use-untagged-message-hints', () => ({
  useUntaggedMessageHints: () => ({ captureSend: () => vi.fn(), hintMessageIds: new Set(), endVisit: vi.fn() }),
}));
vi.mock('@/buzz/use-voice-call', () => ({ useVoiceCall: () => ({ call: null, error: null }) }));
vi.mock('@/components/buzz/StarPromptCard', () => ({ useStarPrompt: () => ({ prompt: null }) }));
vi.mock('@/components/buzz/OwnerGrantNeededCard', () => ({ ownerGrantShareMessage: vi.fn() }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: vi.fn() }));
vi.mock('@/buzz/use-text-draft', () => ({ useTextDraft: () => ['', vi.fn(), {}] }));
vi.mock('@/buzz/room-repo-replacement', () => ({
  useRoomRepoReplacementGuard: () => ({ openCornerCount: 0, selectCandidate: vi.fn(), createRepository: vi.fn() }),
}));

vi.mock('@/push/push-room-prefetch', () => ({ prefetchRoomOpen: vi.fn() }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => desktopFlag.value }));
vi.mock('@/utils/isDesktopShell', () => ({ isDesktopShell: () => desktopFlag.value }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));

import { useChatRoomOwner } from './useChatRoomOwner';
import { mobileSurfaceCache } from '@/buzz/surface-storage';
import { resetClientState } from '@/sync/client-reset';

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    transport: null,
    setSessionTransport: vi.fn(),
    roomClient: null,
    roomSurface: null,
    messageRecordScope: null,
    applyRoomRepositoryResult: vi.fn(),
    clearRoomRepository: vi.fn(),
    applyRoomMessageResult: vi.fn(),
    applyPendingAgentCommands: vi.fn(),
    applyRoomName: vi.fn(),
    applyRoomReviewer: vi.fn(),
    firstUnreadMessageId: null,
    advanceReadCursor: vi.fn(),
    acknowledgeReadMark: vi.fn(),
    liveOverlays: [],
    liveDraftStore: { setActive: vi.fn(), subscribeCommit: () => () => {} },
    userPubkey: 'viewer',
    heartbeatPresences: {},
    presenceNow: 0,
    setPresenceNow: vi.fn(),
    transcriptHydrationFailed: false,
    transcriptHydrationError: null,
    retryHydration: vi.fn(),
    readRoom: vi.fn(),
    outbox: { current: () => null, states: new Map(), failedIds: new Set(), dismiss: vi.fn(), retry: vi.fn() },
    isFocused: () => true,
    ...overrides,
  } as unknown as Parameters<typeof useChatRoomOwner>[0]['session'];
}

beforeEach(() => {
  desktopLayout.content = null;
  desktopFlag.value = false;
  params.value = { channelId: 'room', title: 'Room', parent: undefined, communityId: undefined };
  resetClientState();
  mobileSurfaceCache.clear();
  storage.clear();
});

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it('does not redraw a new phone chat just to observe an unused desktop profile focus', async () => {
  let renders = 0;
  const session = makeSession();
  const anchor = {};
  function Chat() {
    renders++;
    useChatRoomOwner({ anchor, session });
    return <React.Fragment />;
  }
  let tree: ReturnType<typeof create>;
  await act(async () => {
    tree = create(<Chat />);
  });
  expect(renders).toBe(1);
  await act(async () => tree.unmount());
});

const workspaceId = '11111111-1111-4111-8111-111111111111';
const viewerPubkey = 'a'.repeat(64);
const identity = { pubkey: viewerPubkey, kind: 'human' as const, name: 'Reader', handle: 'reader' };
const workspace: WorkspaceView = {
  workspace: { id: workspaceId, name: 'Team', visibility: 'invite-only', role: 'owner', updatedAt: 1, createdAt: 1 },
  members: [{ identity, role: 'owner' }],
  agents: [],
  viewer: { identity, role: 'owner', permissions: { send: true, manage: true } },
  watchFilters: [],
  peopleTotal: 1,
  agentTotal: 0,
  membersTruncated: false,
  agentsTruncated: false,
};

it.each([
  { name: 'empty chat', messages: [], dm: false, parent: undefined, picker: false, reads: true },
  { name: 'populated chat', messages: [{ id: 'm' }], dm: false, parent: undefined, picker: false, reads: false },
  { name: 'empty DM', messages: [], dm: true, parent: undefined, picker: false, reads: false },
  { name: 'empty thread', messages: [], dm: false, parent: 'parent-room', picker: false, reads: false },
  { name: 'populated chat with picker open', messages: [{ id: 'm' }], dm: false, parent: undefined, picker: true, reads: true },
])('requests the Workspace roster when needed for $name', async ({ messages, dm, parent, picker, reads }) => {
  const client = { workspace: vi.fn(async () => workspace) };
  params.value = { channelId: 'room', title: 'Room', parent, communityId: workspaceId };
  const surface = {
    room: { id: 'room', workspaceId, name: 'general' },
    messages,
    members: [],
    directMessage: dm ? { peer: identity } : null,
    viewer: { identity, role: 'owner', permissions: { send: true, manage: true } },
  };
  const session = makeSession({ userPubkey: viewerPubkey, roomSurface: surface, roomClient: client });
  const anchor = {};
  let received: WorkspaceView | null = null;
  let openPicker!: (v: boolean) => void;
  function Chat() {
    const layout = useChatRoomOwner({ anchor, session });
    received = layout.workspaceRoster;
    openPicker = layout.setParticipantPickerVisible;
    return <React.Fragment />;
  }
  let tree: ReturnType<typeof create>;
  await act(async () => {
    tree = create(<Chat />);
  });
  if (picker) {
    await act(async () => {
      openPicker(true);
    });
  }
  try {
    if (reads) {
      await act(async () => {
        await vi.waitFor(() => expect(client.workspace).toHaveBeenCalledWith(workspaceId));
      });
      expect(client.workspace).toHaveBeenCalledTimes(1);
      expect(received).toEqual(workspace);
    } else {
      expect(client.workspace).not.toHaveBeenCalled();
      expect(received).toBeNull();
    }
  } finally {
    await act(async () => tree.unmount());
  }
});

it('places the browser in the thread immediately and refreshes it when the parent arrives', async () => {
  desktopFlag.value = true;
  params.value = { channelId: 'thread', title: undefined, parent: 'parent', communityId: undefined };
  const client = { room: vi.fn() };
  const content = { kind: 'computer', session: { id: 'session', access: 'selected', status: 'opening' } } as any;
  const frames: unknown[] = [];
  desktopLayout.content = content;
  const session = makeSession({ roomClient: client });
  const anchor = {};
  function Chat() {
    const layout = useChatRoomOwner({ anchor, session });
    frames.push([layout.inspectorRoomId, layout.displayedDesktopWorkPaneContent]);
    return null;
  }
  let tree: ReturnType<typeof create>;
  await act(async () => {
    tree = create(<Chat />);
  });
  expect(frames[0]).toEqual(['parent', content]);
  expect(client.room).not.toHaveBeenCalled();
  const { mobileSurfaceCache, surfaceAddress } = await import('@/buzz/surface-storage');
  const parent = {
    room: { id: workspaceId, name: 'Parent', archived: false, createdAt: 1, updatedAt: 1 },
    repositoryResolution: 'none', viewer: workspace.viewer, members: [], latestAgentTurns: [], watchFilters: [],
    messages: [{ id: 'a'.repeat(64), text: '', createdAt: 1, presentation: 'card', author: identity,
      computerSession: { id: 'session', status: 'live', title: 'Session', url: 'https://local.invalid' } }],
  } as RoomView;
  await act(async () => { mobileSurfaceCache.publish(surfaceAddress(viewer.relayUrl, viewerPubkey, '/room/parent'), parent, isRoomView); });
  expect(frames.at(-1)).toEqual([
    'parent',
    { kind: 'computer', session: { id: 'session', status: 'live', access: 'selected', title: 'Session', url: 'https://local.invalid' } },
  ]);
  await act(async () => tree.unmount());
});
