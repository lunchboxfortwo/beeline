import { useRef } from 'react';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { useDesktopTranscriptScroll } from '@/buzz/desktop-transcript-scroll';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';

vi.mock('@react-navigation/native', () => ({ useFocusEffect() {} }));
vi.mock('expo-router', () => ({ router: {} }));
vi.mock('@/buzz/host-scheduler', () => ({ scheduleAnimationFrame: queueMicrotask }));

it.each([false, true])('lands a notification on the folded host and flashes it after visibility (warm=%s)', async warm => {
  const row: ChatDisplayMessage = { id: 'host', text: 'text', timestamp: 1, isUser: false };
  const toRow = vi.fn(() => true);
  const flash = vi.fn();
  const noop = () => {};
  let showHost!: () => void;
  function Transcript({ ready, target }: {ready: boolean; target: string}) {
    const messages = ready ? [row] : [];
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const { windowBindings, controller } = useDesktopTranscriptScroll({
      decodedId: 'room', enabled: true, transcriptMessages: messages, transcriptMessagesRef: messagesRef,
      transcriptHostIdsRef: { current: new Map([['child', 'host']]) },
      voiceCallId: null, tailPinThreshold: 32, observeTailPinned: noop,
      rowForKey: () => row, observeVisibleTranscriptMessages: info => controller.observeVisibleRows(info.viewableItems.map(t => t.item)),
      notification: { messageAnchorId: target, notificationMessageId: target, jumpToTranscriptMessage: noop, raiseSourceLandingFlash: flash },
      history: { hasAuthoritativeRead: ready, roomClient: {}, cacheViewerPubkey: 'viewer', roomSurface: ready ? { room: { id: 'room' } } : null,
        loadLatestTranscriptMessages: noop, loadOlderTranscriptMessages: noop },
    });
    windowBindings.list.current = { toRow, toNewest: noop, toOffset: noop };
    showHost = () => windowBindings.onVisible(['host']);
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<Transcript ready={warm} target={warm ? '' : 'child'} />); });
  expect(toRow).not.toHaveBeenCalled();
  await act(async () => renderer.update(<Transcript ready target="child" />));
  expect(toRow).toHaveBeenCalledWith(0, 'host', 'top');
  expect(flash).not.toHaveBeenCalled();
  showHost();
  expect(flash).toHaveBeenCalledExactlyOnceWith('host');
  act(() => renderer.unmount());
});
