import { RoomSendList } from '@/buzz/room-send-list';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { renderTranscriptMessage } from './ChatTranscriptRow';
import { createRoomTranscriptStore } from '@/buzz/room-transcript-store';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

vi.mock('tamagui', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts(),
);
vi.mock('lucide-react-native', async () =>
  (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts(),
);
vi.mock('react-native', () => ({
  View: 'View',
  Keyboard: { addListener: () => ({ remove() {} }) },
  StyleSheet: { flatten: (style: unknown) => style },
  Platform: { OS: 'ios' },
  AppState: { addEventListener: () => ({ remove() {} }) },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardChatScrollView: 'KeyboardChatScrollView',
  useKeyboardState: () => false,
  useReanimatedKeyboardAnimation: () => ({ progress: { value: 0 } }),
}));
vi.mock('react-native-reanimated', () => ({
  useAnimatedStyle: (fn: () => unknown) => fn(),
  Easing: { out: () => () => {}, poly: () => () => {}, linear: () => {} },
}));
vi.mock('@/components/buzz/MonoHull', () => ({ NewMessageMaterialize: () => null, PixelLoader: () => null }));
vi.mock('./RoomMessageVariants', () => ({
  GitHubEventCard: () => null,
  DaemonFactCard: () => null,
  WritePermissionCard: () => null,
  GrantRequestCard: () => null,
  GrantRequestPill: () => null,
  SquireApprovalCard: () => null,
  AppSignInCard: () => null,
  ConnectorOfferCard: () => null,
  WalletCards: () => null,
  TargetBranchProposalCard: () => null,
  CornerOpenedMarkers: () => null,
  SwipeToReply: ({ children }: any) => children,
}));
vi.mock('./RoomMessageVariants-ordinary-ledger-message', () => ({ OrdinaryLedgerMessage: () => null }));
vi.mock('./RepositoryOnboardingCard', () => ({ RepositoryOnboardingCard: () => null }));
vi.mock('@/buzz/app-sign-in', () => ({ openAppSignIn: vi.fn() }));
vi.mock('@/components/buzz/TranscriptPills', () => ({ TranscriptPills: () => null, TranscriptSystemBody: () => null }));
vi.mock('@/components/buzz/VaultSaveCard', () => ({ VaultSaveCard: () => null }));
vi.mock('@/components/buzz/AgentSignInCard', () => ({ AgentSignInCard: () => null }));
vi.mock('@/components/buzz/ComputerSession', () => ({ ComputerSessionCard: () => null }));
vi.mock('@/components/buzz/Ledger', () => ({ LedgerRoomUpdate: () => null, withLedgerDayCaption: (node: unknown) => node }));
vi.mock('./ChatTranscriptRow', () => ({
  renderTranscriptMessage: vi.fn((item: ChatDisplayMessage) => React.createElement('message-row', null, item.text)),
}));
vi.mock('@shopify/flash-list', () => ({
  FlashList: ({ data, renderItem }: { data: string[]; renderItem: (info: { item: string; index: number }) => React.ReactNode }) =>
    data.map((item, index) => <React.Fragment key={item}>{renderItem({ item, index })}</React.Fragment>),
}));
vi.mock('@/components/buzz/TranscriptCard', () => ({ TranscriptCard: () => null }));
vi.mock('@/components/buzz/AgentApprovalCard', () => ({ AgentCardLine: () => null }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(), notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('expo-clipboard', () => ({ hasImageAsync: vi.fn(), getImageAsync: vi.fn() }));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn(), peekBuzzViewerContext: () => null }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: vi.fn() }));
vi.mock('@/buzz/room-store', () => ({ roomMessageRecord: vi.fn() }));
vi.mock('@/buzz/chat-attachment', () => ({
  MAX_MESSAGE_ATTACHMENTS: 10,
  createChatAttachmentUploader: () => ({ subscribe: () => () => {}, retain: vi.fn(), start: vi.fn(), state: () => undefined, hold: () => () => {}, uploadAll: vi.fn() }),
  pastedImageAttachment: vi.fn(),
  pickedPhotoAttachments: vi.fn(),
}));
vi.mock('@/buzz/viewer-conversation', () => ({ publishViewerConversation: vi.fn(), removeViewerConversation: vi.fn() }));
vi.mock('@/ui/screens/chats/use-new-thread', () => ({ useNewThread: () => vi.fn() }));
vi.mock('@/components/buzz/CopiedToast', () => ({ useCopiedToast: () => ({ showCopied: vi.fn(), toast: null }) }));
vi.mock('@/components/buzz/RoomReviewerActions', () => ({
  RoomReviewerAutoMergeNotice: () => null,
  RoomReviewerSurfaceNotice: () => null,
}));
vi.mock('./ChatComposerPane', () => ({
  createComposerInput: () => {
    const state = { selection: { start: 0, end: 0 } };
    return {
      get: () => state,
      subscribe: () => () => {},
      setInputSelection: (u: any) => { state.selection = typeof u === 'function' ? u(state.selection) : u; },
      setComposerHeight: () => {},
      setComposerInputRevision: () => {},
      setHighlightedMentionIndex: () => {},
      setDismissedMentionKey: () => {},
      setHighlightedSlashVerbIndex: () => {},
      setDismissedSlashText: () => {},
    };
  },
  useComposerRoom: () => ({ canSend: true, hasAgentMembers: false }),
  useChannelRooms: () => [],
}));
vi.mock('./ChatSurfaceComposer', () => ({ ChatSurfaceComposer: () => null }));
vi.mock('./chat-surface-values', () => ({
  COMPOSER_MIN_HEIGHT: 26,
  NO_SELECTED_MENTIONS: new Map(),
  knownAgentPubkeysFor: () => new Set(),
}));

