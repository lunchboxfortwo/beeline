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
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn(), peekBuzzViewerContext: () => null }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({
  MonolithRigTransport: class {
    composeMessage() { return { id: 'warm-viewer-message', created_at: 100 }; }
  },
}));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
const attempt = vi.hoisted(() => ({ draft: '', bound: null as null | (() => void), wait: null as null | ((id: string) => void) }));
vi.mock('@/buzz/pending-corner-attempt', () => ({
  parsePendingCornerAttemptId: (id?: string) => (id?.startsWith('pending-thread:') ? 'attempt' : undefined),
  getPendingCornerAttempt: () => ({ draft: attempt.draft }),
  holdPendingCornerDraft: () => () => undefined,
  setPendingCornerAttemptDraft: (_id: string, draft: string) => { attempt.draft = draft; },
  waitForPendingCornerAttempt: () => new Promise<string>((resolve) => { attempt.wait = resolve; }),
}));
vi.mock('@/buzz/viewer-conversation', () => ({
  publishViewerConversation: vi.fn(),
  removeViewerConversation: vi.fn(),
}));

import { sendChatMessage, type SendChatMessageInput } from './chat-send';
import { useSendConfirmationState } from './send-confirmation';
import { loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { resetClientState } from '@/sync/client-reset';
import type { MessageShortcut } from './chat-surface-values';

describe('useChatComposerSend zero-stall immediate dispatch', () => {
  it('signs, then persists the outbox row before network send, with no provisional row', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const events: string[] = [];
    const transport = {
      composeMessage: vi.fn(() => {
        events.push('compose');
        return { id: 'signed-fast-1', created_at: 100 };
      }),
      composeReplyMessage: vi.fn(),
    };
    let resolveSend!: (value: object) => void;
    const outbox = {
      enqueueAndSend: vi.fn(() => {
        events.push('outbox.enqueue');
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

type Draft = { key?: string; value: string; extras: object; set(value: string): void; captureMessage(): () => boolean };
function textDraft(value: string, room?: string): Draft {
  const draft: Draft = {
    ...(room ? { key: `beeline.text-draft.v1:viewer:${encodeURIComponent(`composer:${room}`)}` } : {}),
    value,
    extras: {},
    set: (next) => { draft.value = next; },
    captureMessage: () => () => { draft.value = ''; return true; },
  };
  return draft;
}

function sendInput(draft: Draft, outbox: object, overrides: Record<string, unknown> = {}) {
  const no = () => undefined;
  const input = { current: draft.value };
  const attachments = { current: [] as object[] };
  const args = {
    composerDraft: draft, activeComposerDraftRef: { current: draft }, inputTextRef: input,
    composerRef: { current: null }, composerInputRevisionRef: { current: 0 },
    setComposerInputRevision: no, setComposerHeight: no, setInputSelection: no,
    selectedAgentMentionsRef: { current: new Map() }, selectedMentionsRef: { current: new Map() },
    sendInFlightRef: { current: false }, pendingAttachmentsRef: { current: [] },
    attachmentUploader: { state: () => 'uploaded', hold: () => no, uploadAll: vi.fn(async () => []) },
    replyTarget: null,
    replacePendingAttachments: (update: (current: object[]) => object[]) => { attachments.current = update(attachments.current); },
    setReplyTarget: no, setSending: no,
    acknowledgeReadMark: no, activeCommunityId: null, applyPendingAgentCommands: no, applyRoomMessageResult: no,
    captureUntaggedSend: () => no, decodedId: 'room', desktopExperience: false, githubScope: null,
    isArchived: false, isCorner: false, isDirectMessage: true, isFocused: () => false,
    outbox: { current: () => outbox }, roomRepoAccessIssue: null, roomRepoCandidates: [],
    roomRepository: null, roomRepositoryResolved: false, roomSurface: null, setCornerOpenRepoPrompt: no,
    setSessionTransport: no, transport: { composeMessage: () => ({ id: 'signed', created_at: 1 }) },
    userPubkey: 'viewer', activeAgentTurn: null, addMessages: vi.fn(), landAtOwnSend: no,
    removeOptimistic: no, roomAgents: [], roomParticipants: [], setPendingAck: no, setReceivedSteer: no,
    ...overrides,
  };
  const send = (shortcut?: MessageShortcut) =>
    sendChatMessage({ ...args, room: args, win: args, composerInput: args } as unknown as SendChatMessageInput, shortcut);
  return { send, input, attachments, args };
}

describe('send without a server receipt', () => {
  it('discards a browser screenshot captured after an account change', async () => {
    let captured!: (image: string) => void;
    const capture = new Promise<string>(resolve => { captured = resolve; });
    const uploadMedia = vi.fn(async () => ({ url: '/v1/media/file', size: 1 }));
    const enqueueAndSend = vi.fn();
    const view = sendInput(textDraft(''), { enqueueAndSend }, { transport: { uploadMedia } });
    const pending = view.send({
      text: 'Look at this',
      viewer: { context: 'Viewing browser: Checkout', captureScreen: () => capture },
    });
    resetClientState();
    captured('YQ==');
    await pending;
    expect(uploadMedia).not.toHaveBeenCalled();
    expect(enqueueAndSend).not.toHaveBeenCalled();
  });

  it('uses the visible Room identity even before the Room transport attaches', async () => {
    const draft = textDraft('While opening the Room');
    const enqueueAndSend = vi.fn(async () => ({ messageId: 'warm-viewer-message' }));
    const view = sendInput(draft, { enqueueAndSend }, { transport: null });
    vi.mocked(loadBuzzIdentity).mockClear();
    expect(await view.send()).toBe(true);
    expect(loadBuzzIdentity).not.toHaveBeenCalled();
    expect(enqueueAndSend).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'warm-viewer-message' }),
      expect.objectContaining({ text: 'While opening the Room' }),
      undefined,
    );
  });

  it('submits the next draft while the first message still awaits its receipt', async () => {
    const draft = textDraft('First message');
    let accept!: (value: { messageId: string }) => void;
    const transport = {
      composeMessage: vi.fn()
        .mockImplementationOnce(() => ({ id: 'first', created_at: 1 }))
        .mockImplementationOnce(() => ({ id: 'second', created_at: 2 })),
    };
    const send = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { accept = resolve; }))
      .mockResolvedValueOnce({ messageId: 'second' });
    const view = sendInput(draft, { enqueueAndSend: (event: { id: string }) => send(event.id), get: () => undefined }, { transport });
    const first = view.send();
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('first'));
    draft.set('Second message');
    view.input.current = draft.value;
    try {
      expect(await view.send()).toBe(true);
      expect(send).toHaveBeenCalledWith('second');
    } finally {
      accept({ messageId: 'first' });
      await first;
    }
  });

  const file = { uri: 'file:///photo.png', name: 'photo.png', mimeType: 'image/png', size: 1 };
  it.each([
    ['refused', 'text', 'My message\nTyped since'],
    ['refused', 'attachment', 'My message\nTyped since'],
    ['waiting to retry', 'text', 'Typed since'],
    ['waiting to retry', 'attachment', 'Typed since'],
  ] as const)('%s %s send', async (outcome, kind, expectedDraft) => {
    const draft = textDraft('My message');
    const refused = outcome === 'refused';
    const state = refused
      ? { kind: 'refused', text: 'Not sent: Room access denied', reason: 'Room access denied' }
      : { kind: 'offline', text: 'Not sent' };
    let view!: ReturnType<typeof sendInput>;
    const outbox = {
      // The person types again; then the outbox marks the row Not sent and answers with no receipt.
      enqueueAndSend: vi.fn(async () => {
        await Promise.resolve();
        draft.set('Typed since');
        view.input.current = draft.value;
        return undefined;
      }),
      get: () => ({ event: { id: 'signed' } }),
      state: () => state,
    };
    view = sendInput(draft, outbox, kind === 'attachment' ? { pendingAttachmentsRef: { current: [file] } } : {});
    if (kind === 'attachment') view.attachments.current = [file];
    const result = await view.send();
    expect(result).toBe(!refused);
    // A refused message returns ahead of anything typed since; a waiting one stays on its row only.
    expect(draft.value).toBe(expectedDraft);
    expect(view.input.current).toBe(expectedDraft);
    expect(view.attachments.current).toEqual(kind === 'attachment' && refused ? [file] : []);
  });
});

describe('first send in a thread still being created', () => {
  /** A pending thread's draft: sending consumes the sent prefix once, and the record follows it. */
  function pendingDraft(value: string): Draft {
    const draft = textDraft(value);
    draft.set = (next) => { draft.value = next; attempt.draft = next; };
    draft.captureMessage = () => {
      const sent = draft.value;
      return () => {
        if (!draft.value.startsWith(sent)) return false;
        draft.set(draft.value.slice(sent.length));
        return true;
      };
    };
    return draft;
  }
  function outboxAnswering(state?: object) {
    return {
      enqueueAndSend: vi.fn(async () => (state ? undefined : { message: { id: 'signed' } })),
      get: () => (state ? { event: { id: 'signed' } } : undefined),
      state: () => state,
    };
  }
  const refused = { kind: 'refused', text: 'Not sent: Room access denied', reason: 'Room access denied' };

  it.each([
    ['delivered', undefined, 'and more'],
    ['refused', refused, 'First message\nand more'],
  ] as const)('the thread that opened while signing: %s', async (_case, state, expected) => {
    const pending = pendingDraft('First message');
    const view = sendInput(pending, outboxAnswering(state), { decodedId: 'pending-thread:attempt' });
    const sending = view.send();
    await Promise.resolve();
    expect(view.args.addMessages).toHaveBeenCalledWith([expect.objectContaining({ text: 'First message' })]);
    // The thread binds: its composer inherits the pending draft, and the person keeps typing.
    pending.set('and more');
    const threadDraft = textDraft(pending.value, 'thread-1');
    (view.args.activeComposerDraftRef as { current: Draft }).current = threadDraft;
    view.input.current = threadDraft.value;
    attempt.wait!('thread-1');
    expect(await sending).toBe(!state);
    // Sent text leaves once; a refused message returns ahead of the newer typing.
    expect(threadDraft.value).toBe(expected);
    expect(view.input.current).toBe(expected);
    expect(attempt.draft).toBe(expected);
  });

  it.each(['before', 'after'] as const)(
    'typing that repeats the sent text survives when the thread binds %s the send clears',
    async (when) => {
      const pending = pendingDraft('First message');
      const view = sendInput(pending, outboxAnswering(), { decodedId: 'pending-thread:attempt' });
      const sending = view.send();
      await Promise.resolve();
      pending.set('First message again');
      if (when === 'before') {
        const threadDraft = textDraft(pending.value, 'thread-1');
        (view.args.activeComposerDraftRef as { current: Draft }).current = threadDraft;
        attempt.wait!('thread-1');
        await sending;
        expect(threadDraft.value).toBe('First message again');
      } else {
        attempt.wait!('thread-1');
        await sending;
        expect(pending.value).toBe('First message again');
      }
      // The thread opens from this record, so it holds the newer text once, intact.
      expect(attempt.draft).toBe('First message again');
    },
  );

  it('a refusal after the thread opened returns the text to it, ahead of newer typing', async () => {
    const pending = pendingDraft('First message');
    let answer!: (result: undefined) => void;
    const outbox = {
      ...outboxAnswering(refused),
      enqueueAndSend: vi.fn(() => new Promise<undefined>((resolve) => { answer = resolve; })),
    };
    const view = sendInput(pending, outbox, { decodedId: 'pending-thread:attempt' });
    const sending = view.send();
    await Promise.resolve();
    attempt.wait!('thread-1');
    await vi.waitFor(() => expect(outbox.enqueueAndSend).toHaveBeenCalled());
    // The composer has cleared; now the thread opens from the record and the person types.
    expect(attempt.draft).toBe('');
    const threadDraft = textDraft('and more', 'thread-1');
    (view.args.activeComposerDraftRef as { current: Draft }).current = threadDraft;
    answer(undefined);
    expect(await sending).toBe(false);
    expect(threadDraft.value).toBe('First message\nand more');
    expect(view.input.current).toBe('First message\nand more');
  });
});
