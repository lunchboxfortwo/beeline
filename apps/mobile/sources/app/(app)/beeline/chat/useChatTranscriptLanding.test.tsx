// @ts-expect-error No renderer declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));

vi.mock('@/buzz/room-message-store', () => ({
  hostRowIndex: (
    rows: readonly { id: string; relayId?: string }[],
    hostIds: ReadonlyMap<string, string>,
    messageId: string,
  ) => {
    const hostId = hostIds.get(messageId) ?? messageId;
    return rows.findIndex((row) => row.id === hostId || row.id === messageId || row.relayId === messageId);
  },
}));
vi.mock('./chat-surface-values', () => ({ TAIL_PIN_THRESHOLD: 32 }));
import { notificationStackRoutes } from '@/utils/notificationRouting';
import { usePhoneTranscriptScroll } from '@/buzz/use-transcript-navigation';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it.each(['room', 'corner', 'corner-only', 'silent-failure'])('lands a canonical %s message URL without a push response id after its Room read', async (roomId) => {
  const messageId = roomId === 'corner-only' ? undefined : '0123456789abcdef'.repeat(4);
  const route = notificationStackRoutes({ type: 'channel-activity', target: 'corner', workspaceId: 'workspace', roomId: 'room', channelId: roomId, messageId }, 'tap').at(-1)!.params;
  const request = vi.fn();
  const finishTargetJump = vi.fn();
  const followNow = vi.fn();
  const handled = { current: null };
  const controller = { request, cancel: vi.fn(), followNow, observeLayout: vi.fn(), observeTailPinned: vi.fn(), isPinnedToTail: () => false, isUserDragging: () => false, reset: vi.fn() };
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
        messageAnchorId: route.notificationMessageId ?? '',
        notificationResponseId: undefined,
        notificationMessageId: route.notificationMessageId,
        notificationTarget: route.notificationTarget,
        finishTargetJump,
        raiseSourceLandingFlash: noop,
      },
      history: {
        loadOlderTranscriptMessages: noop,
        roomClient: {},
        cacheViewerPubkey: 'viewer',
        hasAuthoritativeRead: ready && roomId !== 'silent-failure',
        openingReadSettled: roomId === 'silent-failure' && ready,
        roomSurface: { room: { id: roomId } },
      },
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    landings.push(landing);
    return null;
  }
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript ready={false} />); });
    // Wait for hydration before choosing the underlying live tail.
    expect(landings.at(-1)).toEqual(messageId ? null : { kind: 'tail' });
    expect(finishTargetJump).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await act(async () => renderer.update(<Transcript ready />));
    expect(request).not.toHaveBeenCalled();
    if (messageId) {
      expect(finishTargetJump).toHaveBeenCalledTimes(1);
      expect(followNow).toHaveBeenCalledTimes(1);
    } else {
      expect(finishTargetJump).not.toHaveBeenCalled();
    }
    await act(async () => renderer.update(<Transcript ready />));
    expect(request).not.toHaveBeenCalled();
    expect(new Set(landings.map((landing) => JSON.stringify(landing)))).toEqual(
      new Set([...(messageId ? [JSON.stringify(null)] : []), JSON.stringify({ kind: 'tail' })]),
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
        notificationResponseId: undefined,
        notificationMessageId: undefined,
        notificationTarget: undefined,
        raiseSourceLandingFlash: noop,
      },
      history: {
        loadOlderTranscriptMessages: noop,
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

it('waits for destinationReadSettled on a warm room, lands on exact loaded messages, and skips too-old targets without a modal', async () => {
  const m1 = { id: 'm1', text: 'first', timestamp: 1, isUser: false };
  const m2 = { id: 'm2', text: 'second', timestamp: 2, isUser: false };
  const m3 = { id: 'm3', text: 'latest', timestamp: 3, isUser: false };
  const request = vi.fn();
  const finishTargetJump = vi.fn();
  const followNow = vi.fn();
  const handled = { current: null as string | null };
  const controller = { request, cancel: vi.fn(), followNow, observeLayout: vi.fn(), observeTailPinned: vi.fn(), isPinnedToTail: () => false, isUserDragging: () => false, reset: vi.fn() };
  const noop = () => {};
  const landings: unknown[] = [];
  function Transcript({
    messages,
    targetId,
    responseId,
    destinationReadSettled,
  }: {
    messages: typeof m1[];
    targetId?: string;
    responseId?: string;
    destinationReadSettled: boolean;
  }) {
    const { landing } = usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: messages,
      transcriptMessagesRef: { current: messages },
      decodedId: 'room-warm',
      voiceCallId: null,
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      tailPinThreshold: 32,
      notification: {
        messageAnchorId: targetId ?? '',
        notificationResponseId: responseId,
        notificationMessageId: targetId,
        finishTargetJump,
        raiseSourceLandingFlash: noop,
      },
      history: {
        loadOlderTranscriptMessages: noop,
        roomClient: {},
        cacheViewerPubkey: 'viewer',
        hasAuthoritativeRead: true,
        openingReadSettled: true,
        destinationReadSettled,
        roomSurface: { room: { id: 'room-warm' } },
      },
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    landings.push(landing);
    return null;
  }
  let renderer!: ReactTestRenderer;
  try {
    // Warm room already open and hydrated.
    await act(async () => {
      renderer = create(<Transcript messages={[m1, m2]} destinationReadSettled={true} />);
    });
    // Notification arrives for latest message m3 before the fresh read finishes.
    await act(async () => {
      renderer.update(<Transcript messages={[m1, m2]} targetId="m3" responseId="tap-1" destinationReadSettled={false} />);
    });
    expect(finishTargetJump).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(landings.at(-1)).toBeNull();

    // Fresh read delivers m3 into the transcript -> jumps directly to m3.
    await act(async () => {
      renderer.update(<Transcript messages={[m1, m2, m3]} targetId="m3" responseId="tap-1" destinationReadSettled={true} />);
    });
    expect(request).toHaveBeenCalledExactlyOnceWith({ kind: 'message', messageId: 'm3', align: 'top', jump: true });
    expect(landings.at(-1)).toEqual({ kind: 'message', id: 'm3' });
    request.mockClear();

    // Too-old message outside the loaded tail settles cleanly at tail without loading extra history.
    await act(async () => {
      renderer.update(<Transcript messages={[m1, m2, m3]} targetId="m-ancient" responseId="tap-2" destinationReadSettled={false} />);
    });
    expect(finishTargetJump).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    await act(async () => {
      renderer.update(<Transcript messages={[m1, m2, m3]} targetId="m-ancient" responseId="tap-2" destinationReadSettled={true} />);
    });
    expect(request).not.toHaveBeenCalled();
    expect(finishTargetJump).toHaveBeenCalledTimes(1);
    expect(followNow).toHaveBeenCalledTimes(1);
    expect(landings.at(-1)).toEqual({ kind: 'tail' });
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});