import { resetClientState } from '@/sync/client-reset';
import * as DocumentPicker from 'expo-document-picker';

import { EmptyLedgerState } from '@/components/buzz/EmptyLedgerState';
import { useChatComposerOwner } from './useChatComposerOwner';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function makeOwners({
  roomSurface,
  workspaceRoster,
  connect = vi.fn(),
  firstRoomAgent,
}: {
  roomSurface: any;
  workspaceRoster: any;
  connect?: ReturnType<typeof vi.fn>;
  firstRoomAgent?: { handle: string; pubkey: string };
}) {
  const room = {
    decodedId: 'room-id',
    userPubkey: 'viewer',
    cacheViewerPubkey: 'viewer',
    desktopExperience: false,
    isDesktop: false,
    isCorner: false,
    isDirectMessage: false,
    isArchived: false,
    isReadOnlyDirectMessage: false,
    viewerIsAgent: false,
    canManageWorkspace: true,
    activeCommunityId: 'workspace',
    roomSurface,
    workspaceRoster,
    workspaceChats: [],
    workspaceChatList: null,
    insets: { top: 0, bottom: 0, left: 0, right: 0 },
    transport: null,
    roomClient: null,
    outbox: { states: new Map(), failedIds: new Set(), dismiss: vi.fn(), retry: vi.fn(), current: () => null },
    starPrompt: { accept: vi.fn() },
    hintMessageIds: new Set(),
    channelReferenceIndex: { rooms: [], corners: [] },
    channelReferenceKey: '',
    isFocused: () => false,
    setAgentConnectVisible: connect,
    setMembershipError: vi.fn(),
    setParticipantPickerKind: vi.fn(),
    openWorkspaceRoster: vi.fn(),
    setParticipantPickerVisible: vi.fn(),
    closeDesktopWorkPane: vi.fn(),
    handleChoiceAnswer: vi.fn(),
    handleWritePermission: vi.fn(),
    handleForwardToNewCorner: vi.fn(),
    handleConfirmTargetBranch: vi.fn(),
    handleOpenChannelReference: vi.fn(),
    handleOpenMention: vi.fn(),
    handleReconnectRoomRepository: vi.fn(),
    handleAddGitHubAccount: vi.fn(),
    handleAskOwnerGrant: vi.fn(),
    handleCreateGitHubRepository: vi.fn(),
    handleManageGitHubInstallation: vi.fn(),
    handleSelectRoomRepoCandidate: vi.fn(),
  } as unknown as ChatRoomOwner;

  const win = {
    transcriptStore: createRoomTranscriptStore(),
    emptyLedgerVariant: 'room',
    displayRoomName: 'general',
    roomName: 'general',
    firstRoomAgent,
    transcriptMessages: [],
    visibleMessages: [],
    anchoredSegmentActive: false,
    agentByPubkey: new Map(),
    personProfileByPubkey: new Map(),
    agentProfileModelByPubkey: new Map(),
    speakerRoleByPubkey: new Map(),
    roomParticipants: [],
    roomAgents: [],
    participantsHydrated: true,
    bylineOpeners: new Set(),
    answerByMessageId: new Map(),
    visibleMessageById: new Map(),
    immediatelyPrecedingVisibleMessageById: new Map(),
    continuedAttributionIds: new Set(),
    firstNewMessageId: null,
    arrivalFlashMessageId: null,
    sourceLandingFlashMessageId: null,
    composerAck: null,
    settledTurn: null,
    speechHints: [],
    chronologicalMessagesRef: { current: [] },
    optimisticReactionsRef: { current: {} },
    setOptimisticReactions: vi.fn(),
    setOptimisticDeletes: vi.fn(),
  } as unknown as ChatWindowOwner;

  return { room, window: win };
}

