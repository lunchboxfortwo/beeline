import { createRoomTranscriptStore } from '@/buzz/room-transcript-store';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChoiceCardView } from '@beeline/api-contract/phone';
import type { AttachmentReference } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { ReplyPrefill, ReplyPrefillPlan } from '@/buzz/message-reply';
import { TranscriptCardChoicePlate } from '@/components/buzz/ChoicePlate';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, Pressable: 'Pressable', Text: 'Text', View: 'View',
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));
vi.mock('tamagui', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).tamaguiHosts());
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/components/buzz/Ledger', () => ({ LedgerEntryFrame: ({ children }: any) => children, LedgerUntaggedHint: vi.fn(() => null), LedgerEntry: vi.fn(() => null), LedgerGhostLine: vi.fn(() => null), LedgerSystemLine: vi.fn(() => null), LedgerRoomUpdate: vi.fn(() => null), LedgerSteer: vi.fn(() => null) }));
vi.mock('@/components/buzz/ErrorBanner', () => ({ ErrorBanner: vi.fn(() => null) }));
vi.mock('@/components/buzz/LifecycleCard', () => ({ GitHubEventCard: vi.fn(() => null), DaemonFactCard: vi.fn(() => null) }));
vi.mock('@/components/buzz/PrLifecycleCard', () => ({ NotificationLifecycleCard: vi.fn(() => null) }));
vi.mock('@/components/buzz/TranscriptSwipeable', () => ({ default: vi.fn((props: any) => props.children) }));
vi.mock('@/components/buzz/TurnProgressLine', () => ({ TurnSettledLine: vi.fn(() => null) }));
vi.mock('@/components/buzz/DesktopMessageAction', () => ({ DesktopMessageAction: (props: any) => React.createElement('DesktopMessageAction', props) }));
vi.mock('@/components/buzz/ButtonRow', () => ({ ButtonRowFrame: ({ children }: any) => children }));
vi.mock('@/components/buzz/DesktopWorkspacePortal', () => ({ DesktopWorkspacePortal: vi.fn(() => null) }));
vi.mock('@/components/buzz/AppMark', () => ({ AppMark: vi.fn(() => null) }));
vi.mock('@/components/buzz/ArtifactMedia', () => ({ ArtifactImage: vi.fn(() => null) }));
vi.mock('@/components/buzz/ComputerSession', () => ({ openComputerSessionViewer: vi.fn(() => null), ComputerSessionCard: vi.fn(() => null) }));
vi.mock('@/components/buzz/ArtifactCard', () => ({ ArtifactCard: vi.fn(() => null), openArtifactViewer: vi.fn(() => null) }));
vi.mock('@/components/buzz/ArtifactViewer', () => ({ ArtifactViewerScreen: vi.fn(() => null) }));
vi.mock('@/components/buzz/IndexRow', () => ({ ContentTarget: vi.fn((props: any) => React.createElement('Pressable', props, props.children)) }));
vi.mock('@/components/buzz/AgentApprovalCard', () => ({ AgentApprovalCard: vi.fn(() => null), approvalAudience: vi.fn(() => null), approvalDecisionNote: vi.fn(() => null), AgentCardLine: vi.fn(({ children }: { children: unknown }) => children) }));
vi.mock('@/components/buzz/ActivityTimeline', () => ({ ActivityTimeline: vi.fn(() => null), TurnStepsLine: vi.fn(() => null) }));
vi.mock('@/components/buzz/IdentityMark', () => ({ IdentityMark: vi.fn(() => null) }));
vi.mock('@/components/buzz/MessageReactionRoster', () => ({ MessageReactionRoster: vi.fn(() => null) }));
vi.mock('@/components/buzz/Button', () => ({ Button: vi.fn(() => null) }));
vi.mock('@/components/buzz/MonoHull', () => ({ NewMessageMaterialize: vi.fn(() => null), PixelLoader: vi.fn(() => null) }));
vi.mock('@/modal', () => ({ Modal: vi.fn(() => null) }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: vi.fn() }));
vi.mock('@/buzz/room-store', () => ({ roomMessageRecord: vi.fn() }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));
vi.mock('@/buzz/message-forward', async importOriginal => ({ ...await importOriginal<typeof import('@/buzz/message-forward')>(), forwardMessageToRoom: vi.fn(), forwardTargets: vi.fn(), resolveForwardTargetRoom: vi.fn() }));

vi.mock('@/buzz/picture-actions', () => ({ showPictureActions: vi.fn(() => null) }));
vi.mock('@/buzz/chat-attachment', () => ({ formatAttachmentSize: vi.fn(() => null) }));
vi.mock('@/utils/open-external-url', () => ({ openExternalUrl: vi.fn(() => null) }));
vi.mock('@/auth/signin-funnel', () => ({ funnelOnboarding: vi.fn(() => null) }));
vi.mock('@/buzz/artifact-viewport', () => ({ useArtifactRowVisible: vi.fn(() => null) }));
vi.mock('@/buzz/live-draft-drain', () => ({ liveDraftDrainStore: vi.fn(() => null) }));
vi.mock('@/buzz/viewer-conversation', () => ({ currentViewerConversation: vi.fn(() => null), subscribeViewerConversation: vi.fn(() => null), viewerContextLabel: vi.fn(() => null), splitViewerContext: vi.fn(() => null) }));
vi.mock('@/buzz/draft-settle', () => ({ draftRequestId: vi.fn(() => null), provisionalDraftKey: vi.fn(() => null), rememberProvisionalDraft: vi.fn(() => null), takeProvisionalDraft: vi.fn(() => null) }));
// Keep the card boundary small while exercising the production choice plates.
vi.mock('@/components/buzz/TranscriptCard', () => ({
  transcriptCardInGutter: React.createContext(false),
  TranscriptCard: (props: any) => React.createElement('TranscriptCard', props,
    React.createElement('Text', { testID: props.footerNoteTestID }, props.footerNote),
    props.media,
    ...(props.choices ?? []).map((choice: any) => React.createElement(TranscriptCardChoicePlate, {
      key: choice.id, choice, closed: props.tier === 'record',
    }))),
  TranscriptCardHandle: 'Text',
}));

vi.mock('@/components/buzz/RoomReviewerActions', () => ({ RoomReviewerAutoMergeNotice: () => null, RoomReviewerSurfaceNotice: () => null }));
vi.mock('@/components/buzz/EmptyLedgerState', () => ({ EmptyLedgerState: () => null, cornerNeedsStarter: () => false }));
vi.mock('expo-clipboard', () => ({ hasImageAsync: vi.fn(), getImageAsync: vi.fn() }));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(), notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn(), peekBuzzViewerContext: () => null }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('./chat-surface-values', () => ({
  COMPOSER_MIN_HEIGHT: 26,
  NO_SELECTED_MENTIONS: new Map(),
  knownAgentPubkeysFor: (m: ReadonlyMap<string, unknown>) => new Set(m.keys()),
}));
import { SwipeToReply } from './MessageRow-swipe';
import { OrdinaryRow } from './MessageRow-ordinary';
import { GenericCard, choiceCard } from './message-card-models';
import { ActivityTimeline } from '@/components/buzz/ActivityTimeline';
import { AgentCardLine } from '@/components/buzz/AgentApprovalCard';
import { ArtifactCard } from '@/components/buzz/ArtifactCard';
import { LedgerEntry, LedgerSteer } from '@/components/buzz/Ledger';
import { NewMessageMaterialize } from '@/components/buzz/MonoHull';
import { TurnSettledLine } from '@/components/buzz/TurnProgressLine';
import { splitViewerContext } from '@/buzz/viewer-conversation';
import ReanimatedSwipeable from '@/components/buzz/TranscriptSwipeable';
import { createChatComposerActions, type ChatComposerActionState } from './chat-composer-actions';
import { readRoomViewMessage } from '@beeline/api-contract/phone';
import { displayRoomMessage } from '@/buzz/room-view-presentation';
import { renderMessageRow, useMessageRowRenderItem } from './MessageRow';
import {
  buildMessagePresentation,
  buildPendingMessageContext,
  messageFailureGroups,
  resolvePillIdentityFor,
} from './message-row-presentation';
import { foldTranscriptRows } from '@/buzz/room-message-store';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';

