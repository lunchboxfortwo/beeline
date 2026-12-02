import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

const actions = vi.hoisted(() => ({
  replace: vi.fn(),
  readChatList: vi.fn(),
  closeChat: vi.fn(async () => undefined),
  leaveRoom: vi.fn(async () => undefined),
  deleteRoom: vi.fn(async () => undefined),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-router', () => ({ router: { replace: actions.replace } }));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/sync/persistence', () => ({ storeTempText: vi.fn() }));
vi.mock('@/components/buzz/OwnerGrantNeededCard', () => ({ ownerGrantShareMessage: vi.fn() }));
vi.mock('@/ui/shell/panel', () => ({ openPlace: vi.fn() }));
vi.mock('expo-web-browser', () => ({ openAuthSessionAsync: vi.fn() }));
vi.mock('@/auth/github-auth-session', () => ({ githubInstallationRedirectUri: () => '' }));
vi.mock('@/push/push-room-prefetch', () => ({ prefetchRoomOpen: vi.fn() }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: actions.readChatList }));
vi.mock('@/modal', () => ({ Modal: { confirm: vi.fn(async () => true) } }));
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: vi.fn(),
  phoneOperationFailureReason: vi.fn(),
}));
vi.mock('@/buzz/github-access-surface', () => ({
  readGitHubAccess: vi.fn(),
  updateGitHubAccess: vi.fn(),
  writeGitHubAccess: vi.fn(),
}));
import { createChatRoomActions, type ChatRoomActionContext } from './chat-room-actions';

it.each(['close', 'leave', 'delete'] as const)(
  'reconciles the list before navigating after %s',
  async (action) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    actions.replace.mockClear();
    actions.readChatList.mockClear();
    let finishRead!: () => void;
    actions.readChatList.mockReturnValue(
      new Promise<void>((resolve) => {
        finishRead = resolve;
      }),
    );
    const key = {
      relayUrl: 'https://server.test',
      viewerPubkey: 'viewer',
      workspaceId: 'workspace',
    };
    let lifecycle!: (action: 'delete' | 'leave' | 'close', displayRoomName?: string) => Promise<void>;
    function Fixture() {
      const ref = React.useRef<ChatRoomActionContext>(null as unknown as ChatRoomActionContext);
      ref.current = {
        transport: actions,
        activeCommunityId: 'workspace',
        canManageWorkspace: true,
        setMembershipError: vi.fn(),
        decodedId: 'room',
        setParticipantPickerVisible: vi.fn(),
        setRoomActionsVisible: vi.fn(),
        roomLifecycleBusy: false,
        setRoomLifecycleBusy: vi.fn(),
        storedRoomName: 'Room',
        roomSurface: null,
        readRoom: vi.fn(),
        renameBusy: false,
        setRenameEditing: vi.fn(),
        setRenameError: vi.fn(),
        renameDraft: '',
        isCorner: false,
        canRenameTitle: true,
        setRenameBusy: vi.fn(),
        renameTextDraft: { flush: vi.fn() },
        applyRoomName: vi.fn(),
        chatListKey: key,
      } as unknown as ChatRoomActionContext;
      const [roomActions] = React.useState(() => createChatRoomActions(ref));
      lifecycle = roomActions.handleRoomLifecycle;
      return null;
    }
    let tree: any;
    act(() => {
      tree = create(<Fixture />);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = lifecycle(action, 'Room');
    });
    expect(actions.readChatList).toHaveBeenCalledExactlyOnceWith(key, true);
    expect(actions.replace).not.toHaveBeenCalled();
    await act(async () => {
      finishRead();
      await pending;
    });
    expect(actions.replace).toHaveBeenCalledExactlyOnceWith({
      pathname: '/beeline/channels',
      params: { communityId: 'workspace' },
    });
    act(() => tree.unmount());
  },
);
