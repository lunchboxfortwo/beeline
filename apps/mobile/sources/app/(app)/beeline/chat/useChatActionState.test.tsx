import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import { router } from 'expo-router';
import { Platform } from 'react-native';

vi.mock('react-native', () => ({
  View: 'View',
  Platform: { OS: 'web' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
  BackHandler: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: {},
}));
vi.mock('expo-router', () => ({
  router: { push: vi.fn(), back: vi.fn(), canGoBack: () => true, replace: vi.fn() },
  useLocalSearchParams: () => ({ channelId: 'corner' }),
  useNavigation: () => ({ addListener: () => vi.fn(), getState: () => ({ index: 0, routes: [] }), isFocused: () => true }),
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('@/auth/github-auth-session', () => ({ githubInstallationRedirectUri: () => '' }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ storeTempText: vi.fn() }));
vi.mock('@/components/buzz/OwnerGrantNeededCard', () => ({ ownerGrantShareMessage: vi.fn() }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ view: () => vi.fn() }),
}));
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: vi.fn(),
  phoneOperationFailureReason: vi.fn(),
}));
vi.mock('@/auth/buzz-identity-storage', () => ({
  peekBuzzViewerContext: () => null,
  getEffectiveRelayUrl: async () => null,
}));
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
vi.mock('@/buzz/use-text-draft', () => ({ useTextDraft: () => ['', vi.fn(), {}] }));
vi.mock('@/buzz/room-list-new-corner', () => ({ alertCornerOpenFailure: vi.fn() }));
vi.mock('@/buzz/message-corner-forward', () => ({
  takeCornerComposerDraft: () => undefined,
  stageCornerComposerDraft: vi.fn(),
  subscribeCornerComposerDraft: () => () => undefined,
  forwardMessageToNewCorner: vi.fn(),
}));
vi.mock('@/push/push-room-prefetch', () => ({ prefetchRoomOpen: vi.fn() }));
vi.mock('@/buzz/desktop-layout-state', () => ({
  useDesktopLayout: () => ({ content: null, select: () => ({ placement: 'primary' }) }),
}));
vi.mock('@/buzz/use-desktop-parent-room', () => ({ useDesktopParentRoom: () => null }));
vi.mock('@/buzz/use-room-roster', () => ({
  useRoomRoster: () => ({ value: null, open: vi.fn() }),
}));
vi.mock('@/buzz/chat-list-store', () => ({
  useChatList: () => null,
  readChatList: vi.fn(),
}));
vi.mock('@/buzz/use-untagged-message-hints', () => ({
  useUntaggedMessageHints: () => ({
    captureSend: () => vi.fn(),
    hintMessageIds: new Set(),
    endVisit: vi.fn(),
  }),
}));
vi.mock('@/buzz/use-voice-call', () => ({ useVoiceCall: () => ({ call: null, error: null }) }));
vi.mock('@/components/buzz/StarPromptCard', () => ({ useStarPrompt: () => ({ prompt: null }) }));
vi.mock('@/buzz/room-repo-replacement', () => ({
  useRoomRepoReplacementGuard: () => ({
    openCornerCount: 0,
    selectCandidate: vi.fn(),
    createRepository: vi.fn(),
  }),
}));

vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('@/utils/isDesktopShell', () => ({ isDesktopShell: () => false }));

import { createChatRoomActions, type ChatRoomActionContext } from './chat-room-actions';
import { useChatRoomOwner } from './useChatRoomOwner';

it.each([false, true])('starts the selected thread read before opening its screen (desktop=%s)', (desktopExperience) => {
  const order: string[] = [];
  const startRead = vi.mocked(prefetchRoomOpen).mockImplementationOnce((id) => { order.push(`read ${id}`); });
  const push = vi.mocked(router.push).mockImplementationOnce(() => { order.push('navigate'); });
  const actions = createChatRoomActions({ current: {
    decodedId: 'parent', desktopExperience, openDesktopCorner: () => { order.push('navigate'); },
  } as unknown as ChatRoomActionContext });
  actions.openCorner('thread');
  expect(order).toEqual(['read thread', 'navigate']);
  startRead.mockReset();
  push.mockReset();
});