function useTestMessageActions(inputs: any) {
  const ref = React.useRef<ChatComposerActionState>(null as unknown as ChatComposerActionState);
  ref.current = {
    room: { decodedId: inputs.decodedId },
    win: {
      agentByPubkey: inputs.agentByPubkey,
      personProfileByPubkey: inputs.personProfileByPubkey,
      chronologicalMessagesRef: inputs.chronologicalMessagesRef,
    },
    setReplyTarget: inputs.setReplyTarget,
    applyComposerPrefill: inputs.applyComposerPrefill,
    inputTextRef: inputs.inputTextRef,
    composerPrefillRef: inputs.composerPrefillRef,
    composerInput: { setDismissedMentionKey: inputs.setDismissedMentionKey ?? (() => {}) },
    focusComposer: inputs.focusComposer,
  } as unknown as ChatComposerActionState;
  const [actions] = React.useState(() => createChatComposerActions(ref));
  return actions;
}

function useTestTranscriptRenderer(args: any) {
  const knownAgents = new Set<string>(args.agentByPubkey?.keys?.() ?? []);
  const resolvePillIdentity = (id: string, name: string, kind?: 'human' | 'agent') =>
    resolvePillIdentityFor(id, name, kind, args.agentByPubkey ?? new Map(), args.personProfileByPubkey ?? new Map());
  const failureGroups = messageFailureGroups(args.visibleMessages ?? [], args.outbox?.states ?? new Map());
  const room = { rowActions: {}, hintMessageIds: new Set(), ...args,
    roomRepository: args.targetBranch ? { targetBranch: args.targetBranch } : args.roomRepository,
    outbox: { states: args.outbox?.states ?? new Map(), failedIds: args.failedOutboxIds ?? new Set(),
      retry: args.outbox?.retry ?? (() => {}), dismiss: args.outbox?.dismiss ?? (() => {}) },
  };
  const win = { speakerRoleByPubkey: new Map(), agentProfileModelByPubkey: new Map(), personProfileByPubkey: new Map(),
    agentByPubkey: new Map(), roomParticipants: [], bylineOpeners: new Set(), answerByMessageId: new Map(),
    ...args, visibleMessageById: args.visibleMessageById ?? new Map() };
  const renderItem = useMessageRowRenderItem({
    store: React.useMemo(createRoomTranscriptStore, []),
    render: (item, ctx) => renderMessageRow(item, ctx, { room, win, ex: { ...args, resolvePillIdentity } }),
    presentationForMessage: (item) =>
      buildMessagePresentation(item, { room, win }, failureGroups, args.cornerProposalAction ?? null),
    pendingContext: (item) => buildPendingMessageContext(item, args.visibleMessages ?? [], knownAgents),
    continuedIds: args.continuedAttributionIds ?? new Set(),
    precedingMessageById: args.immediatelyPrecedingVisibleMessageById ?? new Map(),
    messageById: args.visibleMessageById ?? new Map(),
    arrivalFlashMessageId: args.arrivalFlashMessageId ?? null,
    sourceLandingFlashMessageId: args.sourceLandingFlashMessageId ?? null,
  });
  return { renderItem };
}

const MESSAGE_ACTIONS_PARAMS = [
  'agentByPubkey', 'personProfileByPubkey', 'chronologicalMessagesRef', 'decodedId', 'setReplyTarget',
  'applyComposerPrefill', 'inputTextRef', 'composerPrefillRef', 'setDismissedMentionKey',
  'focusComposer', 'reactingRef', 'optimisticReactionsRef', 'setOptimisticReactions', 'applyRoomMessageResult',
  'starPrompt', 'messageRecordScope', 'showReportToast', 'canManageWorkspace', 'setOptimisticDeletes',
  'setMessageActionsTarget', 'workspaceChatList', 'roomClient', 'activeCommunityId', 'setForwardTarget',
  'setForwardRooms', 'setForwardError', 'chatListKey', 'forwardTarget', 'forwardBusyRoomId',
  'setForwardBusyRoomId', 'transport', 'displayRoomName', 'outbox',
] as const;

vi.mock('expo-router', () => ({ router: {} }));
vi.mock('@/utils/responsive', () => ({ useIsDesktop: () => false }));
vi.mock('@/buzz/app-sign-in', () => ({ openAppSignIn: vi.fn() }));
vi.mock('@/components/buzz/VaultSaveCard', () => ({ VaultSaveCard: () => null }));
vi.mock('@/components/buzz/AgentSignInCard', () => ({ AgentSignInCard: () => null }));
vi.mock('./RepositoryOnboardingCard', () => ({ RepositoryOnboardingCard: () => null }));
vi.mock('@/components/buzz/TranscriptPills', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/buzz/TranscriptPills')>(), TranscriptPills: () => null,
}));
vi.mock('@/components/buzz/GrantRequestCard', () => ({ GrantRequestCard: vi.fn(() => null) }));
vi.mock('./chat-surface-values', () => ({
  knownAgentPubkeysFor: () => new Set(), durableFactLine: () => '',
  rosterAgent: (pubkey: string | undefined, _row: unknown, agents: ReadonlyMap<string, unknown>) => pubkey ? agents.get(pubkey) : undefined,
}));
vi.mock('./MessageRow', async importOriginal => ({
  ...await importOriginal<typeof import('./MessageRow')>(),
  useMessageRowRenderItem: ({ render, presentationForMessage, continuedIds }: any) => ({ item }: any) =>
    render(item, { ...presentationForMessage(item), continued: Boolean(continuedIds?.has(item.id)) }),
}));
const VIEWER = 'a'.repeat(64);
/** Synthetic regression fixture matching a legacy hash-derived choice ID and three images. */
const syntheticImageChoice = {
  "id": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
  "room_id": "66666666-6666-4666-8666-666666666666",
  "author_id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "text": "Three sample JPEGs attached.\n\n**A**: First sample #SampleOne\n**B**: Second sample #SampleTwo\n**C**: Third sample #SampleThree\n\n@sample.person choose A, B or C.",
  "presentation": "card",
  "card_type": "choice",
  "card": {
    "ask": "Which sample should we choose?",
    "mode": "question",
    "agent": {"face": "owl", "kind": "agent", "name": "Sample Artist", "handle": "sample.artist", "pubkey": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},
    "route": {"to": {"agent": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "place": "66666666-6666-4666-8666-666666666666"}, "from": {"agent": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "place": "66666666-6666-4666-8666-666666666666"}},
    "prompt": "Which sample should we choose?",
    "status": "open",
    "options": [{"label": "A", "letter": "A", "optionId": "A", "consequence": "A"}, {"label": "B", "letter": "B", "optionId": "B", "consequence": "B"}, {"label": "C", "letter": "C", "optionId": "C", "consequence": "C"}],
    "choiceId": "12345678-1234-4123-e123-123456789abc",
    "requester": {"face": "fox", "kind": "human", "name": "Sample Person", "avatar": "https://example.invalid/avatar/person.jpg", "handle": "sample.person", "pubkey": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},
    "responses": [],
    "electorate": ["1111111111111111111111111111111111111111111111111111111111111111", "2222222222222222222222222222222222222222222222222222222222222222", "3333333333333333333333333333333333333333333333333333333333333333", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "4444444444444444444444444444444444444444444444444444444444444444"],
    "votedCount": 0,
    "sourceRoomId": "66666666-6666-4666-8666-666666666666",
    "electorateCount": 5,
  },
  "attachments": [
    {"url": "https://example.invalid/v1/media/00000001-1111-4111-8111-000000000001", "name": "Sample A.jpg", "size": 111111, "mimeType": "image/jpeg"},
    {"url": "https://example.invalid/v1/media/00000002-1111-4111-8111-000000000002", "name": "Sample B.jpg", "size": 222222, "mimeType": "image/jpeg"},
    {"url": "https://example.invalid/v1/media/00000003-1111-4111-8111-000000000003", "name": "Sample C.jpg", "size": 333333, "mimeType": "image/jpeg"},
  ],
  "created_at": "2025-01-02 03:04:05.12345+00",
};

