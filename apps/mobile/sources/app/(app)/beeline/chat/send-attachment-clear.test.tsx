import React, { useEffect, useRef, useState } from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import type { PickedChatAttachment } from '@/buzz/chat-attachment';
import type { MessageReplyTarget } from '@/buzz/message-reply';
vi.mock('./chat-surface-values', () => ({ NO_SELECTED_MENTIONS: new Map(), COMPOSER_MIN_HEIGHT: 26 }));
vi.mock('react-native', () => ({ TextInput: 'input', Platform: { OS: 'web' }, AccessibilityInfo: { announceForAccessibility: vi.fn() } }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn(), notificationAsync: vi.fn(), NotificationFeedbackType: {} }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: vi.fn() }));
vi.mock('@/buzz/room-store', () => ({ roomMessageRecord: vi.fn() }));
vi.mock('@/sync/transport/monolith-operation', () => ({ monolithPhoneOperation: vi.fn(), phoneOperationFailureReason: vi.fn() }));
vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => undefined }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn() }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('@/modal', () => ({ Modal: { alert: vi.fn() } }));
vi.mock('@/buzz/viewer-conversation', () => ({ publishViewerConversation: vi.fn(), removeViewerConversation: vi.fn() }));
vi.mock('@/buzz/host-scheduler', () => ({ yieldToNextPaint: async () => undefined }));
vi.mock('expo-image-manipulator', () => ({ manipulateAsync: vi.fn(), SaveFormat: {} }));
vi.mock('expo-file-system/legacy', () => ({ writeAsStringAsync: vi.fn(), EncodingType: {}, cacheDirectory: '' }));
vi.mock('@/utils/readFileBytes', () => ({ readFileBytes: async () => new Uint8Array([1, 2, 3]) }));
import { sendChatMessage } from './chat-send';
import type { ChatComposerActionState } from './chat-composer-actions';
import { useSendConfirmationState } from './send-confirmation';
import { TextDraft } from '@/buzz/text-draft-store';
import { createChatAttachmentUploader } from '@/buzz/chat-attachment';

const picked = { uri: 'file:///photo.jpg', name: 'photo.jpg', mimeType: 'image/jpeg', size: 400_000, source: 'photo' } as PickedChatAttachment;
const reference = { channelId: 'room', eventId: 'parent', rootId: 'parent' };
const reply = { messageId: 'parent', authorName: 'Captain', isAgent: false, preview: 'Original', reference } as MessageReplyTarget;

type Uploader = Pick<ReturnType<typeof createChatAttachmentUploader>, 'state' | 'retain' | 'hold' | 'uploadAll'>;
const fakeUploader = (uploadAll: () => Promise<object[]>): Uploader =>
  ({ state: () => 'uploading', retain: () => undefined, hold: () => () => undefined, uploadAll } as unknown as Uploader);

function mount(uploader: Uploader, options: { file?: PickedChatAttachment; enqueue?: (event: unknown, row: unknown) => Promise<undefined> } = {}) {
  const file = options.file ?? picked;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const draft = new TextDraft<string>(null, { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined }, '');
  draft.set('Look at this');
  const compose = vi.fn(async () => ({ id: 'signed', created_at: 100 }));
  const transport = { composeMessage: compose, composeReplyMessage: compose };
  const outbox = { enqueue: vi.fn(options.enqueue ?? (async (_event: unknown, _row: unknown) => undefined)), send: vi.fn(async () => ({})), get: () => undefined };
  const view = {} as {
    send: () => ReturnType<typeof sendChatMessage>;
    messages: ChatDisplayMessage[];
    attachments: PickedChatAttachment[];
    replyTarget: MessageReplyTarget | null;
    input: React.RefObject<string>;
  };
  const no = () => undefined;
  function Harness() {
    const confirmation = useSendConfirmationState();
    const [messages, setMessages] = useState<ChatDisplayMessage[]>([]);
    const [attachments, setAttachments] = useState<PickedChatAttachment[]>([file]);
    const [replyTarget, setReplyTarget] = useState<MessageReplyTarget | null>(reply);
    const attachmentsRef = useRef(attachments);
    attachmentsRef.current = attachments;
    const input = useRef(draft.value);
    const inFlight = useRef(false);
    // The composer's staged-file sweep, as useChatComposerDraft runs it.
    useEffect(() => { uploader.retain(attachments); }, [attachments]);
    const replace = (update: PickedChatAttachment[] | ((current: PickedChatAttachment[]) => PickedChatAttachment[])) =>
      setAttachments(current => {
        const next = typeof update === 'function' ? update(current) : update;
        attachmentsRef.current = next;
        return next;
      });
    const args = {
      composerDraft: draft,
      inputTextRef: input,
      replyTarget: replyTarget,
      pendingAttachmentsRef: attachmentsRef,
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
      setSending: no,
      desktopExperience: true,
      setDesktopDeliveryState: no,
      roomSurface: null,
      userPubkey: 'viewer',
      sendPreview: { remove: no },
      scrollController: { request: no },
      landAtOwnSend: no,
      addMessages: (rows: ChatDisplayMessage[]) => setMessages(current => [...current.filter(message => !rows.some(row => row.id === message.id)), ...rows]),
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
      reconcileOptimistic: (from: string, to: string) => setMessages(current => current.map(message => message.id === from ? { ...message, id: to } : message)),
      activeComposerDraftRef: { current: draft },
      composerInputRevisionRef: { current: 0 },
      composerRef: { current: null },
      setComposerInputRevision: no,
      setComposerHeight: no,
      setInputSelection: no,
      replacePendingAttachments: replace,
      setReplyTarget: setReplyTarget,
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
    view.send = () => sendChatMessage({ ...args, room: args, win: args, composerInput: args } as unknown as ChatComposerActionState);
    Object.assign(view, { messages, attachments, replyTarget, input });
    return null;
  }
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(<Harness />); });
  return { view, draft, outbox, unmount: () => act(() => tree.unmount()) };
}

