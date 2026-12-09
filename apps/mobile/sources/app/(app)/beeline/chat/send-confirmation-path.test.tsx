import React, { useRef, useState } from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
vi.mock('./chat-surface-values', () => ({ NO_SELECTED_MENTIONS: new Map(), COMPOSER_MIN_HEIGHT: 26 }));
vi.mock('react-native', () => ({ TextInput: 'input', Platform: { OS: 'web' }, AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(), notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: vi.fn() }));
vi.mock('@/buzz/room-store', () => ({ roomMessageRecord: vi.fn() }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));
vi.mock('expo-router', () => ({ useFocusEffect: () => undefined }));
// Screens take useFocusEffect from React Navigation; this file's mock above stays its focus wiring.
vi.mock('@react-navigation/native', async () => ({ useFocusEffect: (await import('expo-router')).useFocusEffect }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn(), peekBuzzViewerContext: () => null }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/buzz/viewer-conversation', () => ({ publishViewerConversation: vi.fn(), removeViewerConversation: vi.fn() }));
vi.mock('@/buzz/host-scheduler', () => ({ yieldToNextPaint: async () => undefined }));
import { sendChatMessage, type SendChatMessageInput } from './chat-send';
import { useSendConfirmationState } from './send-confirmation';
import { selectComposerAckPresentation } from '@/buzz/room-indicators';

it.each([
  [false, 'none', false],
  [false, 'resolved', false],
  [false, 'unresolved', false],
  [true, 'none', false],
  [true, 'resolved', false],
  [true, 'none', true],
  [true, 'resolved', true],
] as const)('ONE-SHAPE / SEND-CONFIRM-1 shows one optimistic row and restores the draft on failure (attachment=%s, reply=%s, ready=%s)', async (withAttachment, reply, ready) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let accept!: (result: object) => void;
  const receipt = new Promise<object>(resolve => { accept = resolve; });
  const event = { id: 'signed-message', created_at: 100 };
  let releaseUpload!: (files: object[]) => void;
  const uploaded = new Promise<object[]>(resolve => { releaseUpload = resolve; });
  const picked = { uri: 'file:///shot.png', name: 'shot.png', mimeType: 'image/png', size: 68, source: 'photo' };
  const attachment = { url: '/v1/media/11111111-1111-4111-8111-111111111111', name: picked.name, mimeType: picked.mimeType, size: picked.size };
  const uploader = { state: () => ready ? 'uploaded' : 'uploading', hold: () => () => undefined, uploadAll: vi.fn(() => ready ? Promise.resolve([attachment]) : uploaded) };
  const compose = vi.fn(() => event);
  const transport = { composeMessage: compose, composeReplyMessage: compose };
  // The outbox publishes each queued row to the transcript, as the room subscription does.
  const showOutboxRow = { current: (_row: ChatDisplayMessage) => undefined as void };
  const queued = new Set<string>();
  const outbox = {
    enqueueAndSend: vi.fn((queuedEvent: { id: string }, row: { id: string; text: string; attachments?: unknown[] }) => {
      queued.add(queuedEvent.id);
      showOutboxRow.current({ id: row.id, text: row.text, ...(row.attachments ? { attachments: row.attachments } : {}) } as ChatDisplayMessage);
      return receipt;
    }),
    get: (id: string) => queued.has(id),
  };
  const added: string[] = [];
  let inputRef!: React.RefObject<string>;
  let send!: () => ReturnType<typeof sendChatMessage>;
  const agentPubkey = 'a'.repeat(64);
  const text = reply === 'unresolved' ? '@captain Hello agent' : 'Hello agent';
  const draft = { value: text, set: (value: string) => { draft.value = value; },
    captureMessage: () => () => { draft.value = ''; return true; } };
  const no = () => undefined;
  const sendingWrites = vi.fn();
  const reference = { channelId: 'room', eventId: 'parent', rootId: 'parent' };
  const replyTarget = reply === 'none' ? null : {
    messageId: 'parent', authorName: 'Captain', preview: 'Original message',
    ...(reply === 'resolved' ? { isAgent: false, reference }
      : { isAgent: true, authorHandle: 'captain', authorPubkey: agentPubkey }),
  };
  function Harness() {
    const confirmation = useSendConfirmationState();
    const [sending, setSending] = useState(false);
    const [messages, setMessages] = useState<ChatDisplayMessage[]>([]);
    const addMessages = (rows: ChatDisplayMessage[]) => {
      added.push(...rows.map(row => row.id));
      setMessages(current => [...current.filter(message => !rows.some(row => row.id === message.id)), ...rows]);
    };
    showOutboxRow.current = row => addMessages([row]);
    const inFlight = useRef(false);
    const input = useRef(draft.value);
    inputRef = input;
    const args = {
      composerDraft: draft,
      inputTextRef: input,
      replyTarget: replyTarget,
      pendingAttachmentsRef: { current: withAttachment ? [picked] : [] },
      sendInFlightRef: inFlight,
      isArchived: false,
      roomParticipants: [],
      selectedMentionsRef: { current: new Map() },
      captureUntaggedSend: () => no,
      selectedAgentMentionsRef: { current: new Map() },
      roomAgents: [],
      isCorner: true,
      outbox: { current: () => outbox },
      desktopTranscript: true,
      setReceivedSteer: confirmation.setReceivedSteer,
      setPendingAck: confirmation.setPendingAck,
      setSending: (next: boolean) => { sendingWrites(next); setSending(next); },
      desktopExperience: true,
      roomSurface: null,
      userPubkey: 'viewer',
      sendPreview: { remove: no },
      scrollController: { request: no },
      landAtOwnSend: no,
      addMessages,
      isDirectMessage: true,
      roomRepository: null,
      roomRepositoryResolved: false,
      roomRepoAccessIssue: null,
      setCornerOpenRepoPrompt: no,
      activeCommunityId: null,
      roomRepoCandidates: [],
      transport: transport,
      githubScope: null,
      setSessionTransport: no,
      removeOptimistic: (id: string) => setMessages(current => current.filter(message => message.id !== id)),
      attachmentUploader: uploader,
      decodedId: 'room',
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
      isFocused: () => false,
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
    const ack = selectComposerAckPresentation({ isCorner: true, now: Date.now(),
      ...(confirmation.pendingAck ? { pendingAckSentAt: confirmation.pendingAck.sentAt,
        externalHandles: confirmation.pendingAck.externalHandles } : {}) });
    return <output data-sending={sending}>
      {messages.map(message => <p key={message.id} data-message={message}>{message.text}</p>)}
      <span>{ack?.label ?? ''}</span>
    </output>;
  }
  let tree!: ReturnType<typeof create>;
  try {
    act(() => { tree = create(<Harness />); });
    let pending!: ReturnType<typeof send>;
    const uploading = withAttachment && !ready;
    await act(async () => {
      pending = send();
      if (!withAttachment) expect(outbox.enqueueAndSend).toHaveBeenCalledOnce();
      if (reply === 'unresolved') {
        expect(compose).toHaveBeenCalledExactlyOnceWith(
          { sessionId: 'room', text, attachments: [] },
          { mentionAgent: agentPubkey },
        );
        expect(outbox.enqueueAndSend.mock.calls[0]?.[1]).not.toHaveProperty('reply');
      }
      if (!withAttachment || uploading) expect(inputRef.current).toBe('');
    });
    expect(tree.root.findByType('p').props.children).toBe(text);
    expect(inputRef.current).toBe('');
    expect(sendingWrites).toHaveBeenCalledWith(true);
    expect(tree.root.findByType('span').props.children).toBe('sending…');
    if (uploading) {
      expect(outbox.enqueueAndSend).not.toHaveBeenCalled();
      expect(transport.composeMessage).not.toHaveBeenCalled();
      expect(tree.root.findByType('p').props['data-message']).toMatchObject({
        attachmentUploadPending: true, attachments: [{ url: picked.uri, name: picked.name }],
      });
      await act(async () => { releaseUpload([attachment]); });
      expect(tree.root.findAllByType('p')).toHaveLength(1);
      expect(tree.root.findByType('p').props['data-message'].attachments).toEqual([attachment]);
      expect(tree.root.findByType('p').props['data-message'].attachmentUploadPending).toBeUndefined();
    }
    expect(outbox.enqueueAndSend).toHaveBeenCalledOnce();
    // The outbox row is the only optimistic copy; a provisional row exists only during upload.
    expect(tree.root.findAllByType('p')).toHaveLength(1);
    expect(tree.root.findByType('p').props['data-message'].id).toBe('signed-message');
    expect(added.filter(id => id.startsWith('pending:'))).toHaveLength(uploading ? 1 : 0);
    if (reply === 'resolved') expect(outbox.enqueueAndSend.mock.calls[0]?.[1]).toMatchObject({ reply: reference });
    await act(async () => { accept({ externalAgentHandles: ['atlas'] }); await pending; });
    expect(tree.root.findByType('span').props.children).toBe('Sent to @atlas');
    expect(tree.root.findByType('output').props['data-sending']).toBe(false);
    expect(draft.value).toBe('');
    // A preparation failure leaves no row and keeps the draft in the composer.
    draft.value = 'Keep this draft';
    inputRef.current = draft.value;
    compose.mockImplementationOnce(() => { throw new Error('Message preparation failed'); });
    await act(async () => { expect(await send()).toBe(false); });
    expect(tree.root.findAllByType('p')).toHaveLength(1);
    expect(tree.root.findByType('span').props.children).toBe('');
    expect(draft.value).toBe('Keep this draft');
    expect(inputRef.current).toBe(draft.value);
  } finally { act(() => tree.unmount()); }
});

it('notifies viewer.onPrepared with the signed event id before outbox delivery begins', async () => {
  const order: string[] = [];
  const composeMessage = vi.fn(() => ({ id: 'signed-viewer-msg', created_at: 200 }));
  const outbox = {
    enqueueAndSend: vi.fn(async () => { order.push('enqueue', 'send'); return { externalAgentHandles: ['ruby'] }; }),
    get: () => true,
    state: () => undefined,
  };
  const no = () => undefined;
  const draft = { value: '', set: no, captureMessage: () => () => false };
  const args = {
    composerDraft: draft,
    activeComposerDraftRef: { current: draft },
    composerRef: { current: null },
    inputTextRef: { current: '' },
    composerInputRevisionRef: { current: 0 },
    composerInput: { setComposerInputRevision: no, setComposerHeight: no, setInputSelection: no },
    selectedAgentMentionsRef: { current: new Map() },
    selectedMentionsRef: { current: new Map() },
    sendInFlightRef: { current: false },
    pendingAttachmentsRef: { current: [] },
    attachmentUploader: { state: () => 'uploaded', hold: () => no, uploadAll: vi.fn(async () => []) },
    replyTarget: null,
    replacePendingAttachments: no,
    setReplyTarget: no,
    setSending: no,
    room: {
      acknowledgeReadMark: no, activeCommunityId: null, applyPendingAgentCommands: no,
      applyRoomMessageResult: no, captureUntaggedSend: () => no, decodedId: 'room-1',
      desktopExperience: true, githubScope: null, isArchived: false, isCorner: false,
      isDirectMessage: false, isFocused: () => true, outbox: { current: () => outbox },
      roomRepoAccessIssue: null, roomRepoCandidates: [], roomRepository: null,
      roomRepositoryResolved: false, roomSurface: null, setCornerOpenRepoPrompt: no,
      setSessionTransport: no, transport: { composeMessage }, userPubkey: 'viewer',
    },
    win: {
      activeAgentTurn: null, addMessages: no, landAtOwnSend: no, removeOptimistic: no,
      roomAgents: [], roomParticipants: [], setPendingAck: no, setReceivedSteer: no,
    },
  };
  const prepared: string[] = [];
  const ok = await sendChatMessage(args as unknown as SendChatMessageInput, {
    text: 'Check this chart',
    viewer: {
      context: 'Viewing artifact: Grunt architecture map v1',
      agentHandle: 'ruby',
      onPrepared: (id) => { prepared.push(id); order.push('onPrepared'); },
    },
  });
  expect(ok).toBe(true);
  expect(prepared).toEqual(['signed-viewer-msg']);
  expect(order).toEqual(['onPrepared', 'enqueue', 'send']);
  expect(composeMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      text: '@ruby Check this chart\n\n[Viewing artifact: Grunt architecture map v1]',
    }),
    undefined,
  );
});
