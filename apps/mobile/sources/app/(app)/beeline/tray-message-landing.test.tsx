import React from 'react';
// @ts-expect-error react-test-renderer has no declarations.
import { act, create } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { NeedsYouApprovalKind } from '@beeline/api-contract/phone';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { useRoomMessageStore } from '@/buzz/room-message-store';
import { useTranscriptNavigation } from '@/buzz/use-transcript-navigation';
import { ask, press, renderTags, serve, state } from '@/test/fixtures/tray.test-support';

vi.mock('react-native-gesture-handler', async () => (await import('@/ui/screens/tags/work-board-drag.test-support')).gestureHandlerHosts());
vi.mock('@/buzz/activity-timeline', () => ({ buildTurnActivity: vi.fn() }));
vi.mock('@/components/buzz/ConversationComposer', () => ({ COMPOSER_MAX_INPUT_HEIGHT: 100, COMPOSER_SINGLE_LINE_INPUT_HEIGHT: 40 }));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('@/buzz/room-bottom-chrome', () => ({ TRANSCRIPT_TAIL_PADDING: 8 }));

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
  let history!: ReturnType<typeof useRoomMessageStore>;
  let rows: ChatDisplayMessage[] = [];
  const scroll = vi.fn(async () => undefined);
  const list = { scrollToIndex: scroll, scrollToEnd: vi.fn(), computeVisibleIndices: () => ({ startIndex: 0, endIndex: 99 }) };
  const finishTargetJump = vi.fn();
  const noop = () => {};
  let navigation!: ReturnType<typeof useTranscriptNavigation>;
  function Chat({ includeTarget }: { includeTarget: boolean }) {
    const tail = includeTarget ? [target, ...newer.slice(-29)] : newer.slice(-30);
    history = useRoomMessageStore({
      roomId: destination.roomId, tailMessages: tail, roomClient: client, enabled: true,
    });
    rows = [...tail].map(m => ({
      id: m.id, text: m.text, timestamp: m.createdAt, isUser: false,
    }));
    navigation = useTranscriptNavigation({
      decodedId: destination.roomId,
      rows,
      rowsRef: { current: rows },
      hostIdsRef: { current: new Map() },
      surfaceReady: true,
      openingReady: true,
      messageAnchorId: destination.messageId ?? '',
      notificationResponseId: includeTarget ? 'card-tap-loaded' : 'card-tap-old',
      notificationMessageId: destination.messageId,
      finishTargetJump,
      flash: noop,
      tailPinThreshold: 32,
      observeTailPinned: noop,
    });
    (navigation.listRef as { current: unknown }).current = list;
    return null;
  }
  let chat: ReturnType<typeof create>;
  try {
    // When target is too old (outside the loaded tail), do not fetch history or scroll to a missing row.
    await act(async () => { chat = create(<Chat includeTarget={false} />); });
    await act(async () => navigation.onLoad());
    expect(scroll).not.toHaveBeenCalled();
    expect(client.history).not.toHaveBeenCalled();
    expect(finishTargetJump).toHaveBeenCalledTimes(1);
    expect(rows.some(row => row.id === target.id)).toBe(false);

    // When target IS in the loaded tail, jump directly to that exact message.
    await act(async () => { chat.update(<Chat includeTarget={true} />); });
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ index: 0, viewPosition: 0, animated: false });
    expect(client.history).not.toHaveBeenCalled();
  } finally {
    await act(async () => chat?.unmount());
  }
});