it('COMPOSER-ATTACH-1 clears text, files and reply target as the Loading… row appears', async () => {
  const { view, draft, outbox, unmount } = mount(fakeUploader(() => new Promise<object[]>(() => undefined)));
  try {
    await act(async () => { void view.send(); });
    expect(view.messages).toHaveLength(1);
    expect(view.messages[0]).toMatchObject({ attachmentUploadPending: true, text: expect.stringContaining('Look at this') });
    expect(draft.value).toBe('');
    expect(view.input.current).toBe('');
    expect(view.attachments).toEqual([]);
    expect(view.replyTarget).toBeNull();
    expect(outbox.enqueue).not.toHaveBeenCalled();
    // The in-flight guard still blocks a second send while the upload runs.
    draft.set('second');
    view.input.current = 'second';
    await act(async () => { expect(await view.send()).toBeUndefined(); });
  } finally { unmount(); }
});

it('COMPOSER-ATTACH-1 puts text, files and reply target back when the upload fails', async () => {
  const { view, draft, outbox, unmount } = mount(fakeUploader(() => Promise.reject(new Error('upload failed'))));
  try {
    await act(async () => { expect(await view.send()).toBe(false); });
    expect(view.messages).toEqual([]);
    expect(draft.value).toBe('Look at this');
    expect(view.input.current).toBe('Look at this');
    expect(view.attachments).toEqual([picked]);
    expect(view.replyTarget).toBe(reply);
    expect(outbox.enqueue).not.toHaveBeenCalled();
  } finally { unmount(); }
});

it('COMPOSER-ATTACH-1 keeps text typed during the upload when it fails', async () => {
  let fail!: (error: Error) => void;
  const { view, draft, unmount } = mount(fakeUploader(() => new Promise<object[]>((_resolve, reject) => { fail = reject; })));
  try {
    let pending!: ReturnType<typeof view.send>;
    await act(async () => { pending = view.send(); });
    expect(draft.value).toBe('');
    draft.set('something new');
    view.input.current = 'something new';
    await act(async () => { fail(new Error('upload failed')); await pending; });
    expect(view.messages).toEqual([]);
    expect(draft.value).toBe('something new');
    expect(view.input.current).toBe('something new');
    expect(view.attachments).toEqual([picked]);
    expect(view.replyTarget).toBe(reply);
  } finally { unmount(); }
});

it('COMPOSER-ATTACH-1 keeps a staged upload running after the composer clears, then sends it once', async () => {
  const file = { uri: 'file:///notes.pdf', name: 'notes.pdf', mimeType: 'application/pdf', size: 3, source: 'file' } as PickedChatAttachment;
  let finish!: (uploaded: object) => void;
  const uploadMedia = vi.fn(() => new Promise<object>((resolve) => { finish = resolve; }));
  const uploader = createChatAttachmentUploader();
  const client = { uploadMedia } as unknown as Parameters<typeof uploader.start>[0];
  uploader.start(client, [file]);
  await Promise.resolve();
  const { view, draft, outbox, unmount } = mount(uploader, { file });
  try {
    let pending!: ReturnType<typeof view.send>;
    await act(async () => { pending = view.send(); });
    expect(draft.value).toBe('');
    expect(view.attachments).toEqual([]);
    expect(uploader.state(file)).toBe('uploading');
    await act(async () => {
      finish({ url: '/v1/media/11111111-1111-4111-8111-111111111111', size: 3, sha256: 'abc' });
      expect(await pending).toBe(true);
    });
    expect(uploadMedia).toHaveBeenCalledOnce();
    expect(outbox.enqueue).toHaveBeenCalledOnce();
    expect(outbox.enqueue.mock.calls[0]?.[1]).toMatchObject({ attachments: [{ url: '/v1/media/11111111-1111-4111-8111-111111111111', name: 'notes.pdf' }] });
    // Released after the send: the composer no longer stages it.
    expect(uploader.state(file)).toBeUndefined();
  } finally { unmount(); }
});

it('COMPOSER-ATTACH-1 removes the signed Loading row and restores the draft when enqueue fails', async () => {
  const { view, draft, unmount } = mount(fakeUploader(async () => [{ url: '/v1/media/x', name: 'photo.jpg', mimeType: 'image/jpeg', size: 1 }]),
    { enqueue: async () => { throw new Error('storage full'); } });
  try {
    await act(async () => { expect(await view.send()).toBe(false); });
    expect(view.messages).toEqual([]);
    expect(draft.value).toBe('Look at this');
    expect(view.attachments).toEqual([picked]);
    expect(view.replyTarget).toBe(reply);
  } finally { unmount(); }
});