it.each([
  { name: 'three images and a high legacy variant', images: true, card: {}, fallback: false },
  { name: 'no attachments and a low legacy variant', images: false,
    card: { choiceId: 'abcdef01-2345-4678-1234-56789abcdef0' }, fallback: false },
  { name: 'answered choice after an open-card update', images: false, card: {
    status: 'answered', selectedOptionId: 'A', footer: 'picked A · @sample.person',
    answeredBy: { pubkey: 'c'.repeat(64), kind: 'human', name: 'Sample Person',
      handle: 'sample.person', face: 'whale', avatar: '/v1/person-avatars/77777777-7777-4777-8777-777777777777' },
    electorate: ['2'.repeat(64), 'c'.repeat(64)], electorateCount: 2, votedCount: 1,
    responses: [{ optionId: 'A', identityId: 'c'.repeat(64) }], requester: undefined,
  }, fallback: false },
  { name: 'skipped choice', images: false, card: { status: 'skipped' }, fallback: false },
  { name: 'closed choice', images: false, card: { status: 'closed' }, fallback: false },
  { name: 'rejected choice ID', images: true, card: { choiceId: 'invalid-choice' }, fallback: true },
  { name: 'rejected options', images: false, card: { options: [] }, fallback: true },
  { name: 'rejected mode', images: false, card: { mode: 'unknown' }, fallback: true },
  { name: 'rejected status', images: false, card: { status: 'unknown' }, fallback: true },
  { name: 'rejected counts', images: false, card: { votedCount: 'unknown' }, fallback: true },
])('renders a synthetic choice with $name and starts a swipe reply', scenario => {
  ordinaryProps();
  const stored = {
    ...syntheticImageChoice,
    card: { ...syntheticImageChoice.card, ...scenario.card },
    attachments: scenario.images ? syntheticImageChoice.attachments : [],
  };
  const dto = readRoomViewMessage({
    id: stored.id, text: stored.text, presentation: stored.presentation,
    createdAt: Math.floor(Date.parse(stored.created_at) / 1000),
    author: stored.card.agent, choice: stored.card, attachments: stored.attachments,
    reference: { channelId: stored.room_id, eventId: stored.id, rootId: stored.id },
  })!;
  const row = displayRoomMessage(dto, VIEWER);
  const installReply = vi.fn();
  const prefill = vi.fn();
  const focus = vi.fn();
  const frames: Array<() => void> = [];
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { frames.push(callback); return frames.length; });
  function Fixture({ messageRow = row }: { messageRow?: ChatDisplayMessage }) {
    const inputs = {
      ...Object.fromEntries(MESSAGE_ACTIONS_PARAMS.map((key) => [key, vi.fn()])),
      agentByPubkey: new Map(), personProfileByPubkey: new Map(), chronologicalMessagesRef: { current: [messageRow] }, decodedId: stored.room_id,
      setReplyTarget: installReply, applyComposerPrefill: prefill, inputTextRef: { current: '' }, composerPrefillRef: { current: null },
      focusComposer: () => { requestAnimationFrame(() => focus()); },
    };
    const {
    beginReply,
  } = useTestMessageActions(inputs);
    const args = {
      viewerIsAgent: false, choiceActionId: null, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(),
      roomParticipants: [], decodedId: stored.room_id, cacheViewerPubkey: VIEWER, rowActions: {}, desktopExperience: false,
      handleChoiceAnswer: onAnswer, beginReply: beginReply, isDesktop: false,
      bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
      outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(), visibleMessages: [messageRow],
    };
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return render({ item: messageRow });
  }
  if (row.choice?.status === 'answered') {
    const open = displayRoomMessage({ ...dto, choice: {
      ...row.choice, status: 'open', responses: [], footer: undefined,
      selectedOptionId: undefined, answeredBy: undefined,
    } }, VIEWER);
    act(() => { renderer = create(<Fixture messageRow={open} />); });
    expect(renderer.root.findAllByType('TranscriptCard')).toHaveLength(0);
    act(() => renderer.update(<Fixture messageRow={row} />));
    expect(renderer.root.findAllByType('TranscriptCard')).toHaveLength(0);
  } else {
    act(() => { renderer = create(<Fixture />); });
  }
  if (scenario.fallback) {
    expect(row.choice).toBeUndefined();
    expect(renderer.root.findAllByType('TranscriptCard')).toHaveLength(0);
  } else {
    expect(row.choice?.choiceId).toBe(stored.card.choiceId);
    expect(renderer.root.findAllByType('TranscriptCard')).toHaveLength(0);
    expect(plates()).toHaveLength(0);
    expect(vi.mocked(LedgerEntry).mock.calls.at(-1)?.[0]).toMatchObject({
      bodyText: `${stored.text}\n\n${stored.card.prompt}`,
      byline: expect.objectContaining({ name: stored.card.agent.name }),
    });
    expect(React.Children.toArray(vi.mocked(LedgerEntry).mock.calls.at(-1)?.[0].attachments)
      .flatMap((node: any) => node.props.groupAttachments ?? [node.props.attachment]))
      .toEqual(stored.attachments);
  }
  const swipe = vi.mocked(ReanimatedSwipeable).mock.calls.at(-1)?.[0];
  expect(swipe?.enabled).toBe(true);
  act(() => { swipe!.onSwipeableWillOpen!('left' as never); while (frames.length) frames.shift()!(); });
  expect(installReply).toHaveBeenCalledWith(expect.objectContaining({
    messageId: stored.id, authorPubkey: stored.author_id, authorHandle: 'sample.artist', isAgent: true,
    reference: { channelId: stored.room_id, eventId: stored.id, rootId: stored.id },
  }));
  expect(prefill).toHaveBeenCalledWith(expect.objectContaining({ kind: 'fill', text: '@sample.artist ' }),
    { handle: 'sample.artist', pubkey: stored.author_id, isAgent: true });
  expect(focus).toHaveBeenCalledOnce();
  expect(onAnswer).not.toHaveBeenCalled();
});
it('swipe-reply tags an agent or a person, swaps the tag, keeps a typed draft, and skips your own message', () => {
  const agent = syntheticImageChoice.card.agent;
  const rows = [agent, { ...agent, pubkey: 'd'.repeat(64), handle: 'other.agent' },
    { pubkey: 'c'.repeat(64), kind: 'human', name: 'Sample Person', handle: 'sample.person' },
    { pubkey: VIEWER, kind: 'human', name: 'Viewer', handle: 'viewer' },
  ].map((author, index) => {
    const id = String(index + 1).repeat(64);
    return displayRoomMessage(readRoomViewMessage({ id, text: `Message ${index}`, createdAt: 1 + index, presentation: 'message',
      author, reference: { channelId: syntheticImageChoice.room_id, eventId: id, rootId: id } })!, VIEWER);
  });
  const inputTextRef = { current: '' };
  const composerPrefillRef = { current: null as ReplyPrefill | null };
  const installReply = vi.fn();
  // Mirrors the composer owner: a fill writes the text and remembers the prefill.
  const applyComposerPrefill = (plan: ReplyPrefillPlan) => {
    if (plan.kind !== 'keep') [composerPrefillRef.current, inputTextRef.current] = [plan.prefill, plan.text];
  };
  function Fixture({ row }: { row: ChatDisplayMessage }) {
    const { beginReply } = useTestMessageActions({
      ...Object.fromEntries(MESSAGE_ACTIONS_PARAMS.map((key) => [key, vi.fn()])), agentByPubkey: new Map(), personProfileByPubkey: new Map(),
      chronologicalMessagesRef: { current: rows }, decodedId: syntheticImageChoice.room_id, applyComposerPrefill, inputTextRef, composerPrefillRef,
      setReplyTarget: installReply,
    });
    return useTestTranscriptRenderer({ viewerIsAgent: false, personProfileByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
      agentProfileModelByPubkey: new Map(), answerByMessageId: new Map(), choiceActionId: null, desktopExperience: false, isDesktop: false,
      decodedId: syntheticImageChoice.room_id, cacheViewerPubkey: VIEWER, rowActions: {}, beginReply, bylineOpeners: new Set(),
      hintMessageIds: new Set(), failedOutboxIds: new Set(), outbox: { states: new Map(), retry: vi.fn() }, visibleMessages: rows,
    }).renderItem({ item: row });
  }
  vi.stubGlobal('requestAnimationFrame', () => 0);
  act(() => { renderer = create(<Fixture row={rows[0]!} />); });
  const steps: Array<[number, string, string?]> = [[0, '@sample.artist '], [1, '@other.agent '], [2, '@sample.person '],
    [0, '@sample.artist typed words', 'typed words'], [0, '@sample.artist typed words'], [3, '', '']];
  for (const [index, expected, typed] of steps) {
    if (typed !== undefined) inputTextRef.current = typed;
    act(() => renderer.update(<Fixture row={rows[index]!} />));
    const swipe = vi.mocked(ReanimatedSwipeable).mock.calls.at(-1)![0];
    expect(swipe.enabled).toBe(true);
    act(() => swipe.onSwipeableWillOpen!('left' as never));
    expect(inputTextRef.current).toBe(expected);
    expect(installReply.mock.calls.at(-1)?.[0]).toMatchObject({ authorPubkey: rows[index]!.pubkey });
  }
});
it.each([
  { kind: 'attachment', allowed: true },
  { kind: 'card', allowed: true },
  { kind: 'card', allowed: false, desktop: true },
  { kind: 'card', allowed: false, announcement: true },
  { kind: 'card', allowed: false, draft: true },
  { kind: 'card', allowed: false, noReference: true },
])('shares reply eligibility with the composer for $kind rows ($allowed, $desktop, $announcement, $draft, $noReference)', scenario => {
  const roomId = syntheticImageChoice.room_id;
  const row: ChatDisplayMessage = {
    id: 'c'.repeat(64), text: '', timestamp: 1, isUser: false,
    attachments: syntheticImageChoice.attachments,
    ...(!scenario.noReference ? { reference: { channelId: roomId, eventId: 'c'.repeat(64), rootId: 'c'.repeat(64) } } : {}),
    ...(scenario.draft ? { isAgentDraft: true } : {}),
    ...(scenario.kind === 'card' ? { vaultSave: {
      service: 'example', label: 'Example', purpose: 'Connect', fields: [],
      allowedHosts: [], authStrategy: 'api_key' as const, agentId: 'b'.repeat(64),
      ownerId: VIEWER, ownerName: 'Owner', status: 'pending' as const,
    } } : {}),
  };
  const beginReply = vi.fn();
  function Fixture() {
    const args = {
      viewerIsAgent: false, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
      decodedId: roomId, cacheViewerPubkey: VIEWER, rowActions: {}, desktopExperience: !!scenario.desktop, isReadOnlyDirectMessage: !!scenario.announcement,
      beginReply: beginReply, isDesktop: !!scenario.desktop, bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
      outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(), visibleMessages: [row],
    };
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return render({ item: row });
  }
  act(() => { renderer = create(<Fixture />); });
  const swipes = vi.mocked(ReanimatedSwipeable).mock.calls.map((call: any) => call[0]);
  expect(swipes).toHaveLength(scenario.allowed ? 1 : 0);
  if (scenario.allowed) {
    expect(swipes[0].enabled).toBe(true);
    act(() => swipes[0].onSwipeableWillOpen!('left' as never));
    expect(beginReply).toHaveBeenCalledExactlyOnceWith(row);
  }
});