it('dispatches an Android thread directly on the current stack and keeps its parent', () => {
  const platform = Platform as { OS: string };
  const previousPlatform = platform.OS;
  const dispatch = vi.fn();
  const order: string[] = [];
  vi.mocked(prefetchRoomOpen).mockImplementationOnce(() => { order.push('read'); });
  dispatch.mockImplementation(() => { order.push('push'); });
  vi.mocked(router.push).mockClear();
  try {
    platform.OS = 'android';
    const actions = createChatRoomActions({ current: {
      decodedId: 'parent', desktopExperience: false, navigation: { dispatch },
    } as unknown as ChatRoomActionContext });
    actions.openCorner('thread');
    expect(order).toEqual(['read', 'push']);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: 'PUSH', payload: { name: 'beeline/chat/[channelId]', params: { channelId: 'thread', parent: 'parent' } },
    });
    expect(router.push).not.toHaveBeenCalled();
  } finally {
    platform.OS = previousPlatform;
    vi.mocked(prefetchRoomOpen).mockReset();
    vi.mocked(router.push).mockReset();
  }
});

it('guards corner creation without redrawing the departing conversation', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(prefetchRoomOpen).mockClear();
  vi.mocked(router.push).mockClear();
  let accept!: (id: string) => void;
  const created = new Promise<string>((resolve) => {
    accept = resolve;
  });
  const createHumanCorner = vi.fn(() => created);
  let open!: () => Promise<void>;
  let renders = 0;
  function Fixture() {
    renders++;
    const openingRandomCorner = React.useRef(false);
    const ref = React.useRef<ChatRoomActionContext>(null as unknown as ChatRoomActionContext);
    ref.current = {
      canRenameTitle: false,
      renameTextDraft: {},
      storedRoomName: 'Room',
      setRenameError: vi.fn(),
      setRenameEditing: vi.fn(),
      isCorner: false,
      setRoomActionsVisible: vi.fn(),
      openingRandomCorner,
      isArchived: false,
      viewerIsAgent: false,
      transport: { createHumanCorner },
      parentChannelId: undefined,
      decodedId: 'room',
      desktopExperience: false,
      openDesktopCorner: vi.fn(),
      setForwardCornerPrompt: vi.fn(),
      forwardCornerPrompt: null,
    } as unknown as ChatRoomActionContext;
    const [actions] = React.useState(() => createChatRoomActions(ref));
    open = actions.handleOpenRandomCorner;
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  let pending!: Promise<void>;
  try {
    act(() => {
      renderer = create(<Fixture />);
    });
    const mounted = renders;
    act(() => {
      pending = open();
      void open();
    });
    expect(createHumanCorner).toHaveBeenCalledOnce();
    expect(renders).toBe(mounted);
    // Pending thread shell pushes immediately on tap before createHumanCorner resolves.
    expect(router.push).toHaveBeenCalledOnce();
    expect(vi.mocked(router.push).mock.calls[0]?.[0]).toMatchObject({
      pathname: '/beeline/chat/[channelId]',
      params: {
        channelId: expect.stringMatching(/^pending-corner:/),
        parent: 'room',
        attemptId: expect.any(String),
      },
    });
    expect(prefetchRoomOpen).not.toHaveBeenCalled();
    await act(async () => {
      accept('accepted-corner');
      await pending;
    });
    expect(renders).toBe(mounted);
    expect(prefetchRoomOpen).toHaveBeenCalledExactlyOnceWith('accepted-corner');
    expect(router.push).toHaveBeenCalledOnce();
  } finally {
    act(() => renderer.unmount());
  }
});

it('warms the parent only when its corner actions are opened', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(prefetchRoomOpen).mockClear();
  let show!: React.Dispatch<React.SetStateAction<boolean>>;
  const session = {
    transport: null,
    setSessionTransport: vi.fn(),
    roomClient: null,
    roomSurface: {
      room: { id: 'corner', parentId: 'parent', name: 'Corner', workspaceId: 'ws' },
      members: [],
      messages: [],
      viewer: { identity: { pubkey: 'viewer', kind: 'human' }, role: 'member', permissions: { send: true, manage: false } },
    },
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
  } as unknown as Parameters<typeof useChatRoomOwner>[0]['session'];
  function Fixture() {
    const state = useChatRoomOwner({ anchor: {}, session });
    show = state.setCornerActionsVisible;
    return null;
  }
  let renderer!: ReturnType<typeof create>;
  try {
    act(() => {
      renderer = create(<Fixture />);
    });
    expect(prefetchRoomOpen).not.toHaveBeenCalled();
    act(() => show(true));
    expect(prefetchRoomOpen).toHaveBeenCalledExactlyOnceWith('parent');
    act(() => show(false));
    expect(prefetchRoomOpen).toHaveBeenCalledOnce();
  } finally {
    act(() => renderer.unmount());
  }
});
