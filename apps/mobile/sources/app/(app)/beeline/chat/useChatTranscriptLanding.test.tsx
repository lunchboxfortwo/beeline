// @ts-expect-error No renderer declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('@/buzz/room-scroll-follow', () => ({
  useScrollFollowOnArrival: () => 'hold',
}));
vi.mock('@/buzz/room-message-store', () => ({ hostRowIndex: () => -1 }));
vi.mock('./chat-surface-values', () => ({ TAIL_PIN_THRESHOLD: 32 }));
import { usePhoneTranscriptScroll } from '@/buzz/phone-transcript-scroll';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it.each(['room', 'corner'])('lands a canonical %s message URL without a push response id after its Room read', async (roomId) => {
  const messageId = '0123456789abcdef'.repeat(4);
  const request = vi.fn();
  const jump = vi.fn();
  const handled = { current: null };
  const controller = { request, observeTailPinned: vi.fn(), isPinnedToTail: () => false, isUserDragging: () => false, reset: vi.fn() };
  const liveDrafts = { subscribeCommit: () => () => {} };
  const noop = () => {};
  const landings: unknown[] = [];
  function Transcript({ ready }: { ready: boolean }) {
    const {
      landing,
    } = usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: [],
      transcriptMessagesRef: { current: [] },
      transcriptJump: null,
      transcriptHistoryStatus: 'idle',
      transcriptFillStatus: 'idle',
      visibleMessageCount: 0,
      firstUnreadMessageId: null,
      messageAnchorId: messageId,
      decodedId: roomId,
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      revealTranscriptThrough: noop,
      endTranscriptJump: noop,
      fillTranscript: noop,
      liveDraftStore: liveDrafts,
      voiceCallId: null,
      foldedMessages: [],
      notificationResponseId: undefined,
      notificationMessageId: messageId,
      notificationTarget: undefined,
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      roomClient: {},
      cacheViewerPubkey: 'viewer',
      roomSurface: ready ? { room: { id: roomId } } : null,
      jumpToTranscriptMessage: jump,
      anchoredSegmentActive: false,
      raiseSourceLandingFlash: noop,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    landings.push(landing);
    return null;
  }
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript ready={false} />); });
    // The linked message is not in the window: the landing keeps its id
    // through the anchor read rather than falling back to the newest end.
    expect(landings.at(-1)).toEqual({ kind: 'message', id: messageId });
    expect(request).not.toHaveBeenCalled();
    await act(async () => renderer.update(<Transcript ready />));
    expect(request).toHaveBeenCalledExactlyOnceWith({ kind: 'message', messageId, align: 'top', jump: true });
    expect(jump).toHaveBeenCalledExactlyOnceWith(messageId);
    await act(async () => renderer.update(<Transcript ready />));
    expect(request).toHaveBeenCalledOnce();
    expect(new Set(landings.map((landing) => JSON.stringify(landing)))).toEqual(
      new Set([JSON.stringify({ kind: 'message', id: messageId })]),
    );
  } finally { if (renderer) await act(async () => renderer.unmount()); }
});

it.each([false, true])('lands each new opening boundary once (corner %s)', async isCorner => {
  const roomId = isCorner ? 'warm-thread' : 'warm-chat';
  const { spendUnreadLine } = await import('@/buzz/unread-line-ticket');
  spendUnreadLine(roomId, 'previous');
  const request = vi.fn();
  const controller = { request, observeTailPinned: vi.fn(), isPinnedToTail: () => false, isUserDragging: () => false, reset: vi.fn() };
  const noop = () => {};
  function Transcript({ boundary }: { boundary: string }) {
    usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: [],
      transcriptMessagesRef: { current: [] },
      transcriptJump: null,
      transcriptHistoryStatus: 'idle',
      transcriptFillStatus: 'idle',
      visibleMessageCount: 0,
      firstUnreadMessageId: boundary,
      messageAnchorId: '',
      decodedId: roomId,
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      revealTranscriptThrough: noop,
      endTranscriptJump: noop,
      fillTranscript: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: [],
      notificationResponseId: undefined,
      notificationMessageId: undefined,
      notificationTarget: undefined,
      externalHandledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      roomClient: null,
      cacheViewerPubkey: '',
      roomSurface: null,
      jumpToTranscriptMessage: noop,
      anchoredSegmentActive: false,
      raiseSourceLandingFlash: noop,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<Transcript boundary="previous" />); });
  expect(request).not.toHaveBeenCalled();
  await act(async () => renderer.update(<Transcript boundary="next" />));
  await act(async () => renderer.update(<Transcript boundary="next" />));
  expect(request).toHaveBeenCalledExactlyOnceWith({ kind: 'firstUnread', messageId: 'next' });
  await act(async () => renderer.unmount());
});
