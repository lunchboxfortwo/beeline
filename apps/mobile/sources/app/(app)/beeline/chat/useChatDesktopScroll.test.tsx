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
      notification: { messageAnchorId: target, notificationMessageId: target, raiseSourceLandingFlash: flash },
      history: { hasAuthoritativeRead: ready, roomClient: {}, cacheViewerPubkey: 'viewer', roomSurface: ready ? { room: { id: 'room' } } : null,
        loadOlderTranscriptMessages: noop },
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

it('skips tail follow on open when messageAnchorId is pending and gates older history on reader scroll intent', async () => {
  const row: ChatDisplayMessage = { id: 'm1', text: 'text', timestamp: 1, isUser: false };
  const toNewest = vi.fn();
  const loadOlder = vi.fn();
  const noop = () => {};
  let api!: ReturnType<typeof useDesktopTranscriptScroll>;
  function Transcript({ anchor }: { anchor: string }) {
    const messages = [row];
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    api = useDesktopTranscriptScroll({
      decodedId: 'room', enabled: true, transcriptMessages: messages, transcriptMessagesRef: messagesRef,
      transcriptHostIdsRef: { current: new Map() },
      voiceCallId: null, tailPinThreshold: 32, observeTailPinned: noop,
      rowForKey: () => row, observeVisibleTranscriptMessages: noop,
      notification: { messageAnchorId: anchor, notificationMessageId: anchor || undefined },
      history: { hasAuthoritativeRead: false, roomClient: {}, cacheViewerPubkey: 'viewer', roomSurface: null,
        loadOlderTranscriptMessages: loadOlder },
    });
    api.windowBindings.list.current = { toRow: () => true, toNewest, toOffset: noop };
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(<Transcript anchor="target-msg" />); });
  const viewport = { scrollHeight: 2000, clientHeight: 600, scrollTop: 0 } as unknown as HTMLElement;
  api.viewport.current = viewport;
  // Unhandled messageAnchorId prevents onSize from yanking to bottom before jump resolves.
  api.windowBindings.onSize(true);
  expect(toNewest).not.toHaveBeenCalled();

  // Opening at scrollTop=0 without reader intent must not unpin or fetch older history.
  await act(async () => { renderer.update(<Transcript anchor="" />); });
  api.handleScroll({ currentTarget: viewport });
  expect(loadOlder).not.toHaveBeenCalled();
  expect(api.controller.isPinnedToTail()).toBe(true);

  // Settle at bottom, then simulate an overlay-scrollbar drag up to top (no wheel/drag lifecycle).
  (viewport as any).scrollTop = 1400;
  api.handleScroll({ currentTarget: viewport });
  expect(api.controller.isPinnedToTail()).toBe(true);
  (viewport as any).scrollTop = 0;
  api.handleScroll({ currentTarget: viewport });
  expect(api.controller.isPinnedToTail()).toBe(false);
  expect(loadOlder).toHaveBeenCalledOnce();
  act(() => renderer.unmount());
});

it('waits for destinationReadSettled on warm desktop jumps and finishes cleanly when target is too old', async () => {
  const m1: ChatDisplayMessage = { id: 'm1', text: 'older', timestamp: 1, isUser: false };
  const mNew: ChatDisplayMessage = { id: 'm-new', text: 'latest', timestamp: 2, isUser: false };
  const toRow = vi.fn(() => true);
  const toNewest = vi.fn();
  const finishTargetJump = vi.fn();
  const noop = () => {};
  function Transcript({
    messages,
    target,
    responseId,
    destinationReadSettled,
  }: {
    messages: ChatDisplayMessage[];
    target: string;
    responseId?: string;
    destinationReadSettled: boolean;
  }) {
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const { windowBindings } = useDesktopTranscriptScroll({
      decodedId: 'room', enabled: true, transcriptMessages: messages, transcriptMessagesRef: messagesRef,
      transcriptHostIdsRef: { current: new Map() },
      voiceCallId: null, tailPinThreshold: 32, observeTailPinned: noop,
      rowForKey: id => messages.find(m => m.id === id), observeVisibleTranscriptMessages: noop,
      notification: {
        messageAnchorId: target,
        notificationMessageId: target || undefined,
        notificationResponseId: responseId,
        finishTargetJump,
      },
      history: {
        hasAuthoritativeRead: true,
        openingReadSettled: true,
        destinationReadSettled,
        roomClient: {},
        cacheViewerPubkey: 'viewer',
        roomSurface: { room: { id: 'room' } },
        loadOlderTranscriptMessages: noop,
      },
    });
    windowBindings.list.current = { toRow, toNewest, toOffset: noop };
    return null;
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<Transcript messages={[m1]} target="" destinationReadSettled={true} />);
  });
  // Warm tap for brand-new m-new while fresh read is still in flight.
  await act(async () => {
    renderer.update(<Transcript messages={[m1]} target="m-new" responseId="resp-1" destinationReadSettled={false} />);
  });
  expect(toRow).not.toHaveBeenCalled();
  expect(finishTargetJump).not.toHaveBeenCalled();

  // Fresh read delivers m-new into transcript -> jumps directly to m-new.
  await act(async () => {
    renderer.update(<Transcript messages={[m1, mNew]} target="m-new" responseId="resp-1" destinationReadSettled={true} />);
  });
  expect(toRow).toHaveBeenCalledWith(1, 'm-new', 'top');
  toRow.mockClear();
  toNewest.mockClear();

  // Too-old message outside loaded tail settles without scrolling to a missing row or opening any modal.
  await act(async () => {
    renderer.update(<Transcript messages={[m1, mNew]} target="m-ancient" responseId="resp-2" destinationReadSettled={false} />);
  });
  expect(finishTargetJump).not.toHaveBeenCalled();
  await act(async () => {
    renderer.update(<Transcript messages={[m1, mNew]} target="m-ancient" responseId="resp-2" destinationReadSettled={true} />);
  });
  expect(toRow).not.toHaveBeenCalled();
  expect(finishTargetJump).toHaveBeenCalledTimes(1);
  act(() => renderer.unmount());
});