it.each([0, 1])(
  'shows no empty-chat copy until the roster resolves with %s agents',
  async (agentCount) => {
    resetClientState();
    const connect = vi.fn();
    function Chat({ loaded, roster }: { loaded: boolean; roster: boolean }) {
      const surface = loaded
        ? { room: { id: 'room-id', name: 'general' }, members: [], messages: [], viewer: { permissions: { send: true } } }
        : null;
      const workspace = roster
        ? { agents: Array.from({ length: agentCount }, () => ({})), workspace: { name: 'Team' } }
        : null;
      const { starterPrompts, starterIntro } = useChatComposerOwner(
        makeOwners({ roomSurface: surface, workspaceRoster: workspace, connect }),
      );
      return (
        <EmptyLedgerState
          variant="room"
          onPress={() => {}}
          starterPrompts={starterPrompts}
          starterIntro={starterIntro}
        />
      );
    }
    let tree: ReturnType<typeof create>;
    await act(async () => {
      tree = create(<Chat loaded={false} roster={false} />);
    });
    expect(tree.toJSON()).toBeNull();
    await act(async () => {
      tree.update(<Chat loaded roster={false} />);
    });
    expect(tree.toJSON()).toBeNull();
    await act(async () => {
      tree.update(<Chat loaded roster />);
    });
    const text = tree.root
      .findAll((node: any) => node.type === 'Text')
      .map((node: any) => node.props.children)
      .flat()
      .join(' ');
    expect(text).toContain('This chat is empty');
    expect(text).toContain(agentCount === 0 ? 'Connect an agent' : 'Add an agent');
    expect(text).not.toContain('Nothing in the log yet');
    if (agentCount === 0) {
      await act(async () =>
        tree.root
          .findAll(
            (node: any) =>
              node.props.testID === 'starter-connect-agent' &&
              typeof node.props.onPress === 'function',
          )[0]
          .props.onPress(),
      );
      expect(connect).toHaveBeenCalledWith(true);
    }
    await act(async () => tree.unmount());
  },
);

it.each([
  ['starter-ask-agent', '@ruby Help me turn this idea into a plan: '],
  ['starter-open-corner', '@ruby Open a thread to '],
])('records %s only when its fill succeeds', (testID, expected) => {
  resetClientState();
  let composer!: ReturnType<typeof useChatComposerOwner>;
  function Header() {
    composer = useChatComposerOwner(
      makeOwners({
        roomSurface: {
          room: { id: 'room-id', name: 'general' },
          members: [{ identity: { kind: 'agent', handle: 'ruby', pubkey: 'agent-1' } }],
          messages: [],
          viewer: { permissions: { send: true } },
        },
        workspaceRoster: { agents: [{}], workspace: { name: 'Team' } },
        firstRoomAgent: { handle: 'ruby', pubkey: 'agent-1' },
      }),
    );
    return composer.emptyLedger;
  }
  let tree: ReturnType<typeof create>;
  act(() => {
    tree = create(<Header />);
  });
  const press = () =>
    tree.root
      .findAll(
        (node: any) => node.props.testID === testID && typeof node.props.onPress === 'function',
      )[0]
      .props.onPress();
  try {
    act(press);
    expect(composer.inputTextRef.current).toBe(expected);
    expect(composer.insertedStarterRef.current).toBe(expected);
    expect(composer.composerInput.get().selection).toEqual({
      start: expected.length,
      end: expected.length,
    });
    act(() => {
      composer.replaceInputText('my own draft');
    });
    expect(composer.insertedStarterRef.current).toBeNull();
    act(press);
    expect(composer.inputTextRef.current).toBe('my own draft');
    expect(composer.insertedStarterRef.current).toBeNull();
  } finally {
    act(() => tree.unmount());
  }
});

it('streams through the composer and native list without rendering a sibling cell or body', () => {
  const owners = makeOwners({ roomSurface: null, workspaceRoster: null });
  const store = owners.window.transcriptStore;
  const kept: ChatDisplayMessage = { id: 'kept', text: 'Kept', isUser: true, timestamp: 1 };
  const draft = { ...kept, id: 'draft', text: 'Draft' };
  const states = new Map([['kept', { kind: 'offline' as const, text: 'Not sent' }]]);
  const room = { ...owners.room, outbox: { ...owners.room.outbox, states, failedIds: new Set(states.keys()) } };
  const calls: string[] = [];
  function Chat({ rows }: { rows: ChatDisplayMessage[] }) {
    const window = { ...owners.window, visibleMessages: rows, visibleMessageById: new Map(rows.map(row => [row.id, row])) };
    const composer = useChatComposerOwner({ room, window });
    const render = React.useCallback((info: { item: ChatDisplayMessage }) => {
      calls.push(info.item.id);
      return composer.renderItem(info);
    }, [composer.renderItem]);
    React.useLayoutEffect(() => store.projectTranscriptRows(rows), [rows]);
    return <RoomSendList store={store} followThreshold={0} renderItem={render} />;
  }
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<Chat rows={[kept, draft]} />); });
  const ids = store.getState().orderedIds;
  calls.length = 0;
  vi.mocked(renderTranscriptMessage).mockClear();
  act(() => tree.update(<Chat rows={[kept, { ...draft, text: 'Streamed' }]} />));
  expect(store.getState().orderedIds).toBe(ids);
  // Each message is a head row and a body row; only the draft's two render,
  // and a row that does not split draws in its body row alone.
  expect(calls).toEqual(['draft', 'draft']);
  expect(vi.mocked(renderTranscriptMessage).mock.calls.map(([row]) => row.id)).toEqual(['draft', 'draft']);
  expect(tree.root.findAllByType('message-row').map((node: any) => node.children[0])).toEqual(['Kept', 'Streamed']);
  act(() => tree.unmount());
});

