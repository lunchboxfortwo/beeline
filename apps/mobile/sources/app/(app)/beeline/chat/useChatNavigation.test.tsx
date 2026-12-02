import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { beforeEach, expect, it, vi } from 'vitest';
import { StackActions, StackRouter } from '@react-navigation/routers';
import { cornerHref, messageJumpHref } from '@/buzz/corner-navigation';
import { notificationStackRoutes } from '@/utils/notificationRouting';

const fixture = vi.hoisted(() => ({
  back: vi.fn(),
  dismiss: vi.fn(),
  replace: vi.fn(),
  hardwareBack: undefined as undefined | (() => boolean),
  remove: vi.fn(),
  navState: undefined as any,
  params: {} as Record<string, string | undefined>,
}));
vi.mock('expo-router', async () => {
  const ReactMod = await import('react');
  return {
    router: { back: fixture.back, dismiss: fixture.dismiss, replace: fixture.replace },
    useLocalSearchParams: () => fixture.params,
    useNavigation: () => ({
      getState: () => fixture.navState,
      addListener: () => vi.fn(),
      isFocused: () => true,
    }),
    useFocusEffect: (effect: () => unknown) => ReactMod.useEffect(effect as () => void, [effect]),
  };
});
vi.mock('@react-navigation/native', async () => ({
  useFocusEffect: (await import('expo-router')).useFocusEffect,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: vi.fn() }) },
  BackHandler: {
    addEventListener: (_: string, handler: () => boolean) => {
      fixture.hardwareBack = handler;
      return { remove: fixture.remove };
    },
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('expo-haptics', () => ({ notificationAsync: vi.fn(), selectionAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/buzz/chat-attachment', () => ({ MAX_MESSAGE_ATTACHMENTS: 10 }));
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
vi.mock('@/buzz/desktop-layout-state', () => ({
  useDesktopLayout: () => ({ content: null, select: () => ({ placement: 'primary' }) }),
}));
vi.mock('@/buzz/use-desktop-parent-room', () => ({ useDesktopParentRoom: () => null }));
vi.mock('@/buzz/use-room-roster', () => ({
  useRoomRoster: () => ({ value: null, open: vi.fn() }),
}));
vi.mock('@/buzz/chat-list-store', () => ({ useChatList: () => null, readChatList: vi.fn() }));
vi.mock('@/buzz/use-untagged-message-hints', () => ({
  useUntaggedMessageHints: () => ({ captureSend: () => vi.fn(), hintMessageIds: new Set(), endVisit: vi.fn() }),
}));
vi.mock('@/buzz/use-voice-call', () => ({ useVoiceCall: () => ({ call: null, error: null }) }));
vi.mock('@/components/buzz/StarPromptCard', () => ({ useStarPrompt: () => ({ prompt: null }) }));
vi.mock('@/buzz/use-text-draft', () => ({ useTextDraft: () => ['', vi.fn(), {}] }));
vi.mock('@/buzz/room-repo-replacement', () => ({
  useRoomRepoReplacementGuard: () => ({ openCornerCount: 0, selectCandidate: vi.fn(), createRepository: vi.fn() }),
}));
vi.mock('@/buzz/room-send-list', () => ({
  RoomSendPreview: class {
    activate() {}
    dispose() {}
  },
}));
vi.mock('@/push/push-room-prefetch', () => ({ prefetchRoomOpen: vi.fn() }));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('@/utils/isDesktopShell', () => ({ isDesktopShell: () => false }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('@/auth/github-auth-session', () => ({ githubInstallationRedirectUri: () => '' }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ storeTempText: vi.fn() }));
vi.mock('@/components/buzz/OwnerGrantNeededCard', () => ({ ownerGrantShareMessage: vi.fn() }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));

import { useChatRoomOwner } from './useChatRoomOwner';

const options = {
  routeNames: ['beeline/channels', 'beeline/tray', 'beeline/chat/[channelId]'],
  routeParamList: {},
  routeGetIdList: {},
};
const stackRouter = StackRouter({ initialRouteName: 'beeline/channels' });
const chat = (channelId: string) => ({ name: 'beeline/chat/[channelId]', params: { channelId } });

beforeEach(() => {
  vi.clearAllMocks();
  fixture.hardwareBack = undefined;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

for (const source of ['chat', 'Chats list', 'Tasks', 'notification', 'cold start', 'legacy return hint']) {
  it.each(['header', 'Android back'])(`back from a thread opened from ${source} lands on its chat (%s)`, (control) => {
    const href = cornerHref('thread', 'room', 'Thread') as { params: Record<string, string> };
    const thread = {
      name: 'beeline/chat/[channelId]',
      params:
        source === 'Tasks'
          ? messageJumpHref('thread', 'message', 'work:message', 'workspace').params
          : href.params,
    };
    const routes =
      source === 'notification'
        ? notificationStackRoutes(
            { type: 'message', target: 'corner', workspaceId: 'workspace', roomId: 'room', channelId: 'thread' },
            'tap',
          )
        : source === 'chat'
          ? [{ name: 'beeline/channels' }, chat('room'), thread]
          : source === 'Tasks'
            ? [{ name: 'beeline/tray' }, thread]
            : source === 'cold start'
              ? [thread]
              : [{ name: 'beeline/channels' }, thread];
    let state = stackRouter.getRehydratedState({ stale: true, routes }, options);
    fixture.navState = state;
    fixture.params = {
      channelId: 'thread',
      parent: 'room',
      returnTo: source === 'legacy return hint' ? 'room-list' : undefined,
    };
    const dispatch = (action: ReturnType<typeof StackActions.pop> | ReturnType<typeof StackActions.replace>) => {
      const next = stackRouter.getStateForAction(state, action, options);
      if (!next) throw new Error('Unhandled back navigation');
      state = stackRouter.getRehydratedState(next, options);
      fixture.navState = state;
    };
    fixture.back.mockImplementation(() => dispatch(StackActions.pop(1)));
    fixture.dismiss.mockImplementation((count) => dispatch(StackActions.pop(count)));
    fixture.replace.mockImplementation((destination) =>
      dispatch(StackActions.replace('beeline/chat/[channelId]', destination.params)),
    );
    const drain = { setActive: vi.fn() };
    let handleBack!: () => void;
    const session = {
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
      liveDraftStore: drain,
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
    function Harness() {
      const result = useChatRoomOwner({ anchor: {}, session });
      handleBack = result.handleBack;
      return null;
    }
    let tree: any;
    act(() => {
      tree = create(<Harness />);
    });
    act(() => {
      if (control === 'header') handleBack();
      else expect(fixture.hardwareBack?.()).toBe(true);
    });
    expect(state.routes[state.index]).toMatchObject(chat('room'));
    if (source === 'Tasks') {
      expect(state.routes).toMatchObject([{ name: 'beeline/tray' }, chat('room')]);
      act(() => dispatch(StackActions.pop(1)));
      expect(state.routes[state.index].name).toBe('beeline/tray');
    }
    expect(drain.setActive).toHaveBeenCalledWith(false);
    act(() => tree.unmount());
    expect(fixture.remove).toHaveBeenCalledOnce();
  });
}
