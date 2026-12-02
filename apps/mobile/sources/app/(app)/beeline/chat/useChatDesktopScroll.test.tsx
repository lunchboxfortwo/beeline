import React, { useLayoutEffect, useRef } from 'react';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { createTranscriptScrollController, desktopTranscriptList } from '@/buzz/transcript-scroll-controller';
import { useChatDesktopScroll } from './useChatDesktopScroll';
import { useChatTranscriptLanding } from './useChatTranscriptLanding';

vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => {} }));
vi.mock('expo-router', () => ({ router: {} }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@/buzz/artifact-viewport', () => ({ observeArtifactRows: () => {} }));
vi.mock('@/buzz/use-artifact-return', () => ({ useArtifactReturn: () => () => {} }));
vi.mock('@/buzz/room-message-store', () => ({
  hostRowIndex: (rows: readonly { id: string }[], hostIds: ReadonlyMap<string, string>, messageId: string) => {
    const hostId = hostIds.get(messageId) ?? messageId;
    return rows.findIndex((item) => item.id === hostId || item.id === messageId);
  },
}));
vi.mock('./chat-surface-values', () => ({ PHONE_FIRST_RENDER_ROWS: 16, TAIL_PIN_THRESHOLD: 32 }));

const noop = () => {};
const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
const openingRows = [row('oldest'), row('unread'), row('latest')];
const positions = {
  getSnapshot: vi.fn(), subscribe: () => noop, reveal: noop, observeScroll: noop,
  observeContentSize: noop, observeVisibleRows: noop, reset: noop, dispose: noop,
};
const liveDrafts = { subscribeCommit: () => noop };
const observers = new Set<DesktopResizeObserver>();

class DesktopResizeObserver {
  private nodes = new Set<unknown>();
  constructor(private readonly onResize: () => void) {}
  observe(node: unknown) {
    this.nodes.add(node);
    observers.add(this);
  }
  disconnect() {
    observers.delete(this);
  }
  resize(node: unknown) {
    if (this.nodes.has(node)) this.onResize();
  }
}

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', DesktopResizeObserver);
});

