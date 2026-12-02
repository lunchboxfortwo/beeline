// @ts-expect-error No renderer declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

vi.mock('@/buzz/room-message-store', () => ({ hostRowIndex: () => -1 }));
vi.mock('./chat-surface-values', () => ({ TAIL_PIN_THRESHOLD: 32 }));
import { usePhoneTranscriptScroll } from '@/buzz/use-transcript-navigation';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it.each(['room', 'corner'])('lands a canonical %s message URL without a push response id after its Room read', async (roomId) => {
  const messageId = '0123456789abcdef'.repeat(4);
  const request = vi.fn();
  const jump = vi.fn();
  const handled = { current: null };
  const controller = { request, cancel: vi.fn(), observeLayout: vi.fn(), observeTailPinned: vi.fn(), isPinnedToTail: () => false, isUserDragging: () => false, reset: vi.fn() };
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
      visibleMessageCount: 0,
      firstUnreadMessageId: null,
      decodedId: roomId,
      revealTranscriptThrough: noop,
      liveDraftStore: liveDrafts,
      voiceCallId: null,
      foldedMessages: [],
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      anchoredSegmentActive: false,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
      notification: {
        messageAnchorId: messageId,
        endTranscriptJump: noop,
        notificationResponseId: undefined,
        notificationMessageId: messageId,
        notificationTarget: undefined,
        jumpToTranscriptMessage: jump,
        raiseSourceLandingFlash: noop,
      },
      history: {
        transcriptFillStatus: 'idle',
        loadLatestTranscriptMessages: noop,
        loadOlderTranscriptMessages: noop,
        fillTranscript: noop,
        roomClient: {},
        cacheViewerPubkey: 'viewer',
        roomSurface: ready ? { room: { id: roomId } } : null,
      },
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    landings.push(landing);
    return null;
  }
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript ready={false} />); });
    // Wait for hydration before choosing the underlying live tail.
    expect(landings.at(-1)).toBeNull();
    expect(request).not.toHaveBeenCalled();
    await act(async () => renderer.update(<Transcript ready />));
    expect(request).not.toHaveBeenCalled();
    expect(jump).toHaveBeenCalledExactlyOnceWith(messageId);
    await act(async () => renderer.update(<Transcript ready />));
    expect(request).not.toHaveBeenCalled();
    expect(new Set(landings.map((landing) => JSON.stringify(landing)))).toEqual(
      new Set([JSON.stringify(null), JSON.stringify({ kind: 'tail' })]),
    );
  } finally { if (renderer) await act(async () => renderer.unmount()); }
});

it.each([false, true])('ignores opening unread boundaries (corner %s)', async isCorner => {
  const roomId = isCorner ? 'warm-thread' : 'warm-chat';
  const request = vi.fn();
  const controller = { request, cancel: vi.fn(), observeLayout: vi.fn(), observeTailPinned: vi.fn(), isPinnedToTail: () => false, isUserDragging: () => false, reset: vi.fn() };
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
      visibleMessageCount: 0,
      firstUnreadMessageId: boundary,
      decodedId: roomId,
      revealTranscriptThrough: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: [],
      externalHandledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      anchoredSegmentActive: false,
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
      notification: {
        messageAnchorId: '',
        endTranscriptJump: noop,
        notificationResponseId: undefined,
        notificationMessageId: undefined,
        notificationTarget: undefined,
        jumpToTranscriptMessage: noop,
        raiseSourceLandingFlash: noop,
      },
      history: {
        transcriptFillStatus: 'idle',
        loadLatestTranscriptMessages: noop,
        loadOlderTranscriptMessages: noop,
        fillTranscript: noop,
        roomClient: null,
        cacheViewerPubkey: '',
        roomSurface: null,
      },
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<Transcript boundary="previous" />); });
  expect(request).not.toHaveBeenCalled();
  await act(async () => renderer.update(<Transcript boundary="next" />));
  await act(async () => renderer.update(<Transcript boundary="next" />));
  expect(request).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});