const choice: ChoiceCardView = {
  choiceId: '11111111-1111-4111-8111-111111111111', mode: 'question', status: 'open',
  agent: { pubkey: 'b'.repeat(64), kind: 'agent', name: 'Beebee', handle: 'beebee' },
  prompt: 'Every agent on a step stopped; a person chooses to retry or end.',
  constraint: 'No answer in 24 h applies abandon',
  closesAt: 1793786400,
  options: [
    { optionId: 'A', letter: 'A', label: 'retry' },
    { optionId: 'B', letter: 'B', label: 'abandon' },
  ], electorate: [VIEWER], responses: [], votedCount: 0, electorateCount: 1,
};
const message: ChatDisplayMessage = { id: 'message', text: '', isUser: false, timestamp: 1793700000, choice };
const cardRendererCases: Array<{ name: string; patch: Record<string, unknown> }> = [
  { name: 'vault save', patch: { vaultSave: { agentId: 'b'.repeat(64) } } },
  { name: 'room update', patch: { roomUpdate: { digest: 'synthetic-update' } } },
  { name: 'permission approval', patch: { writePermission: { agentPubkey: 'b'.repeat(64), status: 'pending' } } },
  { name: 'grant approval', patch: { grantRequest: { agent: syntheticImageChoice.card.agent } } },
  { name: 'Squire approval', patch: { squireApproval: {
    agent: syntheticImageChoice.card.agent, detail: 'Synthetic approval', tool: 'operate_login',
  } } },
  { name: 'computer session', patch: { computerSession: { title: 'Synthetic browser' } } },
  { name: 'onboarding', patch: { onboarding: { title: 'Synthetic onboarding' } } },
  { name: 'poll', patch: { choice: { ...choice, mode: 'poll' } } },
  { name: 'app sign-in', patch: { appSignIn: {
    agentId: 'b'.repeat(64), ownerId: VIEWER, name: 'Sample App', appKey: 'sample', appId: 'sample',
  } } },
  { name: 'agent sign-in', patch: { agentSignIn: { agentId: 'b'.repeat(64), ownerId: VIEWER } } },
  { name: 'connector offer', patch: { connectorOffer: {
    agent: syntheticImageChoice.card.agent, status: 'pending', connectorType: 'sample',
    addressee: syntheticImageChoice.card.requester, offerId: 'synthetic-offer',
  } } },
  { name: 'notification lifecycle', patch: { notificationLifecycleRun: {} } },
  { name: 'wallet transaction', patch: { walletTx: { direction: 'out', amountText: '$1' } } },
  { name: 'wallet insufficient', patch: { walletInsufficient: { needed: '1', asset: 'USD', chain: 'sample' } } },
  { name: 'wallet delegation', patch: { walletDelegation: { standing: true } } },
  { name: 'target branch approval', patch: { targetBranchProposal: { proposalId: 'synthetic-proposal', from: 'main', to: 'sample' } } },
  { name: 'GitHub event', patch: { githubEvent: {} } },
  { name: 'daemon fact', patch: { daemonFact: {} } },
  { name: 'closed workflow run', patch: { isSystemNotice: true, presentation: 'system', workflowRunEnd: 'abandoned', systemEvent: { verb: 'cancelled', subject: { kind: 'person', name: 'lunchboxfortwo' } } } },
  { name: 'ended voice call', patch: { isSystemNotice: true, voiceCall: { endedAt: 1 } } },
  { name: 'durable fact', patch: { durableFact: { kind: 'action' } } },
  { name: 'unknown future card', patch: {} },
];

