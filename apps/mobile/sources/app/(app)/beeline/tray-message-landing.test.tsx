import React from 'react';
// @ts-expect-error react-test-renderer has no declarations.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { NeedsYouApprovalKind } from '@beeline/api-contract/phone';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { useRoomMessageStore } from '@/buzz/room-message-store';
import { createTranscriptScrollController } from '@/buzz/transcript-navigation';
import { usePhoneTranscriptScroll } from '@/buzz/use-transcript-navigation';
import { ask, press, renderTags, serve, state } from '@/test/fixtures/tray.test-support';

vi.mock('react-native-gesture-handler', async () => (await import('@/ui/screens/tags/work-board-drag.test-support')).gestureHandlerHosts());
vi.mock('@/buzz/activity-timeline', () => ({ buildTurnActivity: vi.fn() }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_MAX_INPUT_HEIGHT: 100, COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 40 }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('@/buzz/room-bottom-chrome', () => ({ PHONE_TRANSCRIPT_TAIL_PADDING: 40 }));

it.each([
  { label: 'routed request', source: { roomId: 'origin', messageId: 'earlier-request', label: '#beeline' } },
  { label: 'routed thread', source: { roomId: 'origin', label: '#beeline' } },
  { label: 'free-text question' },
  { label: 'blocked report' },
  { label: 'needs-decision report' },
  ...(['choice', 'grant', 'write-access', 'squire', 'connector', 'sign-in'] satisfies NeedsYouApprovalKind[]).map(kind => ({
    label: `${kind} approval`,
    approval: { kind, actor: 'Jellybean', ask: 'asks', subject: 'How would you like to clear the Cloudflare challenge?', literal: false },
  })),
] as const)('opens the $label card at its asking message outside the loaded window', async variant => {
  const item = ask({
    source: 'source' in variant ? variant.source : undefined,
    ask: { ...ask().ask!, approval: 'approval' in variant ? variant.approval : undefined },
  });
  serve([item]);
  const tray = await renderTags();
  await press(tray, 'Open ' + (item.source?.label ?? '#beeline ↳ latency-coverage'));
  // The fixture only substitutes the route serializer, retaining the actual
  // card press and TrayScreen.open action. Feed its destination into chat.
  const destination = state.push.mock.lastCall![0] as { roomId: string; messageId: string };
  const row = (id: string, createdAt: number): RoomViewMessage => ({
    id, text: id, createdAt, presentation: 'message',
    author: { pubkey: 'agent', kind: 'agent', name: 'Jellybean' },
  });
  const target = row(item.ask!.messageId, 2);
  const earlier = row('earlier-request', 1);
  const newer = Array.from({ length: 80 }, (_, n) => row(`newer-${n}`, n + 3));
  const all = [earlier, target, ...newer];
  const client = {
    history: vi.fn(),
    historyAround: vi.fn(async (_room: string, id: string) => ({
      roomId: destination.roomId, messages: all.slice(all.findIndex(m => m.id === id)),
    })),
  };
  const frames: Array<() => void> = [];
  let history!: ReturnType<typeof useRoomMessageStore>;
  let rows: ChatDisplayMessage[] = [];
  const scroll = vi.fn(() => true);
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => rows,
    rowIndex: (request, messages) => messages.findIndex(m => m.id === request.messageId),
    list: () => ({ toRow: scroll, toEstimatedRow() {}, toNewest() {}, toOffset() {}, shiftBy() {} }),
    onScrolled: () => history.endJump(),
    schedule: callback => { frames.push(callback); },
  });
  const noop = () => {};
  function Chat() {
    history = useRoomMessageStore({
      roomId: destination.roomId, tailMessages: newer.slice(-30), roomClient: client, enabled: true,
    });
    rows = [...newer.slice(-30)].reverse().map(m => ({
      id: m.id, text: m.text, timestamp: m.createdAt, isUser: false,
    }));
    const handled = React.useRef<string | null>(null);
    usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: rows,
      transcriptMessagesRef: { current: rows },
      transcriptJump: history.jump,
      transcriptHistoryStatus: 'idle',
      visibleMessageCount: rows.length,
      firstUnreadMessageId: newer[50]!.id,
      decodedId: destination.roomId,
      revealTranscriptThrough: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      foldedMessages: [...rows].reverse(),
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      raiseArrivalFlash: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
      notification: {
        messageAnchorId: destination.messageId ?? '',
        endTranscriptJump: history.endJump,
        notificationResponseId: 'card-tap',
        notificationMessageId: destination.messageId,
        notificationTarget: undefined,
        jumpToTranscriptMessage: history.jumpTo,
        raiseSourceLandingFlash: noop,
      },
      history: {
        hasAuthoritativeRead: true,
        transcriptFillStatus: 'idle',
        loadLatestTranscriptMessages: noop,
        loadOlderTranscriptMessages: noop,
        fillTranscript: noop,
        roomClient: client,
        cacheViewerPubkey: 'viewer',
        roomSurface: { room: { id: destination.roomId } },
      },
    } as unknown as Parameters<typeof usePhoneTranscriptScroll>[0]);
    React.useLayoutEffect(() => controller.observeLayout(), [history.rows]);
    return null;
  }
  let chat: ReturnType<typeof create>;
  try {
    await act(async () => { chat = create(<Chat />); });
    await act(async () => { while (frames.length) frames.shift()!(); });
    expect(scroll).not.toHaveBeenCalled();
    expect(client.historyAround).toHaveBeenCalledExactlyOnceWith(item.ask!.roomId, target.id);
    expect(history.jump).toMatchObject({ status: 'ready', roomId: item.ask!.roomId, messageId: target.id });
    expect(history.jump?.messages).toContainEqual(target);
    expect(rows.some(row => row.id === target.id)).toBe(false);
  } finally {
    await act(async () => chat?.unmount());
  }
});