afterEach(() => {
  if (renderer) act(() => renderer.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

function desktop() {
  const viewport = {
    scrollTop: 0, scrollHeight: 1500, clientHeight: 500,
    getBoundingClientRect: () => ({ top: 0, bottom: viewport.clientHeight }),
  };
  const content = {};
  let earliestRowTop = 200;
  let rows = openingRows;
  const toNewest = vi.fn(() => { viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight; });
  const toRow = vi.fn(() => 'synced' as const);
  const frames: Array<() => void> = [];
  const controller = createTranscriptScrollController({
    rows: () => rows,
    rowIndex: (destination, items) => items.findIndex(item => item.id === destination.messageId),
    list: () => ({ toNewest, toRow, toOffset: noop, toEstimatedRow: noop }),
    schedule: work => frames.push(work),
  });
  const layoutOffsets: number[] = [];
  let scroll: () => void;

  function Transcript({
    messages = openingRows, firstUnread = null, messageAnchor = '',
  }: {
    messages?: ChatDisplayMessage[];
    firstUnread?: string | null;
    messageAnchor?: string;
  }) {
    rows = messages;
    const viewportRef = useRef<HTMLElement>(null);
    const contentRef = useRef<HTMLElement>(null);
    const observerRef = useRef<ResizeObserver>(null);
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const scrollBindings = useChatDesktopScroll({
    desktopScrollNodeRef: viewportRef, desktopRowNodesRef: useRef(new Map<string, HTMLElement>()), desktopReadingAnchorRef: useRef<{ id: string; offset: number } | null>(null), scrollController: controller, handledNotificationAnchorRef: { current: null }, messageAnchorId: messageAnchor, decodedId: 'desktop-test', notificationMessageId: undefined, notificationResponseId: undefined, desktopTranscript: true, transcriptJump: null, transcriptPositions: positions, observeVisibleMessages: noop, advanceReadCursor: noop, chronologicalMessagesRef: messagesRef, anchoredSegmentActive: false, isFocused: () => true, newMessageHasObservedVisibility: false, newestTranscriptMessageId: messages.at(-1)?.id ?? null, visibleMessages: messages, transcriptMessagesRef: messagesRef, transcriptMessages: messages, combinedMessages: messages, revealTranscriptThrough: noop, desktopContentObserverRef: observerRef, desktopContentNodeRef: contentRef, observeTailPinned: noop, loadNewerTranscriptMessages: noop, loadOlderTranscriptMessages: noop,
  });
    const {
      messageJumpCanScrollTo: canScroll, restoreDesktopReadingAnchor: restoreAnchor,
      setDesktopScrollNode: setViewport, handleDesktopScroll: onScroll, setDesktopContentNode: setContent,
      getDesktopRowRefCallback: rowRef, commitDesktopScroll,
    } = scrollBindings;
    useChatTranscriptLanding({
      scrollController: controller,
      observeTailPinned: noop,
      desktopTranscript: true,
      restoreDesktopReadingAnchor: restoreAnchor,
      transcriptMessages: messages,
      transcriptJump: null,
      firstUnreadMessageId: firstUnread,
      messageAnchorId: messageAnchor,
      decodedId: 'desktop-test',
      loadLatestTranscriptMessages: noop,
      liveDraftStore: liveDrafts,
      voice: { call: null },
      foldedMessages: messages,
      notificationResponseId: undefined,
      notificationMessageId: undefined,
      notificationTarget: undefined,
      handledNotificationAnchorRef: { current: null },
      transcriptHostIdsRef: { current: new Map() },
      messageJumpCanScrollTo: canScroll,
      roomClient: null,
      cacheViewerPubkey: '',
      roomSurface: null,
      jumpToTranscriptMessage: noop,
      anchoredSegmentActive: false,
      transcriptNewerStatus: 'idle',
      desktopScrollNodeRef: viewportRef,
      loadNewerTranscriptMessages: noop,
    } as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
    useLayoutEffect(commitDesktopScroll);
    useLayoutEffect(() => {
      layoutOffsets.push(viewport.scrollTop);
    });
    useLayoutEffect(() => {
      scroll = () => onScroll({ currentTarget: viewportRef.current! });
    }, [onScroll]);
    return (
      <div id="viewport" ref={setViewport}>
        <div id="content" ref={setContent}>
          {messages.map(message => <div key={message.id} id={message.id} ref={rowRef(message.id)} />)}
        </div>
      </div>
    );
  }

  return {
    viewport, frames, toNewest, toRow, controller, layoutOffsets,
    scroll: () => scroll(),
    resize: (target: 'viewport' | 'content') => {
      for (const observer of observers) observer.resize(target === 'viewport' ? viewport : content);
    },
    render: async (props: React.ComponentProps<typeof Transcript> = {}) => {
      await act(async () => {
        if (renderer) renderer.update(<Transcript {...props} />);
        else renderer = create(<Transcript {...props} />, {
          createNodeMock: ({ props: { id } }: { props: { id: string } }) => {
            if (id === 'viewport') return viewport;
            if (id === 'content') return content;
            const top = () => earliestRowTop + 80 * rows.findIndex(message => message.id === id) - viewport.scrollTop;
            return { getBoundingClientRect: () => ({ top: top(), bottom: top() + 80 }) };
          },
        });
      });
    },
    prepend: () => { earliestRowTop += 20; },
  };
}

it('opens and follows new rows synchronously during their layout commits', async () => {
  const chat = desktop();
  await chat.render({ messages: [] });
  expect(chat.toNewest).not.toHaveBeenCalled();
  await chat.render();
  expect(chat.layoutOffsets.at(-1)).toBe(1000);
  chat.viewport.scrollHeight += 81;
  await chat.render({ messages: [...openingRows, row('live')] });
  expect(chat.layoutOffsets.at(-1)).toBe(1081);
  expect(chat.toNewest).toHaveBeenCalledTimes(2);
});

it('follows viewport and content resize only while there is a bottom gap', async () => {
  const chat = desktop();
  await chat.render();
  chat.viewport.clientHeight -= 44;
  chat.resize('viewport');
  expect(chat.viewport.scrollTop).toBe(1044);
  chat.viewport.scrollHeight += 20;
  chat.resize('content');
  chat.resize('content');
  chat.resize('viewport');
  expect(chat.viewport.scrollTop).toBe(1064);
  expect(chat.toNewest).toHaveBeenCalledTimes(3);
});

it('repins after the composer measures without changing its final height', async () => {
  const chat = desktop();
  await chat.render();
  chat.viewport.clientHeight -= 44;
  chat.resize('viewport');
  // The temporary one-line measurement clamps the DOM offset, but the
  // viewport has the same height by the time ResizeObserver can report it.
  chat.viewport.scrollTop = 1000;
  await chat.render();
  expect(chat.viewport.scrollTop).toBe(1044);
});

it('keeps the reading row through an arrival, composer growth and older history', async () => {
  const chat = desktop();
  await chat.render();
  chat.viewport.scrollTop = 210;
  chat.scroll();
  chat.toNewest.mockClear();
  const messages = [...openingRows, row('live')];
  chat.viewport.scrollHeight += 81;
  await chat.render({ messages });
  chat.viewport.clientHeight -= 44;
  chat.resize('viewport');
  expect(chat.viewport.scrollTop).toBe(210);
  chat.prepend();
  await chat.render({ messages: [row('history'), ...messages] });
  expect(chat.viewport.scrollTop).toBe(310);
  expect(chat.toNewest).not.toHaveBeenCalled();
});

it('yields to an unread landing registered earlier in the same commit', async () => {
  const chat = desktop();
  await chat.render({ firstUnread: 'unread' });
  expect(chat.layoutOffsets.at(-1)).toBe(0);
  chat.resize('viewport');
  expect(chat.toNewest).not.toHaveBeenCalled();
  for (const frame of chat.frames) frame();
  expect(chat.toRow).toHaveBeenCalledWith(1, 'unread', 'top');
});

it('leaves an explicit message open alone while the jump is pending', async () => {
  const chat = desktop();
  await chat.render({ messageAnchor: 'unread' });
  chat.resize('content');
  expect(chat.toNewest).not.toHaveBeenCalled();
  expect(chat.viewport.scrollTop).toBe(0);
});

function desktopJumpHarness() {
  const viewport = {
    scrollTop: 0,
    scrollHeight: 1920,
    clientHeight: 500,
    getBoundingClientRect: () => ({ top: 0, bottom: viewport.clientHeight }),
  };
  const content = {};
  let rows: ChatDisplayMessage[] = [];
  const rowNodes = new Map<string, HTMLElement>();
  const frames: Array<() => void> = [];
  const loadNewer = vi.fn();
  const desktopReadingAnchorRef = { current: null as { id: string; offset: number } | null };
  let captureReadingAnchor: () => void = noop;
  let raiseSourceFlash: (id: string) => void = noop;
  let scroll: () => void = noop;
  let latestSourceFlash: string | null = null;
  const list = desktopTranscriptList(
    () => viewport,
    (rowId) => rowNodes.get(rowId) as unknown as { scrollIntoView(opts: { block: 'start' | 'center'; behavior: 'instant' }): void; getBoundingClientRect(): { top: number; bottom: number } } | undefined,
  );
  const controller = createTranscriptScrollController<ChatDisplayMessage>({
    rows: () => rows,
    rowIndex: (destination, items) => items.findIndex((item) => item.id === destination.messageId),
    list: () => list,
    holdsLanding: (destination) =>
      destination.kind === 'firstUnread' || (destination.kind === 'message' && destination.jump),
    onScrolled: () => {
      desktopReadingAnchorRef.current = null;
    },
    onLanded: (destination, rowId) => {
      captureReadingAnchor();
      if (destination.kind === 'message' && destination.jump) raiseSourceFlash(rowId);
    },
    schedule: (work) => frames.push(work),
  });
  const handledNotificationAnchorRef = { current: null as string | null };

  function Transcript({
    messages = [],
    notificationMessageId,
    notificationResponseId,
    messageAnchorId = notificationMessageId ?? '',
    newMessageHasObservedVisibility = false,
    ready = false,
    anchoredSegmentActive = false,
  }: {
    messages?: ChatDisplayMessage[];
    notificationMessageId?: string;
    notificationResponseId?: string;
    messageAnchorId?: string;
    newMessageHasObservedVisibility?: boolean;
    ready?: boolean;
    anchoredSegmentActive?: boolean;
  }) {
    rows = messages;
    viewport.scrollHeight = Math.max(viewport.clientHeight, messages.length * 80);
    const viewportRef = useRef<HTMLElement>(null);
    const contentRef = useRef<HTMLElement>(null);
    const observerRef = useRef<ResizeObserver>(null);
    const rowNodesRef = useRef(rowNodes);
    const messagesRef = useRef(messages);
    messagesRef.current = messages;
    const scrollBindings = useChatDesktopScroll({
      desktopScrollNodeRef: viewportRef,
      desktopRowNodesRef: rowNodesRef,
      desktopReadingAnchorRef,
      scrollController: controller,
      handledNotificationAnchorRef,
      messageAnchorId,
      decodedId: 'desktop-jump-test',
      notificationMessageId,
      notificationResponseId,
      desktopTranscript: true,
      transcriptJump: null,
      transcriptPositions: positions,
      observeVisibleMessages: noop,
      advanceReadCursor: noop,
      chronologicalMessagesRef: messagesRef,
      anchoredSegmentActive,
      isFocused: () => true,
      newMessageHasObservedVisibility,
      newestTranscriptMessageId: messages.at(-1)?.id ?? null,
      visibleMessages: messages,
      transcriptMessagesRef: messagesRef,
      transcriptMessages: messages,
      combinedMessages: messages,
      revealTranscriptThrough: noop,
      desktopContentObserverRef: observerRef,
      desktopContentNodeRef: contentRef,
      observeTailPinned: noop,
      loadNewerTranscriptMessages: loadNewer,
      loadOlderTranscriptMessages: noop,
    });
    captureReadingAnchor = scrollBindings.captureDesktopReadingAnchor;
    raiseSourceFlash = scrollBindings.raiseSourceLandingFlash;
    latestSourceFlash = scrollBindings.sourceLandingFlashMessageId;
    useChatTranscriptLanding({
      scrollController: controller,
      observeTailPinned: noop,
      desktopTranscript: true,
      restoreDesktopReadingAnchor: scrollBindings.restoreDesktopReadingAnchor,
      transcriptMessages: messages,
      transcriptJump: null,
      firstUnreadMessageId: null,
      messageAnchorId,
      decodedId: 'desktop-jump-test',
      loadLatestTranscriptMessages: noop,
      liveDraftStore: liveDrafts,
      voice: { call: null },
      foldedMessages: messages,
      notificationResponseId,
      notificationMessageId,
      notificationTarget: undefined,
      handledNotificationAnchorRef,
      transcriptHostIdsRef: { current: new Map() },
      messageJumpCanScrollTo: scrollBindings.messageJumpCanScrollTo,
      roomClient: ready ? {} : null,
      cacheViewerPubkey: ready ? 'viewer' : '',
      roomSurface: ready ? { room: { id: 'desktop-jump-test' } } : null,
      jumpToTranscriptMessage: noop,
      anchoredSegmentActive,
      transcriptNewerStatus: 'idle',
      desktopScrollNodeRef: viewportRef,
      loadNewerTranscriptMessages: loadNewer,
    } as unknown as Parameters<typeof useChatTranscriptLanding>[0]);
    useLayoutEffect(scrollBindings.commitDesktopScroll);
    useLayoutEffect(() => {
      scroll = () => scrollBindings.handleDesktopScroll({ currentTarget: viewportRef.current! });
    }, [scrollBindings.handleDesktopScroll]);
    return (
      <div id="viewport" ref={scrollBindings.setDesktopScrollNode}>
        <div id="content" ref={scrollBindings.setDesktopContentNode}>
          {messages.map((message) => (
            <div key={message.id} id={message.id} ref={scrollBindings.getDesktopRowRefCallback(message.id)} />
          ))}
        </div>
      </div>
    );
  }

  return {
    viewport,
    frames,
    controller,
    loadNewer,
    sourceFlash: () => latestSourceFlash,
    scroll: () => scroll(),
    resize: (target: 'viewport' | 'content') => {
      for (const observer of observers) observer.resize(target === 'viewport' ? viewport : content);
    },
    flushFrames: async () => {
      await act(async () => {
        while (frames.length) frames.shift()!();
      });
    },
    render: async (props: React.ComponentProps<typeof Transcript> = {}) => {
      await act(async () => {
        if (renderer) renderer.update(<Transcript {...props} />);
        else renderer = create(<Transcript {...props} />, {
          createNodeMock: ({ props: { id } }: { props: { id: string } }) => {
            if (id === 'viewport') return viewport;
            if (id === 'content') return content;
            const rowTop = () => 80 * rows.findIndex((message) => message.id === id);
            return {
              getBoundingClientRect: () => {
                const top = rowTop() - viewport.scrollTop;
                return { top, bottom: top + 80 };
              },
              scrollIntoView: ({ block }: { block: 'start' | 'center' }) => {
                const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
                const raw = block === 'start' ? rowTop() : rowTop() - (viewport.clientHeight - 80) / 2;
                viewport.scrollTop = Math.max(0, Math.min(raw, maxScrollTop));
              },
            };
          },
        });
      });
    },
  };
}

it('keeps a cold notification jump anchored on the target row after hydration and landing flash (desktop-cold-jump-anchor)', async () => {
  const tailRows = Array.from({ length: 24 }, (_, i) => row(`row-${i}`));
  const chat = desktopJumpHarness();
  await chat.render({
    messages: [],
    notificationMessageId: 'row-22',
    notificationResponseId: 'message-search:1',
    messageAnchorId: 'row-22',
    ready: false,
  });
  await chat.render({
    messages: tailRows,
    notificationMessageId: 'row-22',
    notificationResponseId: 'message-search:1',
    messageAnchorId: 'row-22',
    newMessageHasObservedVisibility: true,
    ready: true,
  });
  await chat.flushFrames();
  expect(chat.sourceFlash()).toBe('row-22');
  expect(chat.viewport.scrollTop).toBe(1420);
  // A resize before the queued DOM scroll event keeps the landed row instead of yanking to 0.
  chat.resize('content');
  expect(chat.viewport.scrollTop).toBe(1420);
});

it('keeps a warm scrolled-up in-room message jump on the new target instead of snapping back to the prior reading row', async () => {
  const tailRows = Array.from({ length: 24 }, (_, i) => row(`row-${i}`));
  const chat = desktopJumpHarness();
  await chat.render({
    messages: tailRows,
    newMessageHasObservedVisibility: true,
    ready: true,
  });
  // Reader scrolls up to row-5 and establishes a desktop reading anchor there.
  chat.viewport.scrollTop = 400;
  chat.scroll();
  expect(chat.viewport.scrollTop).toBe(400);

  await chat.render({
    messages: tailRows,
    notificationMessageId: 'row-22',
    notificationResponseId: 'message-source:1',
    messageAnchorId: 'row-22',
    newMessageHasObservedVisibility: true,
    ready: true,
  });
  await chat.flushFrames();
  expect(chat.sourceFlash()).toBe('row-22');
  expect(chat.viewport.scrollTop).toBe(1420);
  chat.resize('content');
  expect(chat.viewport.scrollTop).toBe(1420);
});

it('holds a detached desktop jump whose newer buffer fits in the viewport until a reader scroll releases it', async () => {
  const windowRows = Array.from({ length: 24 }, (_, i) => row(`row-${i}`));
  const chat = desktopJumpHarness();
  await chat.render({
    messages: windowRows,
    notificationMessageId: 'row-22',
    notificationResponseId: 'message-search:2',
    messageAnchorId: 'row-22',
    newMessageHasObservedVisibility: true,
    ready: true,
    anchoredSegmentActive: true,
  });
  await chat.flushFrames();
  expect(chat.controller.isHoldingLanding()).toBe(true);
  expect(chat.viewport.scrollTop).toBe(1420);
  // Queued DOM scroll from scrollIntoView lands at maxScrollTop (pinned === true),
  // but must not page forward while the landing is held.
  chat.scroll();
  expect(chat.loadNewer).not.toHaveBeenCalled();
  // Once the reader scrolls (wheel, touch, or scroll key), the held landing releases.
  chat.controller.userScrolled();
  expect(chat.controller.isHoldingLanding()).toBe(false);
  chat.scroll();
  expect(chat.loadNewer).toHaveBeenCalledOnce();
});

it('does not page forward on undersized detached desktop updates while the landing is held without a DOM scroll event', async () => {
  const shortRows = Array.from({ length: 4 }, (_, i) => row(`row-${i}`));
  const chat = desktopJumpHarness();
  await chat.render({
    messages: shortRows,
    notificationMessageId: 'row-1',
    notificationResponseId: 'message-search:3',
    messageAnchorId: 'row-1',
    newMessageHasObservedVisibility: true,
    ready: true,
    anchoredSegmentActive: true,
  });
  await chat.flushFrames();
  expect(chat.controller.isHoldingLanding()).toBe(true);
  expect(chat.viewport.scrollHeight).toBeLessThanOrEqual(chat.viewport.clientHeight);
  // Update the detached transcript without firing any DOM scroll event.
  await chat.render({
    messages: [...shortRows, row('row-4')],
    notificationMessageId: 'row-1',
    notificationResponseId: 'message-search:3',
    messageAnchorId: 'row-1',
    newMessageHasObservedVisibility: true,
    ready: true,
    anchoredSegmentActive: true,
  });
  expect(chat.loadNewer).not.toHaveBeenCalled();
  // Once a reader scroll releases the hold, a subsequent undersized commit resumes filling.
  chat.controller.userScrolled();
  await chat.render({
    messages: [...shortRows, row('row-4'), row('row-5')],
    notificationMessageId: 'row-1',
    notificationResponseId: 'message-search:3',
    messageAnchorId: 'row-1',
    newMessageHasObservedVisibility: true,
    ready: true,
    anchoredSegmentActive: true,
  });
  expect(chat.loadNewer).toHaveBeenCalledOnce();
});