it.each(cardRendererCases)('wraps the $name renderer once and replies to that card message', ({ patch }) => {
  const source = syntheticImageChoice;
  // Renderer payloads stop at mocked media/approval boundaries; all row identity
  // and parent-reference facts pass through the real phone/display projection.
  const dto = readRoomViewMessage({
    id: source.id, text: 'Synthetic card', createdAt: 1, presentation: 'card',
    author: source.card.agent,
    reference: { channelId: source.room_id, eventId: source.id, rootId: source.id },
  })!;
  const row = { ...displayRoomMessage(dto, VIEWER), ...patch } as ChatDisplayMessage;
  const installReply = vi.fn();
  const frames: Array<() => void> = [];
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { frames.push(callback); return frames.length; });
  function Fixture() {
    const inputs = {
      ...Object.fromEntries(MESSAGE_ACTIONS_PARAMS.map((key) => [key, vi.fn()])),
      agentByPubkey: new Map(), personProfileByPubkey: new Map(), chronologicalMessagesRef: { current: [row] }, decodedId: source.room_id,
      setReplyTarget: installReply, applyComposerPrefill: vi.fn(), inputTextRef: { current: '' }, composerPrefillRef: { current: null },
    };
    const {
    beginReply,
  } = useTestMessageActions(inputs);
    const args = {
      viewerIsAgent: false, choiceActionId: null, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
      decodedId: source.room_id, cacheViewerPubkey: VIEWER, rowActions: {}, desktopExperience: false, handleChoiceAnswer: onAnswer,
      beginReply: beginReply, isDesktop: false, bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
      outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(), visibleMessages: [row],
    };
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return render({ item: row });
  }
  act(() => { renderer = create(<Fixture />); });
  const swipes = vi.mocked(ReanimatedSwipeable).mock.calls.map((call: any) => call[0]);
  expect(swipes).toHaveLength(1);
  expect(swipes[0].enabled).toBe(true);
  act(() => { swipes[0].onSwipeableWillOpen!('left' as never); while (frames.length) frames.shift()!(); });
  expect(installReply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    messageId: source.id,
    reference: { channelId: source.room_id, eventId: source.id, rootId: source.id },
  }));
  expect(onAnswer).not.toHaveBeenCalled();
});
it('renders the morning workflow approval as its question and choices only', () => {
  // Reduced from the two 2026-11-18 production rows. Raw exports stay outside the repo.
  // The gate card was stored before options lost `consequence`; it still renders, without it.
  const owner = '34cf4160723acd12d205dfbe292614bfec9489b78812d1cd9846c00346903334';
  const agent = {
    face: 'owl', kind: 'agent', name: 'Ruby', handle: 'ruby',
    avatar: '/v1/agent-avatars/54c083c9-76ee-47e7-a797-b8fcb4a3a8a8',
    pubkey: 'c3dfbf8acbb4b6e9f11bd37119a5ce2f4f104257885d098d8e075c0b0c4c066b',
  };
  const runId = 'af0d790d02ea49aa245270dbad8788436c1ef87d374f2aac5e75b484ab8a39d2';
  const askId = '5ec426a2bad18dfc9b2e1387428364cb76c60f6a34870e8c32ba9419caf01d19';
  const choiceId = '4d946fe7-10f6-494e-8314-8e5dfea4c182';
  const prompt = 'Owner taps approve all, replies with item numbers, or skips the card.';
  const createdAtMs = Date.parse('2026-11-18T15:27:20.072349Z');
  const source = [
    {
      id: askId, text: `@ruby asked ${prompt}`, choice: {
        choiceId, mode: 'question', status: 'open', agent, prompt, runId,
        options: [
          { label: 'approve_all', letter: 'A', optionId: 'A',
            consequence: 'Open one fix thread per same-area bundle for every actionable card item.' },
          { label: 'pick_numbers', letter: 'B', optionId: 'B',
            consequence: "Read the owner's item numbers and open fix threads for only those items." },
          { label: 'skip', letter: 'C', optionId: 'C', consequence: "The card's approvals are settled." },
        ],
        electorate: [owner], electorateCount: 1, votedCount: 0, responses: [],
      },
    },
    {
      id: runId, text: 'Ruby started workflow morning-card-2026-11-18 · run af0d790d',
      systemEvent: {
        kind: 'workflow-handoff', verb: 'started workflow',
        object: { text: 'morning-card-2026-11-18' },
        subject: { id: agent.pubkey, kind: 'agent', name: 'Ruby' },
        consequence: 'run af0d790d',
      },
    },
    // The gate's answer and a same-time handoff are routine workflow lines: hidden, never the gate card.
    {
      id: 'a'.repeat(64), text: 'lunchboxfortwo picked approve_all · at approve so run af0d790d went to fix_all',
      systemEvent: {
        kind: 'workflow-handoff', verb: 'picked', object: { text: 'approve_all' },
        subject: { id: owner, kind: 'person', name: 'lunchboxfortwo' },
        consequence: 'at approve so run af0d790d went to fix_all',
      },
    },
    {
      id: 'b'.repeat(64), text: 'Ruby handed off done · run af0d790d of morning-card-2026-11-18',
      systemEvent: {
        kind: 'workflow-handoff', verb: 'handed off', object: { text: 'done' },
        subject: { id: agent.pubkey, kind: 'agent', name: 'Ruby' },
        consequence: 'run af0d790d of morning-card-2026-11-18',
      },
    },
  ];
  const projected = source.map(row => displayRoomMessage(readRoomViewMessage({
    ...row, author: agent, presentation: 'card',
    createdAt: Math.floor(createdAtMs / 1000), createdAtMs,
  })!, owner));
  const folded = foldTranscriptRows(projected);
  expect(folded.rows.map(row => row.id)).toEqual([askId]);
  expect(folded.hostIds.get(askId)).toBe(askId);
  function Fixture() {
    const args = {
      viewerIsAgent: false, choiceActionId: null, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(),
      roomParticipants: [], decodedId: syntheticImageChoice.room_id, cacheViewerPubkey: owner, rowActions: {}, desktopExperience: false,
      handleChoiceAnswer: onAnswer, isDesktop: false,
      bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
      outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(), visibleMessages: folded.rows,
    };
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return <>{folded.rows.map(item => <React.Fragment key={item.id}>{render({ item })}</React.Fragment>)}</>;
  }
  act(() => { renderer = create(<Fixture />); });
  expect(renderer.root.findAllByType('TranscriptCard')).toHaveLength(1);
  expect(cardProps().title).toBe(prompt);
  expect(cardProps().tier).toBe('ask');
  // The prompt shows once: the "@ruby asked <prompt>" system text is not a second body.
  expect(cardProps().body).toBeUndefined();
  expect(plates().map((plate: { props: React.ComponentProps<typeof TranscriptCardChoicePlate> }) =>
    plate.props.choice.label)).toEqual(['Approve all', 'Pick numbers', 'Skip']);
  for (const plate of plates()) expect(plate.props.choice).not.toHaveProperty('consequence');
  expect(cardProps().noteInput).toBeUndefined();
  expect(cardProps().actions).toBeUndefined();
  expect(cardProps().subline).toBeUndefined();
  for (const plate of plates()) {
    act(() => plate.props.choice.onPress());
    expect(onAnswer).toHaveBeenLastCalledWith(choiceId, plate.props.choice.id);
  }
});

it('hides failed, abandoned and done workflow handoffs while keeping closed-run cancellations and follow-up bylines', () => {
  const owner = '34cf4160723acd12d205dfbe292614bfec9489b78812d1cd9846c00346903334';
  const ruby = { pubkey: 'c'.repeat(64), kind: 'agent' as const, name: 'Ruby', handle: 'ruby', face: 'owl' as const };
  const system = { pubkey: 'e'.repeat(64), kind: 'agent' as const, name: 'System', handle: 'system' };
  const t0 = Date.parse('2026-11-28T09:00:00Z');
  const at = (i: number) => ({ createdAt: Math.floor((t0 + i * 60_000) / 1000), createdAtMs: t0 + i * 60_000 });
  const say = (id: string, text: string, i: number) => ({ id, text, author: ruby, presentation: 'message', ...at(i) });
  const handoff = (id: string, end: 'failed' | 'abandoned' | 'done', i: number) => ({
    id, text: `Ruby handed off ${end}`, author: system, presentation: 'card', ...at(i), workflowRunEnd: end,
    systemTranscript: { origin: 'system', visibility: 'card' },
    systemEvent: { kind: 'workflow-handoff', verb: 'handed off', subject: { kind: 'agent', name: 'Ruby' } },
  });
  const cancelled = { id: '2'.repeat(64), text: 'lunchboxfortwo cancelled run 215b8d09', author: system, presentation: 'system',
    ...at(7), systemTranscript: { origin: 'system', visibility: 'notice' }, workflowRunEnd: 'abandoned',
    systemEvent: { verb: 'cancelled', subject: { kind: 'person', name: 'lunchboxfortwo' } } };
  const [open, failed, afterFailed, abandoned, afterAbandoned, finished, afterDone] = [
    say('a'.repeat(64), 'Starting run', 0), handoff('1'.repeat(64), 'failed', 1), say('5'.repeat(64), 'Escalated', 2),
    handoff('4'.repeat(64), 'abandoned', 3), say('6'.repeat(64), 'Stopped', 4), handoff('3'.repeat(64), 'done', 5), say('7'.repeat(64), 'Done', 6),
  ];
  const folded = foldTranscriptRows([open, failed, afterFailed, abandoned, afterAbandoned, finished, afterDone, cancelled]
    .map(entry => displayRoomMessage(readRoomViewMessage(entry)!, owner)));
  expect(folded.rows.flatMap(entry => [entry.id, ...(entry.pillRun?.map(item => item.id) ?? [])])).toEqual([open.id, afterFailed.id, afterAbandoned.id, afterDone.id, cancelled.id]);
  const continued = continuedSpeakerIds(folded.rows.map(m => ({ id: m.id, speaker: ledgerSpeakerKey(m, new Set([ruby.pubkey])),
    isMachine: m.isAgentActivity, hasReplyReference: Boolean(m.replyToId), breaksSpeakerRun: folded.speakerBreakIds.has(m.id) })));
  const props = ordinaryProps();
  for (const [row, expectContinued] of [[folded.rows[1]!, false], [folded.rows[2]!, false], [folded.rows[3]!, true]] as const) {
    vi.mocked(LedgerEntry).mockClear();
    act(() => { renderer = create(<OrdinaryLedgerMessage {...props} continued={continued.has(row.id)} message={row} />); });
    expect(vi.mocked(LedgerEntry).mock.calls.at(-1)?.[0]).toMatchObject(expectContinued ? { continued: true, byline: undefined }
      : { continued: false, byline: { name: 'Ruby', mark: { seed: ruby.pubkey, kind: 'agent', face: 'owl' }, stamp: expect.stringMatching(/\S/) } });
  }
});

