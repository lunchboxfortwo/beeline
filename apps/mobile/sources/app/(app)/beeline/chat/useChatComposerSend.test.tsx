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

import { sendChatMessage } from './chat-send';
import type { ChatComposerActionState } from './chat-composer-actions';
import { useSendConfirmationState } from './send-confirmation';

describe('useChatComposerSend zero-stall immediate dispatch', () => {
  it('persists outbox before network send without waiting on sendPreview painted frame', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const events: string[] = [];
    const painted = new Promise<void>(() => {
      // Intentionally never resolves: send must NOT block behind await painted.
    });
    const sendPreview = {
      show: vi.fn(() => {
        events.push('preview.show');
        return painted;
      }),
      reconcile: vi.fn(),
      remove: vi.fn(),
    };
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
      setDesktopDeliveryState: no,
      roomSurface: null,
      userPubkey: 'viewer',
      sendPreview: sendPreview,
      scrollController: { request: no },
      landAtOwnSend: no,
      addMessages: no,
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
      reconcileOptimistic: no,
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
      send = () => sendChatMessage({ ...args, room: args, win: args, composerInput: args } as unknown as ChatComposerActionState);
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
      // Even though `painted` never resolved, preview painted, outbox persisted, and network send started!
      expect(events).toEqual(['preview.show', 'compose', 'outbox.enqueue', 'outbox.send']);
      await act(async () => {
        resolveSend({ message: { id: 'signed-fast-1' } as ChatDisplayMessage });
        expect(await pending).toBe(true);
      });
    } finally {
      act(() => tree.unmount());
    }
  });
});