it.each(['restore', 'sent', 'appended', 'replaced'])('reopens a room with its drafted text, reply and picked document (%s)', async mode => {
  const owners = makeOwners({ roomSurface: null, workspaceRoster: null });
  let finishEnqueue!: () => void;
  const enqueue = vi.fn(() => new Promise<void>(resolve => { finishEnqueue = resolve; }));
  Object.assign(owners.room, {
    captureUntaggedSend: () => vi.fn(),
    transport: { composeMessage: async () => ({ id: 'signed', created_at: 1 }) },
    outbox: { current: () => ({ enqueue, send: async () => null, state: () => ({ kind: 'sending', text: 'Sending' }) }) },
  });
  Object.assign(owners.window, {
    setPendingAck: vi.fn(), setReceivedSteer: vi.fn(), addMessages: vi.fn(), landAtOwnSend: vi.fn(),
  });
  let composer!: ReturnType<typeof useChatComposerOwner>;
  function Chat({ id }: { id: string }) {
    composer = useChatComposerOwner({ ...owners, room: { ...owners.room, decodedId: id } });
    return null;
  }
  const reply = { messageId: 'original', authorName: 'Ada', isAgent: false, preview: 'Context' };
  const file = { name: 'photo.png', uri: 'file:///photo.png', mimeType: 'image/png', size: 120 };
  vi.mocked(DocumentPicker.getDocumentAsync).mockResolvedValueOnce({ canceled: false, assets: [{ ...file, lastModified: 0 }] });
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(<Chat key="first" id={`quoted-${mode}`} />); });
  await act(async () => {
    composer.setInputText('My reply');
    composer.setReplyTarget(reply);
    await composer.pickDocument();
  });
  let sending: ReturnType<typeof composer.handleSend>;
  if (mode !== 'restore') {
    vi.spyOn(composer.attachmentUploader, 'state').mockReturnValue('uploaded');
    vi.mocked(composer.attachmentUploader.uploadAll).mockResolvedValue([{ ...file, url: '/photo' }]);
    await act(async () => { sending = composer.handleSend(); });
    expect(enqueue).toHaveBeenCalledOnce();
  }
  await act(async () => tree.update(<Chat key="away" id="another" />));
  expect(composer.replyTarget).toBeNull();
  expect(composer.pendingAttachments).toEqual([]);
  if (mode === 'restore') resetClientState(); // Reopen from storage, including when the warm cache was evicted.
  await act(async () => tree.update(<Chat key="return" id={`quoted-${mode}`} />));
  expect(composer.inputTextRef.current).toBe('My reply');
  expect(composer.replyTarget).toEqual(reply);
  expect(composer.pendingAttachments).toEqual([{ ...file, source: 'file' }]);
  if (mode !== 'restore') {
    const edited = mode !== 'sent';
    const nextReply = { ...reply, messageId: 'next' };
    const nextFile = { ...file, name: 'next.png', uri: 'file:///next.png', source: 'file' as const };
    if (edited) act(() => {
      composer.setInputText(mode === 'appended' ? 'My reply next' : 'Replacement');
      composer.setReplyTarget(nextReply);
      composer.replacePendingAttachments(current => [...current, nextFile]);
    });
    await act(async () => { finishEnqueue(); expect(await sending).toBe(true); });
    const expectedText = mode === 'appended' ? ' next' : edited ? 'Replacement' : '';
    const assertDraft = () => {
      expect(composer.inputTextRef.current).toBe(expectedText);
      expect(composer.replyTarget).toEqual(edited ? nextReply : null);
      expect(composer.pendingAttachments).toEqual(edited ? [nextFile] : []);
    };
    assertDraft();
    await act(async () => tree.update(<Chat key="away-again" id="another" />));
    resetClientState();
    await act(async () => tree.update(<Chat key="from-storage" id={`quoted-${mode}`} />));
    assertDraft();
  }
  act(() => tree.unmount());
});