let renderer: ReactTestRenderer;
const onAnswer = vi.fn();
function element(card: ChoiceCardView, actionId: string | null = null) {
  return <GenericCard model={choiceCard({ ...message, choice: card },
    { pubkey: VIEWER, isAgent: false, canManage: false, actionId }, onAnswer)} />;
}
function cardProps() { return renderer.root.findByType('TranscriptCard').props; }
function plates() { return renderer.root.findAllByType(TranscriptCardChoicePlate); }
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  vi.mocked(splitViewerContext).mockImplementation(text => ({ body: text }));
});
afterEach(() => { if (renderer) act(() => renderer.unmount()); vi.unstubAllGlobals(); });

it('renders a workflow-closed question as a record without dead option boxes', () => {
  act(() => { renderer = create(element({ ...choice, status: 'closed', runId: 'run' })); });
  expect(cardProps().tier).toBe('record');
  expect(cardProps().footerNote).toBe('Closed · no longer waiting for an answer');
  expect(plates()).toHaveLength(0);
  expect(cardProps().actions).toBeUndefined();
  expect(cardProps().noteInput).toBeUndefined();
  expect(cardProps().subline).toBeUndefined();
  expect(cardProps().wrapTitle).toBe(true);
});

it('shows the selected outcome and actor after an answer, without option boxes', () => {
  act(() => { renderer = create(element({ ...choice, status: 'answered', selectedOptionId: 'B',
    answeredBy: { pubkey: VIEWER, kind: 'human', name: 'Alex Chen', handle: 'alex.chen' },
    footer: 'picked B · @alex.chen', responses: [{ identityId: VIEWER, optionId: 'B' }],
  })); });
  expect(cardProps().footerNote).toBe('abandon · picked B · @alex.chen');
  expect(plates()).toHaveLength(0);
});

it('shows an answered workflow gate as its question and the chosen label in words', () => {
  act(() => { renderer = create(element({ ...choice, runId: 'run', status: 'answered', selectedOptionId: 'A',
    options: [{ optionId: 'A', letter: 'A', label: 'approve_all' }, { optionId: 'B', letter: 'B', label: 'not_now' }],
    answeredBy: { pubkey: VIEWER, kind: 'human', name: 'Alex Chen', handle: 'alex.chen' },
    footer: 'picked A · @alex.chen', responses: [{ identityId: VIEWER, optionId: 'A' }],
  })); });
  expect(cardProps().title).toBe(choice.prompt);
  expect(cardProps().footerNote).toBe('Approve all · picked A · @alex.chen');
  expect(plates()).toHaveLength(0);
});

it('keeps the answer readable when an older answered card has no saved footer', () => {
  act(() => { renderer = create(element({ ...choice, status: 'answered', selectedOptionId: 'A',
    answeredBy: { pubkey: VIEWER, kind: 'human', name: 'Alex Chen', handle: 'alex.chen' },
  })); });
  expect(cardProps().footerNote).toBe('retry · picked A · @alex.chen');
  expect(plates()).toHaveLength(0);
});

it.each(['expired · no answer', 'skipped · @alex.chen'])('shows the settled footer %s without options', (footer) => {
  act(() => { renderer = create(element({ ...choice, status: 'skipped', footer })); });
  expect(cardProps().footerNote).toBe(footer);
  expect(plates()).toHaveLength(0);
});

/** The tappable choice plates (host nodes that carry the press). */
const choicePlates = () => renderer.root.findAll((node: any) =>
  typeof node.type === 'string' && node.props.accessibilityRole === 'button' && typeof node.props.onPress === 'function');

it('answers an open question on tap, then removes controls when its closed DTO arrives', () => {
  act(() => { renderer = create(element({ ...choice, runId: 'run' })); });
  const buttons = choicePlates();
  expect(buttons).toHaveLength(2);
  act(() => buttons[1].props.onPress());
  expect(onAnswer).toHaveBeenCalledWith(choice.choiceId, 'B');
  expect(cardProps().noteInput).toBeUndefined();
  expect(cardProps().subline).toContain('No answer in 24 h applies abandon');
  expect(cardProps().actions).toBeUndefined();
  act(() => renderer.update(element({ ...choice, status: 'closed', runId: 'run' })));
  expect(choicePlates()).toHaveLength(0);
  expect(cardProps().noteInput).toBeUndefined();
});

it('answers an open poll on tap', () => {
  act(() => { renderer = create(element({ ...choice, mode: 'poll' })); });
  act(() => choicePlates()[0].props.onPress());
  expect(onAnswer).toHaveBeenCalledWith(choice.choiceId, 'A');
});

it('keeps closed poll result plates and their vote counts', () => {
  act(() => { renderer = create(element({ ...choice, mode: 'poll', status: 'closed',
    footer: '1 of 1 voted', options: choice.options.map((option) => ({ ...option, votes: option.optionId === 'B' ? 1 : 0 })),
  })); });
  expect(plates()).toHaveLength(2);
  expect(plates()[1].props.choice.votes).toBe(1);
  expect(choicePlates()).toHaveLength(0);
});

/** The flat inputs a test gives one prose row; `OrdinaryLedgerMessage` reads them as its row. */
type OrdinaryInputs = {
  message: ChatDisplayMessage;
  viewerPubkey: string;
  personName?: string;
  participantsHydrated: boolean;
  continued: boolean;
  firstBylineOfDay?: boolean;
  participantHandles: { pubkey: string; handle: string }[];
  channelIndex: { rooms: never[]; corners: never[] };
  deliveryFailed: boolean;
  desktopLayout?: boolean;
  agent?: { pubkey: string; displayName: string; face?: string };
  referencedTarget?: unknown;
  sendState?: ChatDisplayMessage extends never ? never : any;
  sendFailureIds?: string[];
  onRetry?(ids: readonly string[]): void;
  onReply(message: ChatDisplayMessage): void;
  onCopy(text: string): void;
  onReact?(message: ChatDisplayMessage, emoji: string): void;
  onMessageActions?(message: ChatDisplayMessage): void;
};

function OrdinaryLedgerMessage(props: OrdinaryInputs) {
  const noop = () => undefined;
  return (
    <OrdinaryRow
      message={props.message}
      ctx={{
        continued: props.continued, firstBylineOfDay: props.firstBylineOfDay, deliveryFailed: props.deliveryFailed,
        desktopLayout: props.desktopLayout, sendState: props.sendState, sendFailureIds: props.sendFailureIds,
        participantsHydrated: props.participantsHydrated, personName: props.personName,
        referencedMessage: props.referencedTarget ? props.message : undefined,
      }}
      env={{
        room: {
          cacheViewerPubkey: props.viewerPubkey, isReadOnlyDirectMessage: false, channelReferenceIndex: props.channelIndex,
          decodedId: undefined, outbox: { retry: props.onRetry ?? noop }, handleOpenProfile: noop,
          handleCopyLedgerMessage: props.onCopy, isDirectMessage: true, isArchived: false, viewerIsAgent: false, isCorner: false,
        },
        win: {
          participantsHydrated: props.participantsHydrated, personProfileByPubkey: new Map(),
          agentByPubkey: new Map(props.agent ? [[props.agent.pubkey, props.agent]] : []), roomParticipants: props.participantHandles,
          handleOpenMessageSource: noop, dismissComposerKeyboard: undefined,
        },
        ex: {
          replyTargetForMessage: () => props.referencedTarget, beginReply: props.onReply, openMessageActions: props.onMessageActions,
          handleReactToMessage: props.onReact ?? noop, handleReportMessage: noop,
          rowActions: { beginForward: noop, handleOpenChannelReference: noop, handleOpenMention: noop },
        },
      } as never}
    />
  );
}

