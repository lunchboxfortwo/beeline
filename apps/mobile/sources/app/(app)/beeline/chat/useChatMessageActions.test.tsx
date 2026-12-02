import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { createTranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import { scrollFollowOnLayoutChange } from '@/buzz/room-scroll-follow';

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
  notificationAsync: vi.fn(),
  NotificationFeedbackType: {},
}));
vi.mock('expo-clipboard', () => ({ hasImageAsync: vi.fn(), getImageAsync: vi.fn() }));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-image-picker', () => ({ launchImageLibraryAsync: vi.fn() }));
vi.mock('expo-router', () => ({ router: { push: vi.fn() } }));
vi.mock('@/auth/buzz-identity-storage', () => ({ loadBuzzIdentity: vi.fn(), peekBuzzViewerContext: () => null }));
vi.mock('@/buzz/github-access-surface', () => ({ readGitHubAccess: vi.fn() }));
vi.mock('@/sync/transport', () => ({ MonolithRigTransport: class {} }));
vi.mock('./chat-surface-values', () => ({ NO_SELECTED_MENTIONS: new Map(), COMPOSER_MIN_HEIGHT: 26 }));
vi.mock('@/modal', () => ({ Modal: {} }));
vi.mock('@/buzz/chat-list-store', () => ({ readChatList: vi.fn() }));
vi.mock('@/buzz/room-store', () => ({ roomMessageRecord: vi.fn() }));
vi.mock('@/sync/transport/monolith-operation', () => ({
  monolithPhoneOperation: vi.fn(),
  phoneOperationFailureReason: vi.fn(),
}));
vi.mock('@/buzz/message-forward', () => ({
  forwardMessageToRoom: vi.fn(),
  forwardTargets: vi.fn(),
  resolveForwardTargetRoom: vi.fn(),
}));
vi.mock('@/buzz/chat-attachment', () => ({
  MAX_MESSAGE_ATTACHMENTS: 10,
  pastedImageAttachment: vi.fn(),
  pickedPhotoAttachments: vi.fn(),
}));

import { createChatComposerActions, type ChatComposerActionState } from './chat-composer-actions';

it.each([false, true])('swipe-reply-1: replying preserves the reading offset (tail=%s)', (atTail) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const message = {
    id: 'long-message', text: 'Reading marker. '.repeat(240), isUser: false,
    timestamp: 1, pubkey: 'reader', reference: { channelId: 'room' },
  } as ChatDisplayMessage;
  let offset = atTail ? 0 : 1200;
  const initialOffset = offset;
  const frames: Array<() => void> = [];
  vi.stubGlobal('requestAnimationFrame', (callback: () => void) => { frames.push(callback); return frames.length; });
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => [message], rowIndex: () => 0,
    list: () => ({
      toNewest: () => { offset = 0; }, toOffset: (next) => { offset = next; },
      toRow: () => true, toEstimatedRow: () => {}, shiftBy: () => {},
    }),
    schedule: (callback) => { frames.push(callback); },
  });
  controller.observeTailPinned(atTail);
  const focus = vi.fn();
  const setReplyTarget = vi.fn();
  let beginReply!: (message: ChatDisplayMessage) => void;
  function Fixture() {
    const ref = React.useRef<ChatComposerActionState>(null as unknown as ChatComposerActionState);
    ref.current = {
      room: { decodedId: 'room' },
      win: {
        agentByPubkey: new Map(),
        personProfileByPubkey: new Map(),
        chronologicalMessagesRef: { current: [message] },
      },
      setReplyTarget,
      applyComposerPrefill: vi.fn(),
      inputTextRef: { current: '' },
      composerPrefillRef: { current: null },
      composerInput: { setDismissedMentionKey: vi.fn() },
      focusComposer: () => { requestAnimationFrame(() => focus()); },
    } as unknown as ChatComposerActionState;
    const [composerActions] = React.useState(() => createChatComposerActions(ref));
    beginReply = composerActions.beginReply;
    return null;
  }
  let renderer: ReturnType<typeof create>;
  try {
    act(() => { renderer = create(<Fixture />); });
    act(() => { beginReply(message); });
    act(() => { while (frames.length) frames.shift()!(); });
    expect(setReplyTarget).toHaveBeenCalledWith(expect.objectContaining({ messageId: message.id }));
    expect(focus).toHaveBeenCalledOnce();
    expect(offset).toBe(initialOffset);
    expect(controller.isPinnedToTail()).toBe(atTail);
    // The real keyboard/composer layout owner must retain history and still
    // follow a reader at the tail when the keyboard closes again.
    expect(scrollFollowOnLayoutChange({
      previousFootprint: 44, nextFootprint: 360,
      isPinnedToTail: controller.isPinnedToTail(), isUserDragging: false,
    })).toBe('hold');
    expect(scrollFollowOnLayoutChange({
      previousFootprint: 360, nextFootprint: 44,
      isPinnedToTail: controller.isPinnedToTail(), isUserDragging: false,
    })).toBe(atTail ? 'scroll' : 'hold');
  } finally {
    act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});
