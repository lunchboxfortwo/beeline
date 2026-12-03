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
] as const)('opens the $label card at its asking message when loaded, and skips loading when too old', async variant => {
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
  const newer = Array.from({ length: 80 }, (_, n) => row(`newer-${n}`, n + 3));
  const client = { history: vi.fn() };
  const frames: Array<() => void> = [];
  let history!: ReturnType<typeof useRoomMessageStore>;
  let rows: ChatDisplayMessage[] = [];
  const scroll = vi.fn(() => true);
  const finishTargetJump = vi.fn();
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => rows,
    rowIndex: (request, messages) => messages.findIndex(m => m.id === request.messageId),
    list: () => ({ toRow: scroll, toEstimatedRow() {}, toNewest() {}, toOffset() {}, shiftBy() {} }),
    schedule: callback => { frames.push(callback); },
  });
  const noop = () => {};
  function Chat({ includeTarget }: { includeTarget: boolean }) {
    const tail = includeTarget ? [target, ...newer.slice(-29)] : newer.slice(-30);
    history = useRoomMessageStore({
      roomId: destination.roomId, tailMessages: tail, roomClient: client, enabled: true,
    });
    rows = [...tail].map(m => ({
      id: m.id, text: m.text, timestamp: m.createdAt, isUser: false,
    }));
    const handled = React.useRef<string | null>(null);
    usePhoneTranscriptScroll({
      enabled: true,
      externalController: controller,
      observeTailPinned: noop,
      transcriptMessages: rows,
      transcriptMessagesRef: { current: rows },
      decodedId: destination.roomId,
      voiceCallId: null,
      externalHandledNotificationAnchorRef: handled,
      transcriptHostIdsRef: { current: new Map() },
      tailPinThreshold: 32,
      notification: {
        messageAnchorId: destination.messageId ?? '',
        notificationResponseId: includeTarget ? 'card-tap-loaded' : 'card-tap-old',
        notificationMessageId: destination.messageId,
        finishTargetJump,
        raiseSourceLandingFlash: noop,
      },
      history: {
        hasAuthoritativeRead: true,
        loadOlderTranscriptMessages: noop,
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
    // When target is too old (outside the loaded tail), do not fetch history or scroll to a missing row.
    await act(async () => { chat = create(<Chat includeTarget={false} />); });
    await act(async () => { while (frames.length) frames.shift()!(); });
    expect(scroll).not.toHaveBeenCalled();
    expect(client.history).not.toHaveBeenCalled();
    expect(finishTargetJump).toHaveBeenCalledTimes(1);
    expect(rows.some(row => row.id === target.id)).toBe(false);

    // When target IS in the loaded tail, jump directly to that exact message.
    await act(async () => { chat.update(<Chat includeTarget={true} />); });
    await act(async () => { while (frames.length) frames.shift()!(); });
    expect(scroll).toHaveBeenCalledWith(0, target.id, 'top');
    expect(client.history).not.toHaveBeenCalled();
  } finally {
    await act(async () => chat?.unmount());
  }
});