function ordinaryProps(): OrdinaryInputs {
  vi.mocked(NewMessageMaterialize).mockImplementation(({ children }: any) => children);
  vi.mocked(splitViewerContext).mockImplementation(text => ({ body: text }));
  return {
    message: { id: 'pending', text: 'Please check the market', isUser: true, pubkey: VIEWER, timestamp: 1 },
    viewerPubkey: VIEWER, personName: 'Kai', participantsHydrated: true,
    continued: true, firstBylineOfDay: false, participantHandles: [], channelIndex: { rooms: [], corners: [] },
    deliveryFailed: false, onReply() {}, onCopy() {},
  };
}

it('puts a thread proposal on the prose column with the agent face in the speaker gutter', () => {
  const props = ordinaryProps();
  const row: ChatDisplayMessage = { ...props.message, id: 'proposal', isUser: false, isAgentAuthor: true,
    pubkey: choice.agent.pubkey, text: 'Proposed corner: cards-text-column — Put transcript cards on the text column' };
  for (const continued of [false, true]) {
    vi.mocked(AgentCardLine).mockClear();
    act(() => { renderer = create(<OrdinaryLedgerMessage {...props} continued={continued} message={row} />); });
    const line = vi.mocked(AgentCardLine).mock.calls.at(-1)?.[0] as any;
    expect(line.gutter).toBe(true);
    expect(line.continued).toBe(continued);
    expect(Boolean(line.sender?.mark)).toBe(!continued);
    const card = renderer.root.findByType('TranscriptCard').props;
    expect(card.testID).toBe('corner-proposal-proposal');
    expect(card.identity).toBeUndefined();
  }
});

it.each([
  { text: '', prefix: '' },
  { text: choice.prompt, prefix: '' },
  { text: 'Supporting details: https://example.invalid/launch', prefix: 'Supporting details: https://example.invalid/launch\n\n' },
])('renders the ask and supporting text once with ordinary message actions ($text)', ({ text, prefix }) => {
  const props = ordinaryProps();
  const row: ChatDisplayMessage = { ...props.message, isUser: false,
    pubkey: choice.agent.pubkey, authorIdentity: choice.agent, presentation: 'card', choice,
    text, reference: { channelId: 'room', eventId: 'ask', rootId: 'ask' },
    reactions: [{ emoji: '👍', count: 1, reacted: false, members: [] }],
  };
  const onCopy = vi.fn(), onReply = vi.fn(), onReact = vi.fn(), onMessageActions = vi.fn();
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} message={row}
    onCopy={onCopy} onReply={onReply} onReact={onReact} onMessageActions={onMessageActions} />); });
  expect(renderer.root.findAllByType('TranscriptCard')).toHaveLength(0);
  expect(vi.mocked(LedgerEntry).mock.calls.at(-1)?.[0].bodyText).toBe(prefix + choice.prompt);
  const swipe = renderer.root.findByType(SwipeToReply).props;
  expect(vi.mocked(ReanimatedSwipeable).mock.calls).toHaveLength(1);
  act(() => {
    swipe.onLongPress();
    swipe.onReply();
    swipe.onActions();
    swipe.onReact('👍');
  });
  expect(onCopy).toHaveBeenCalledWith(prefix + choice.prompt);
  expect(onReply).toHaveBeenCalledWith(row);
  expect(onMessageActions).toHaveBeenCalledWith(row);
  expect(onReact).toHaveBeenCalledWith(row, '👍');
  expect(renderer.root.findAllByProps({ testID: `reaction-chips-${row.id}` }).length).toBeGreaterThan(0);
});

it('SEND-PENDING greys only pending text, then restores committed text without a glyph or status line', () => {
  const props = ordinaryProps();
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} sendState={{ kind: 'sending', text: 'Sending' }} />); });
  expect(vi.mocked(LedgerSteer).mock.calls.at(-1)?.[0].pending).toBe(true);
  expect(TurnSettledLine).not.toHaveBeenCalled();
  act(() => renderer.update(<OrdinaryLedgerMessage {...props} />));
  expect(vi.mocked(LedgerSteer).mock.calls.at(-1)?.[0].pending).toBe(false);
  expect(TurnSettledLine).not.toHaveBeenCalled();
});

it.each([
  { kind: 'offline' as const, text: 'Not sent' },
  { kind: 'refused' as const, text: 'Not sent: Room access denied', reason: 'Room access denied' },
])('SEND-FAILED puts $text under the message with one Retry action', sendState => {
  const props = ordinaryProps(), retry = vi.fn();
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} sendState={sendState} sendFailureIds={['pending']} onRetry={retry} />); });
  const line = vi.mocked(TurnSettledLine).mock.calls.at(-1)![0];
  expect(line).toMatchObject({ line: sendState.text, inset: false, multiline: true, action: { label: 'Retry' } });
  line.action!.onPress(); expect(retry).toHaveBeenCalledWith(['pending']);
  expect(vi.mocked(LedgerSteer).mock.calls.at(-1)?.[0].pending).toBe(true);
});

it('SEND-GROUP emits only the last failure line and retries the exact consecutive group', () => {
  const props = ordinaryProps(), retry = vi.fn(), sendState = { kind: 'offline' as const, text: 'Not sent' };
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} sendState={sendState} onRetry={retry} />); });
  expect(TurnSettledLine).not.toHaveBeenCalled();
  act(() => renderer.update(<OrdinaryLedgerMessage {...props} sendState={sendState} sendFailureIds={['a', 'b', 'pending']} onRetry={retry} />));
  const line = vi.mocked(TurnSettledLine).mock.calls.at(-1)![0];
  expect(line.line).toBe('3 not sent'); expect(line.action!.label).toBe('Retry all');
  line.action!.onPress(); expect(retry).toHaveBeenCalledWith(['a', 'b', 'pending']);
});

it('SEND-ACTIONS keeps tap and long press on the existing message-actions path', () => {
  const props = ordinaryProps(), actions = vi.fn();
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} sendState={{ kind: 'offline', text: 'Not sent' }} onMessageActions={actions} />); });
  const target = renderer.root.findByProps({ testID: 'copy-message-pending' });
  act(() => target.props.onPress()); act(() => target.props.onLongPress());
  expect(actions).toHaveBeenCalledTimes(2); expect(actions).toHaveBeenCalledWith(props.message);
});

// Reproduction the owner reported: the same posted file grew and shrank between
// the artifact card and the file pill because the shape read an optional server
// decoration. The file's own data decides the shape, so both reads agree.
const postedFile: AttachmentReference = {
  url: '/v1/media/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'shot.png',
  mimeType: 'image/png',
  size: 1024,
};

// The row builds the attachment elements once and hands the same array to
// whichever frame paints the message, so the element type is the shape.
function postedAttachmentElement(): any {
  const steer = vi.mocked(LedgerSteer).mock.calls.at(-1)?.[0] as any;
  const entry = vi.mocked(LedgerEntry).mock.calls.at(-1)?.[0] as any;
  const attachments = (steer ?? entry)?.attachments;
  return Array.isArray(attachments) ? attachments[0] : undefined;
}

