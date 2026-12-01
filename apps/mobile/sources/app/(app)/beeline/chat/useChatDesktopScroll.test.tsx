import React, { useLayoutEffect, useRef } from 'react';
// @ts-expect-error No renderer declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { createTranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import { useChatDesktopScroll, useChatDesktopScrollLayout } from './useChatDesktopScroll';
import { useChatTranscriptLanding } from './useChatTranscriptLanding';

vi.mock('@react-navigation/native', () => ({ useFocusEffect: () => {} }));
vi.mock('expo-router', () => ({ router: {} }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@/buzz/artifact-viewport', () => ({ observeArtifactRows: () => {} }));
vi.mock('@/buzz/use-artifact-return', () => ({ useArtifactReturn: () => () => {} }));
vi.mock('@/buzz/room-message-store', () => ({ hostRowIndex: () => -1 }));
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
    desktopScrollNodeRef: viewportRef, scrollController: controller, messageAnchorId: messageAnchor, decodedId: 'desktop-test', desktopTranscript: true, transcriptJump: null, transcriptPositions: positions, observeVisibleMessages: noop, advanceReadCursor: noop, chronologicalMessagesRef: messagesRef, anchoredSegmentActive: false, isFocused: () => true, newMessageHasObservedVisibility: false, newestTranscriptMessageId: messages.at(-1)?.id ?? null, visibleMessages: messages, transcriptMessagesRef: messagesRef, transcriptMessages: messages, combinedMessages: messages, revealTranscriptThrough: noop, desktopContentObserverRef: observerRef, desktopContentNodeRef: contentRef, observeTailPinned: noop, loadNewerTranscriptMessages: noop, loadOlderTranscriptMessages: noop,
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
      isCorner: false,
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
    useChatDesktopScrollLayout(commitDesktopScroll);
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
