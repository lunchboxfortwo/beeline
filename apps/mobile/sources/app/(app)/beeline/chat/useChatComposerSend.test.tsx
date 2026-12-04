import { useRef, useState } from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';

vi.mock('./chat-surface-values', () => ({ NO_SELECTED_MENTIONS: new Map(), COMPOSER_MIN_HEIGHT: 26 }));
vi.mock('react-native', () => ({ TextInput: 'input', Platform: { OS: 'ios' }, AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(), notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: vi.fn() }));
vi.mock('@/buzz/room-store', () => ({ roomMessageRecord: vi.fn() }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn() }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/buzz/viewer-conversation', () => ({
  publishViewerConversation: vi.fn(),
  removeViewerConversation: vi.fn(),
}));

import { sendChatMessage, type SendChatMessageInput } from './chat-send';
import { useSendConfirmationState } from './send-confirmation';

describe('useChatComposerSend zero-stall immediate dispatch', () => {
  it('signs, then persists the outbox row before network send, with no provisional row', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const events: string[] = [];
    const transport = {
      composeMessage: vi.fn(async () => {
        events.push('compose');
        return { id: 'signed-fast-1', created_at: 100 };
      }),
      composeReplyMessage: vi.fn(),
    };
    let resolveSend!: (value: object) => void;
    const outbox = {
      enqueue: vi.fn(async () => {
        events.push('outbox.enqueue');
      }),
      send: vi.fn(() => {
        events.push('outbox.send');
        return new Promise<object>((resolve) => {
          resolveSend = resolve;
        });
      }),
      get: () => ({ event: { id: 'signed-fast-1' } }),
    };

    const draft = {
      value: 'Ship immediately',
      set: (value: string) => {
        draft.value = value;
      },
      captureMessage: () => () => {
        draft.value = '';
        return true;
      },
    };
    const no = () => undefined;
    let send!: () => ReturnType<typeof sendChatMessage>;

    function Harness() {
      const confirmation = useSendConfirmationState();
      const [, setSending] = useState(false);
      const inFlight = useRef(false);
      const input = useRef(draft.value);
      const args = {
      composerDraft: draft,
      inputTextRef: input,
      replyTarget: null,
      pendingAttachmentsRef: { current: [] },
      sendInFlightRef: inFlight,
      isArchived: false,
      roomParticipants: [],
      selectedMentionsRef: { current: new Map() },
      captureUntaggedSend: () => no,
      selectedAgentMentionsRef: { current: new Map() },
      roomAgents: [],
      isCorner: true,
      outbox: { current: () => outbox },
      desktopTranscript: false,
      setReceivedSteer: confirmation.setReceivedSteer,
      setPendingAck: confirmation.setPendingAck,
      setSending: setSending,
      desktopExperience: false,
      roomSurface: null,
      userPubkey: 'viewer',
      scrollController: { request: no },
      landAtOwnSend: no,
      addMessages: () => events.push('provisional row'),
      isDirectMessage: false,
      roomRepository: null,
      roomRepositoryResolved: false,
      roomRepoAccessIssue: null,
      setCornerOpenRepoPrompt: no,
      activeCommunityId: null,
      roomRepoCandidates: [],
      transport: transport,
      githubScope: null,
      setSessionTransport: no,
      removeOptimistic: no,
      attachmentUploader: { state: () => undefined, hold: () => () => undefined, uploadAll: vi.fn() },
      decodedId: 'room-1',
      activeComposerDraftRef: { current: draft },
      composerInputRevisionRef: { current: 0 },
      composerRef: { current: null },
      setComposerInputRevision: no,
      setComposerHeight: no,
      setInputSelection: no,
      replacePendingAttachments: no,
      setReplyTarget: no,
      applyRoomMessageResult: no,
      applyPendingAgentCommands: no,
      activeAgentTurn: null,
      acknowledgeReadMark: no,
      isFocused: () => true,
      parentChannelId: undefined,
      cacheViewerPubkey: 'viewer',
      cornerAgentPubkey: undefined,
      agentPresences: {},
      presenceNow: 0,
      agentByPubkey: new Map(),
      replyTargetForMessage: no,
      setCornerProposalAction: no,
    };
      send = () => sendChatMessage({ ...args, room: args, win: args, composerInput: args } as unknown as SendChatMessageInput);
      return null;
    }

    let tree!: ReturnType<typeof create>;
    try {
      act(() => {
        tree = create(<Harness />);
      });
      let pending!: ReturnType<typeof send>;
      await act(async () => {
        pending = send();
      });
      expect(events).toEqual(['compose', 'outbox.enqueue', 'outbox.send']);
      await act(async () => {
        resolveSend({ message: { id: 'signed-fast-1' } as ChatDisplayMessage });
        expect(await pending).toBe(true);
      });
    } finally {
      act(() => tree.unmount());
    }
  });
});

describe('send without a server receipt', () => {
  it.each([
    ['refused', { kind: 'refused', text: 'Not sent: Room access denied', reason: 'Room access denied' }, 'My message\nTyped since'],
    ['waiting to retry', { kind: 'offline', text: 'Not sent' }, 'Typed since'],
  ] as const)('%s', async (_case, state, expectedDraft) => {
    const draft = {
      value: 'My message',
      extras: {},
      set: (value: string) => { draft.value = value; },
      captureMessage: () => () => { draft.value = ''; return true; },
    };
    const input = { current: draft.value };
    const outbox = {
      enqueue: vi.fn(async () => undefined),
      // The outbox marks the row Not sent, then answers with no receipt.
      send: vi.fn(async () => { draft.set('Typed since'); input.current = draft.value; return undefined; }),
      get: () => ({ event: { id: 'signed' } }),
      state: () => state,
    };
    const no = () => undefined;
    const args = {
      composerDraft: draft, activeComposerDraftRef: { current: draft }, inputTextRef: input,
      composerRef: { current: null }, composerInputRevisionRef: { current: 0 },
      setComposerInputRevision: no, setComposerHeight: no, setInputSelection: no,
      selectedAgentMentionsRef: { current: new Map() }, selectedMentionsRef: { current: new Map() },
      sendInFlightRef: { current: false }, pendingAttachmentsRef: { current: [] },
      attachmentUploader: { state: () => undefined, hold: () => no, uploadAll: vi.fn() },
      replyTarget: null, replacePendingAttachments: no, setReplyTarget: no, setSending: no,
      acknowledgeReadMark: no, activeCommunityId: null, applyPendingAgentCommands: no, applyRoomMessageResult: no,
      captureUntaggedSend: () => no, decodedId: 'room', desktopExperience: false, githubScope: null,
      isArchived: false, isCorner: false, isDirectMessage: true, isFocused: () => false,
      outbox: { current: () => outbox }, roomRepoAccessIssue: null, roomRepoCandidates: [],
      roomRepository: null, roomRepositoryResolved: false, roomSurface: null, setCornerOpenRepoPrompt: no,
      setSessionTransport: no, transport: { composeMessage: async () => ({ id: 'signed', created_at: 1 }) },
      userPubkey: 'viewer', activeAgentTurn: null, addMessages: vi.fn(), landAtOwnSend: no,
      removeOptimistic: no, roomAgents: [], roomParticipants: [], setPendingAck: no, setReceivedSteer: no,
    };
    const result = await sendChatMessage({ ...args, room: args, win: args, composerInput: args } as unknown as SendChatMessageInput);
    expect(result).toBe(state.kind !== 'refused');
    // A refused message returns ahead of anything typed since; a waiting one stays on its row only.
    expect(draft.value).toBe(expectedDraft);
    expect(input.current).toBe(expectedDraft);
  });
});