it('ONE-SHAPE renders the artifact card for a posted file with or without server decoration', () => {
  const props = ordinaryProps();
  const decorated: AttachmentReference = { ...postedFile, kind: 'artifact', title: 'Mock', author: 'ruby' };
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} message={{ ...props.message, attachments: [decorated] }} />); });
  expect(postedAttachmentElement()?.type).toBe(ArtifactCard);
  act(() => renderer.update(<OrdinaryLedgerMessage {...props} message={{ ...props.message, attachments: [postedFile] }} />));
  expect(postedAttachmentElement()?.type).toBe(ArtifactCard);
  act(() => renderer.update(<OrdinaryLedgerMessage {...props} message={{ ...props.message, attachmentUploadPending: true, attachments: [postedFile] }} />));
  expect(postedAttachmentElement()?.type).toBe(ArtifactCard);
  expect(postedAttachmentElement()?.props.visible).toBe(false);
});

it.each([false, true])('QUOTE-CLAMP: the original stays within one line while the full reply body reaches the ledger (desktop=%s)', desktopLayout => {
  const props = ordinaryProps();
  const original = Array.from({ length: 8 }, (_, i) => `Original paragraph ${i + 1}. ${'Long quoted text. '.repeat(20)}`).join('\n\n');
  const reply = Array.from({ length: 8 }, (_, i) => `Reply paragraph ${i + 1}. ${'Full reply text. '.repeat(20)}`).join('\n\n');
  vi.mocked(LedgerSteer).mockImplementation((ledger: any) => React.createElement('LedgerSteer', ledger, ledger.replyReference));
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} desktopLayout={desktopLayout}
    message={{ ...props.message, text: reply, replyToId: 'original' }}
    referencedTarget={{ messageId: 'original', authorName: 'Ruby', isAgent: true, preview: original }} />); });
  const quote = renderer.root.findByType('Text');
  expect(quote.props.numberOfLines).toBe(1);
  expect(quote.props.children).toContain(original);
  expect(renderer.root.findByType('LedgerSteer').props.bodyText).toBe(reply);
});


it('R1: a reply whose original is not loaded quotes the server preview, not "Message not loaded"', () => {
  const row: ChatDisplayMessage = {
    id: 'reply', text: 'Ship it', timestamp: 1, isUser: false, replyToId: 'original',
    replyPreview: { author: { pubkey: 'b'.repeat(64), kind: 'agent', name: 'Sample Agent', handle: 'sample.agent' }, text: 'Deploy plan ready' },
  };
  ordinaryProps();
  vi.mocked(LedgerEntry).mockImplementation((ledger: any) => React.createElement('LedgerEntry', ledger, ledger.replyReference));
  function Fixture() {
    const args = {
      viewerIsAgent: false, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
      decodedId: 'room', cacheViewerPubkey: VIEWER, rowActions: {}, desktopExperience: true, isCorner: true, isDirectMessage: false, isArchived: false, isDesktop: true,
      bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
      outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(),
      visibleMessageById: new Map([[row.id, row]]), visibleMessages: [row],
    };
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return render({ item: row });
  }
  act(() => { renderer = create(<Fixture />); });
  const quote = renderer.root.findByType('Text').props.children.flat().join('');
  expect(quote).toContain('Sample Agent');
  expect(quote).toContain('Deploy plan ready');
  expect(quote).not.toContain('Message not loaded');
});


it('removes desktop New thread when an ordinary message Room is archived', () => {
  const row: ChatDisplayMessage = { id: 'message', text: 'Start here', timestamp: 1, isUser: false };
  const forward = vi.fn();
  function Fixture({ archived }: { archived: boolean }) {
    const args = {
      viewerIsAgent: false, personProfileByPubkey: new Map(), agentProfileModelByPubkey: new Map(), agentByPubkey: new Map(), roomParticipants: [],
      decodedId: 'room', cacheViewerPubkey: VIEWER, rowActions: { handleForwardToNewCorner: forward },
      desktopExperience: true, isCorner: true, isDirectMessage: false, isArchived: archived, isDesktop: true,
      bylineOpeners: new Set(), hintMessageIds: new Set(), failedOutboxIds: new Set(),
      outbox: { states: new Map(), retry: vi.fn() }, answerByMessageId: new Map(), visibleMessages: [row],
    };
    const {
    renderItem: render,
  } = useTestTranscriptRenderer(args);
    return render({ item: row });
  }
  act(() => { renderer = create(<Fixture archived={false} />); });
  act(() => renderer.root.findByProps({ testID: 'thread-button-message' }).props.onPress());
  expect(forward).toHaveBeenCalledWith(row);
  act(() => { renderer.update(<Fixture archived />); });
  expect(renderer.root.findAllByProps({ testID: 'thread-button-message' })).toHaveLength(0);
  act(() => { renderer.update(<Fixture archived={false} />); });
  act(() => renderer.root.findByProps({ testID: 'thread-button-message' }).props.onPress());
  expect(forward).toHaveBeenCalledTimes(2);
});

it('single-turn-progress-1: omits the alive ring on settled and live agent transcript avatars', () => {
  const props = ordinaryProps();
  const agent = { pubkey: choice.agent.pubkey, displayName: 'Crayon', face: 'fox' };
  const settled: ChatDisplayMessage = {
    ...props.message, id: 'settled-agent', text: 'Earlier reply', isUser: false,
    isAgentAuthor: true, pubkey: agent.pubkey, authorIdentity: choice.agent,
  };
  const live: ChatDisplayMessage = {
    ...settled, id: 'live-agent', text: '', isAgentActivity: true, isAgentLiveTurn: true,
    activity: [], agentMessageDraft: 'Working...',
  };
  vi.mocked(LedgerEntry).mockClear();
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} continued={false} agent={agent} message={settled} />); });
  const settledMark = vi.mocked(LedgerEntry).mock.calls.at(-1)?.[0].byline?.mark as Record<string, unknown> | undefined;
  expect(settledMark).toMatchObject({ seed: agent.pubkey, kind: 'agent', face: 'fox' });
  expect(settledMark).not.toHaveProperty('alive');

  vi.mocked(ActivityTimeline).mockClear();
  act(() => { renderer = create(<OrdinaryLedgerMessage {...props} continued={false} agent={agent} message={live} />); });
  const liveMark = vi.mocked(ActivityTimeline).mock.calls.at(-1)?.[0].mark as Record<string, unknown> | undefined;
  expect(liveMark).toMatchObject({ seed: agent.pubkey, kind: 'agent', face: 'fox' });
  expect(liveMark).not.toHaveProperty('alive');
});

it.each([['opening a run', false, 'identity'], ['continuing a run', true, 'identity'], ['systemEvent.subject', false, 'systemEvent'], ['unattributed', false, 'none']] as const)(
  'SB-MARGIN-1: wraps shared browser cards in AgentCardLine gutter (%s)', (_name, continued, author) => {
    const agent = { pubkey: 'b'.repeat(64), displayName: 'Jellybean', face: 'cat', handle: 'jellybean' };
    const row: ChatDisplayMessage = {
      id: 'e'.repeat(64), text: '@jellybean shared a live browser', isUser: false, timestamp: 1793700000, presentation: 'card',
      computerSession: { id: 'a'.repeat(43), title: 'Beeline AppImage GitHub sign-in', status: 'ended', url: `https://server.usebeeline.app/s/${'a'.repeat(43)}/` },
      ...(author === 'identity' ? { authorIdentity: { pubkey: agent.pubkey, kind: 'agent', name: agent.displayName, handle: agent.handle, face: agent.face } }
        : author === 'systemEvent' ? { systemEvent: { subject: { kind: 'agent', id: agent.pubkey, name: agent.displayName }, verb: 'shared' } } : {}),
    };
    const Fixture = () => useTestTranscriptRenderer({ agentByPubkey: new Map([[agent.pubkey, agent]]), decodedId: syntheticImageChoice.room_id, cacheViewerPubkey: VIEWER, continuedAttributionIds: continued ? new Set([row.id]) : new Set(), visibleMessages: [row] }).renderItem({ item: row });
    vi.mocked(AgentCardLine).mockClear();
    act(() => { renderer = create(<Fixture />); });
    const line = vi.mocked(AgentCardLine).mock.calls.at(-1)?.[0] as any;
    expect(line).toMatchObject({ gutter: true, continued });
    expect(line.sender).toEqual(author === 'none' ? undefined : expect.objectContaining({ name: 'Jellybean', mark: expect.objectContaining({ kind: 'agent', seed: agent.pubkey, face: 'cat' }) }));
  });
