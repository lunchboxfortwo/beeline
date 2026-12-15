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
import { Platform } from 'react-native';
import { notificationStackRoutes } from '@/utils/notificationRouting';
import { useTranscriptNavigation, type TranscriptNavigationOptions } from '@/buzz/use-transcript-navigation';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function fakeList(visible = { startIndex: 0, endIndex: 100 }) {
  return {
    scrollToIndex: vi.fn(async () => undefined),
    scrollToEnd: vi.fn(),
    computeVisibleIndices: vi.fn(() => visible),
  };
}

function mount(list: ReturnType<typeof fakeList>, base: Omit<TranscriptNavigationOptions, 'rowsRef'>) {
  let nav!: ReturnType<typeof useTranscriptNavigation>;
  function Transcript(props: Partial<TranscriptNavigationOptions>) {
    const opts = { ...base, ...props } as TranscriptNavigationOptions;
    nav = useTranscriptNavigation({ ...opts, rowsRef: { current: opts.rows } });
    (nav.listRef as { current: unknown }).current = list;
    return null;
  }
  return { Transcript, nav: () => nav };
}

it.each(['room', 'corner', 'corner-only', 'silent-failure'])('settles a canonical %s message URL without a push response id after its Room read', async (roomId) => {
  const messageId = roomId === 'corner-only' ? undefined : '0123456789abcdef'.repeat(4);
  const route = notificationStackRoutes({ type: 'channel-activity', target: 'corner', workspaceId: 'workspace', roomId: 'room', channelId: roomId, messageId }, 'tap').at(-1)!.params;
  const finishTargetJump = vi.fn();
  const list = fakeList();
  const { Transcript } = mount(list, {
    decodedId: roomId, rows: [], hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: false,
    messageAnchorId: route.notificationMessageId ?? '', notificationMessageId: route.notificationMessageId,
    finishTargetJump, flash: vi.fn(), tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    expect(finishTargetJump).not.toHaveBeenCalled();
    await act(async () => renderer.update(<Transcript openingReady />));
    expect(finishTargetJump).toHaveBeenCalledTimes(messageId ? 1 : 0);
    await act(async () => renderer.update(<Transcript openingReady />));
    expect(finishTargetJump).toHaveBeenCalledTimes(messageId ? 1 : 0);
    expect(list.scrollToIndex).not.toHaveBeenCalled();
  } finally { if (renderer) await act(async () => renderer.unmount()); }
});

it('waits for the destination read on a warm room, jumps to the exact loaded message and flashes it, and settles too-old targets', async () => {
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const [m1, m2, m3] = [row('m1'), row('m2'), row('m3')];
  const finishTargetJump = vi.fn();
  const flash = vi.fn();
  const list = fakeList();
  const { Transcript, nav } = mount(list, {
    decodedId: 'room-warm', rows: [m1, m2], hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: '', finishTargetJump, flash, tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => nav().onLoad());
    await act(async () => {
      renderer.update(<Transcript messageAnchorId="m3" notificationMessageId="m3" notificationResponseId="tap-1" openingReady={false} />);
    });
    expect(finishTargetJump).not.toHaveBeenCalled();
    expect(list.scrollToIndex).not.toHaveBeenCalled();

    await act(async () => {
      renderer.update(<Transcript rows={[m1, m2, m3]} messageAnchorId="m3" notificationMessageId="m3" notificationResponseId="tap-1" />);
    });
    // m3's head row: each message is a head row then a body row.
    expect(list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 4, viewPosition: 0, animated: false });
    expect(flash).toHaveBeenCalledExactlyOnceWith('m3');
    expect(nav().initialRowId).toBe('m3');
    list.scrollToIndex.mockClear();

    await act(async () => {
      renderer.update(<Transcript rows={[m1, m2, m3]} messageAnchorId="m-ancient" notificationMessageId="m-ancient" notificationResponseId="tap-2" openingReady={false} />);
    });
    expect(finishTargetJump).not.toHaveBeenCalled();
    await act(async () => {
      renderer.update(<Transcript rows={[m1, m2, m3]} messageAnchorId="m-ancient" notificationMessageId="m-ancient" notificationResponseId="tap-2" />);
    });
    expect(list.scrollToIndex).not.toHaveBeenCalled();
    expect(finishTargetJump).toHaveBeenCalledTimes(1);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('scrolls again while the target is not yet visible, flashes once the last retry reaches it, and a drag stops the jump without a flash', async () => {
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const rows = Array.from({ length: 40 }, (_, index) => row(`m${index}`));
  const finishTargetJump = vi.fn();
  const flash = vi.fn();
  const list = fakeList();
  // m3's body (list index 7) only comes on screen after the third scroll.
  list.computeVisibleIndices.mockImplementation(() =>
    list.scrollToIndex.mock.calls.length >= 3 ? { startIndex: 0, endIndex: 10 } : { startIndex: 30, endIndex: 39 });
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: '', finishTargetJump, flash, tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => nav().onLoad());
    await act(async () => renderer.update(<Transcript messageAnchorId="m3" notificationMessageId="m3" />));
    expect(list.scrollToIndex).toHaveBeenCalledTimes(3);
    expect(flash).toHaveBeenCalledExactlyOnceWith('m3');

    let release!: () => void;
    list.scrollToIndex.mockImplementationOnce(() => new Promise<undefined>(resolve => { release = () => resolve(undefined); }));
    await act(async () => renderer.update(<Transcript messageAnchorId="m5" notificationMessageId="m5" />));
    expect(nav().isJumping()).toBe(true);
    act(() => nav().readerScrolled(true));
    expect(finishTargetJump).toHaveBeenCalledOnce();
    await act(async () => release());
    expect(flash).toHaveBeenCalledOnce();
    expect(nav().isJumping()).toBe(false);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('does not follow the tail while a list opens on a jump target', async () => {
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const rows = [row('m1'), row('m2'), row('m3')];
  const list = fakeList();
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: 'm1', notificationMessageId: 'm1', notificationResponseId: 'cold',
    finishTargetJump: vi.fn(), flash: vi.fn(), tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    expect(nav().initialRowId).toBe('m1');
    expect(nav().isPinnedToTail()).toBe(false);
    act(() => nav().followTail());
    expect(list.scrollToEnd).not.toHaveBeenCalled();
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it.each([[true, false], [false, true], [false, false]])('skips the extra initial scroll with observed placement (%s) or measured bounds (%s)', async (viewable, measured) => {
  const target: ChatDisplayMessage = { id: 'target', text: 'target', timestamp: 1, isUser: false };
  const flash = vi.fn();
  const list = {
    ...fakeList(),
    getLayout: vi.fn(() => ({ y: 60, isHeightMeasured: measured, isWidthMeasured: measured })),
    scrollToOffset: vi.fn(),
    getFirstItemOffset: () => 0,
    getAbsoluteLastScrollOffset: () => 50,
    getWindowSize: () => ({ height: 300 }),
  };
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows: [target], hostIdsRef: { current: new Map() },
    surfaceReady: true, openingReady: true, messageAnchorId: 'target',
    notificationMessageId: 'target', finishTargetJump: vi.fn(), flash, isRowViewable: () => viewable,
    tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => nav().onLoad());
    expect(flash).toHaveBeenCalledExactlyOnceWith('target');
    expect(list.scrollToIndex).toHaveBeenCalledTimes(viewable || measured ? 0 : 1);
    expect(list.scrollToOffset).not.toHaveBeenCalled();
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('keeps the notification target when the transcript changes before the list loads', async () => {
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const older = row('older');
  const target = row('target');
  const flash = vi.fn();
  const list = fakeList();
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows: [target], hostIdsRef: { current: new Map() },
    surfaceReady: true, openingReady: true, messageAnchorId: 'target',
    notificationMessageId: 'target', finishTargetJump: vi.fn(), flash,
    tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => renderer.update(<Transcript rows={[older, target]} />));
    await act(async () => nav().onLoad());
    expect(list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 2, viewPosition: 0, animated: false });
    expect(flash).toHaveBeenCalledExactlyOnceWith('target');
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('flashes on the first paint when a clamped initial scroll already shows the target', async () => {
  const rows = ['m1', 'm2', 'm3'].map(id => ({ id, text: id, timestamp: 1, isUser: false }));
  const flash = vi.fn();
  const list = {
    ...fakeList({ startIndex: 0, endIndex: 5 }),
    getLayout: () => ({ x: 0, y: 525, width: 390, height: 80, isHeightMeasured: true, isWidthMeasured: true }),
    getFirstItemOffset: () => 0,
    getAbsoluteLastScrollOffset: () => 500,
    getWindowSize: () => ({ width: 390, height: 600 }),
  };
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: 'm2', notificationMessageId: 'm2', finishTargetJump: vi.fn(), flash,
    tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    act(() => nav().onLoad());
    expect(list.scrollToIndex).not.toHaveBeenCalled();
    expect(flash).toHaveBeenCalledExactlyOnceWith('m2');
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('uses one index scroll when earlier unmeasured rows can move the initial target', async () => {
  const rows = ['m1', 'm2', 'm3'].map(id => ({ id, text: id, timestamp: 1, isUser: false }));
  const flash = vi.fn();
  let offset = 0;
  let targetTop = 700;
  const list = {
    ...fakeList({ startIndex: 2, endIndex: 5 }),
    getLayout: (index: number) => ({
      x: 0, y: index === 2 ? targetTop : targetTop + 24, width: 390, height: 24,
      isHeightMeasured: index >= 2, isWidthMeasured: true,
    }),
    getFirstItemOffset: () => 16,
    getAbsoluteLastScrollOffset: () => offset,
    getWindowSize: () => ({ width: 390, height: 600 }),
    scrollToOffset: vi.fn(({ offset: y }) => { offset = y + 16; }),
  };
  list.scrollToIndex.mockImplementation(async () => {
    targetTop = 2_100;
    offset = targetTop + 16;
  });
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: 'm2', notificationMessageId: 'm2', finishTargetJump: vi.fn(), flash,
    tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => nav().onLoad());
    expect(list.scrollToOffset).not.toHaveBeenCalled();
    expect(list.scrollToIndex).toHaveBeenCalledExactlyOnceWith({ index: 2, viewPosition: 0, animated: false });
    expect(flash).toHaveBeenCalledExactlyOnceWith('m2');
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it.each([35, 900])('places an initial latest target of height %i with the matching scroll owner', async (height) => {
  const rows = ['older', 'target'].map(id => ({ id, text: id, timestamp: 1, isUser: false }));
  const flash = vi.fn();
  const viewport = { startIndex: 2, endIndex: 3 };
  const nativeScrollToEnd = vi.fn();
  const list = {
    ...fakeList(viewport),
    getLayout: () => ({ x: 0, y: 2_100, width: 390, height,
      isHeightMeasured: true, isWidthMeasured: true }),
    getFirstItemOffset: () => 16,
    // FlashList can report a fully visible projected viewport before the
    // native ScrollView has reached that offset.
    getAbsoluteLastScrollOffset: () => height < 600 ? 1_800 : 700,
    getWindowSize: () => ({ width: 390, height: 600 }),
    getNativeScrollRef: () => ({ scrollToEnd: nativeScrollToEnd }),
  };
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: 'target', notificationMessageId: 'target', finishTargetJump: vi.fn(), flash,
    tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  const renderer = await act(async () => create(<Transcript />));
  try {
    await act(async () => nav().onLoad());
    if (height > 600) {
      expect(list.scrollToIndex).toHaveBeenCalledWith({ index: 2, viewPosition: 0, animated: false });
      expect(nativeScrollToEnd).not.toHaveBeenCalled();
      return;
    }
    expect(list.scrollToIndex).not.toHaveBeenCalled();
    expect(nativeScrollToEnd).not.toHaveBeenCalled();
    expect(list.scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
    expect(flash).not.toHaveBeenCalled();

    act(() => nav().observeScroll({ contentOffset: { x: 0, y: 1_580 },
      contentSize: { width: 390, height: 2_180 }, layoutMeasurement: { width: 390, height: 600 } }));
    expect(flash).toHaveBeenCalledExactlyOnceWith('target');
    expect(nav().isPinnedToTail()).toBe(true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

it('flashes a visible notification target while FlashList is still settling its scroll', async () => {
  const rows = ['m1', 'm2', 'm3'].map(id => ({ id, text: id, timestamp: 1, isUser: false }));
  const visible = { startIndex: 0, endIndex: 4 };
  const flash = vi.fn();
  const list = {
    ...fakeList(visible),
    getLayout: () => ({ x: 0, y: 500, width: 390, height: 80 }),
    getFirstItemOffset: () => 0,
    getAbsoluteLastScrollOffset: () => 400,
    getWindowSize: () => ({ width: 390, height: 600 }),
  };
  let finishScroll!: () => void;
  list.scrollToIndex.mockImplementationOnce(() => new Promise(resolve => { finishScroll = () => resolve(undefined); }));
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: '', finishTargetJump: vi.fn(), flash, tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    act(() => nav().onLoad());
    await act(async () => renderer.update(<Transcript messageAnchorId="m3" notificationMessageId="m3" />));
    expect(flash).not.toHaveBeenCalled();

    visible.endIndex = 5;
    const scroll = (y: number) => nav().observeScroll({ contentOffset: { x: 0, y },
      contentSize: { width: 390, height: 1000 }, layoutMeasurement: { width: 390, height: 600 } });
    act(() => scroll(530));
    expect(flash).not.toHaveBeenCalled();
    act(() => scroll(400));
    expect(flash).toHaveBeenCalledExactlyOnceWith('m3');
    await act(async () => finishScroll());
    expect(flash).toHaveBeenCalledOnce();
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('does not flash a jump whose retries run out while only the target’s byline is on screen', async () => {
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const rows = Array.from({ length: 10 }, (_, index) => row(`m${index}`));
  const flash = vi.fn();
  // m3's head row is list index 6 and its body 7; the screen ends at the head.
  const list = fakeList({ startIndex: 0, endIndex: 6 });
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: '', finishTargetJump: vi.fn(), flash, tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => nav().onLoad());
    await act(async () => renderer.update(<Transcript messageAnchorId="m3" notificationMessageId="m3" />));
    expect(list.scrollToIndex).toHaveBeenCalledTimes(3);
    expect(flash).not.toHaveBeenCalled();
    expect(nav().isJumping()).toBe(false);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('does not flash when the list counts the target visible but its measured row stays above the screen', async () => {
  const row = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: false });
  const rows = Array.from({ length: 10 }, (_, index) => row(`m${index}`));
  const flash = vi.fn();
  const list = {
    ...fakeList({ startIndex: 0, endIndex: 19 }),
    // m3's body row ends at 280; the screen starts at 300.
    getLayout: vi.fn(() => ({ x: 0, y: 200, width: 390, height: 80 })),
    getFirstItemOffset: () => 0,
    getAbsoluteLastScrollOffset: () => 300,
    getWindowSize: () => ({ width: 390, height: 600 }),
  };
  const { Transcript, nav } = mount(list as never, {
    decodedId: 'room', rows, hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true,
    messageAnchorId: '', finishTargetJump: vi.fn(), flash, tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    await act(async () => nav().onLoad());
    await act(async () => renderer.update(<Transcript messageAnchorId="m3" notificationMessageId="m3" />));
    expect(list.getLayout).toHaveBeenCalledWith(7);
    expect(list.scrollToIndex).toHaveBeenCalledTimes(3);
    expect(flash).not.toHaveBeenCalled();
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('leaves the first tail placement to the list and follows later Android content changes directly on the native scroll view', async () => {
  const nativeScrollToEnd = vi.fn();
  const list = { ...fakeList(), getNativeScrollRef: () => ({ scrollToEnd: nativeScrollToEnd }) };
  const { Transcript, nav } = mount(list, {
    decodedId: 'room', rows: [{ id: 'first', text: 'first', timestamp: 1, isUser: false }],
    hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true, messageAnchorId: '',
    finishTargetJump: vi.fn(), flash: vi.fn(), tailPinThreshold: 32, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    act(() => nav().followTail());
    expect(nativeScrollToEnd).not.toHaveBeenCalled();
    expect(list.scrollToEnd).not.toHaveBeenCalled();
    act(() => nav().onLoad());
    act(() => nav().followTail());
    expect(nativeScrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
    expect(list.scrollToEnd).not.toHaveBeenCalled();

    // Jumping to newest while already pinned also uses the native scroll view
    // so FlashList's scrollToIndex cannot clamp short of tailPadding; jumping
    // from scrolled-up history still uses list.scrollToEnd to engage tail rows.
    nativeScrollToEnd.mockClear();
    act(() => nav().toNewest());
    expect(nativeScrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
    expect(list.scrollToEnd).not.toHaveBeenCalled();

    act(() => nav().readerScrolled(true));
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 100 },
      contentSize: { width: 390, height: 2_000 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    act(() => nav().readerScrolled(false));
    nativeScrollToEnd.mockClear();
    act(() => nav().toNewest());
    expect(list.scrollToEnd).toHaveBeenCalledExactlyOnceWith({ animated: false });
    expect(nativeScrollToEnd).not.toHaveBeenCalled();
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('stays pinned through in-place content growth exceeding the pin threshold and unpins on upward scroll or drag', async () => {
  const observeTailPinned = vi.fn();
  const tailStates: boolean[] = [];
  const list = fakeList();
  const { Transcript, nav } = mount(list, {
    decodedId: 'room-stream-pin',
    rows: [{ id: 'draft', text: 'draft', timestamp: 1, isUser: false }, { id: 'reply', text: 'reply', timestamp: 2, isUser: false }],
    hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true, messageAnchorId: '',
    finishTargetJump: vi.fn(), flash: vi.fn(), tailPinThreshold: 8, observeTailPinned,
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    const unsub = nav().subscribeTailPinned((pinned) => tailStates.push(pinned));
    expect(tailStates).toEqual([true]);

    // Initial tail observation at bottom.
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 1400 },
      contentSize: { width: 390, height: 2000 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    // Streaming draft grows +46px (> 8px threshold) before scroll catches up;
    // even repeated scroll reports at the same offset must not unpin.
    for (let i = 0; i < 2; i++) {
      act(() => nav().observeScroll({
        contentOffset: { x: 0, y: 1400 },
        contentSize: { width: 390, height: 2046 },
        layoutMeasurement: { width: 390, height: 600 },
      }));
    }
    expect(nav().isPinnedToTail()).toBe(true);
    expect(observeTailPinned).not.toHaveBeenCalled();

    // Upward scroll (e.g. scrollbar drag or fling) unpins immediately.
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 1350 },
      contentSize: { width: 390, height: 2046 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    expect(nav().isPinnedToTail()).toBe(false);
    expect(tailStates).toEqual([true, false]);

    // Returning to bottom re-pins.
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 1446 },
      contentSize: { width: 390, height: 2046 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    expect(nav().isPinnedToTail()).toBe(true);
    expect(tailStates).toEqual([true, false, true]);

    // Active drag away from bottom unpins even if content grew simultaneously.
    act(() => nav().readerScrolled(true));
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 1446 },
      contentSize: { width: 390, height: 2100 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    expect(nav().isPinnedToTail()).toBe(false);
    unsub();
  } finally {
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('synchronously aligns web scrollTop in syncTailLayout when pinned and never pulls a scrolled-up reader', async () => {
  const prevOS = Platform.OS;
  Object.assign(Platform, { OS: 'web' });
  const domNode = { scrollTop: 1400, scrollHeight: 2046, clientHeight: 600 };
  const list = {
    ...fakeList(),
    getScrollableNode: () => domNode,
    getChildContainerDimensions: () => ({ width: 390, height: 2014 }),
  };
  const { Transcript, nav } = mount(list, {
    decodedId: 'room-web-sync',
    rows: [{ id: 'draft', text: 'draft', timestamp: 1, isUser: false }, { id: 'reply', text: 'reply', timestamp: 2, isUser: false }],
    hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true, messageAnchorId: '',
    finishTargetJump: vi.fn(), flash: vi.fn(), tailPinThreshold: 8, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    act(() => nav().onLoad());
    act(() => nav().syncTailLayout());
    expect(domNode.scrollTop).toBe(1446);
    expect(list.scrollToEnd).not.toHaveBeenCalled();

    // Scrolled-up reader stays in place across subsequent layout commits.
    act(() => nav().readerScrolled(true));
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 800 },
      contentSize: { width: 390, height: 2046 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    act(() => nav().readerScrolled(false));
    domNode.scrollTop = 800;
    domNode.scrollHeight = 2200;
    act(() => nav().syncTailLayout());
    expect(domNode.scrollTop).toBe(800);

    // Returning to the tail re-pins; once reader scrolling settles, draft growth follows again.
    act(() => nav().readerScrolled(true));
    domNode.scrollTop = 1600;
    act(() => nav().observeScroll({
      contentOffset: { x: 0, y: 1600 },
      contentSize: { width: 390, height: 2200 },
      layoutMeasurement: { width: 390, height: 600 },
    }));
    expect(nav().isPinnedToTail()).toBe(true);
    domNode.scrollHeight = 2260;
    act(() => nav().syncTailLayout());
    expect(domNode.scrollTop).toBe(1600);
    act(() => nav().readerScrolled(false));
    act(() => nav().syncTailLayout());
    expect(domNode.scrollTop).toBe(1660);
  } finally {
    Object.assign(Platform, { OS: prevOS });
    if (renderer) await act(async () => renderer.unmount());
  }
});

it('emits Android tail-anchor growth deltas on content growth and suppresses shrink deltas', async () => {
  const prevOS = Platform.OS;
  Object.assign(Platform, { OS: 'android' });
  let childHeight = 5681;
  const list = {
    ...fakeList(),
    getChildContainerDimensions: () => ({ width: 390, height: childHeight }),
  };
  const { Transcript, nav } = mount(list, {
    decodedId: 'room-android-growth',
    rows: [{ id: 'draft', text: 'draft', timestamp: 1, isUser: false }, { id: 'reply', text: 'reply', timestamp: 2, isUser: false }],
    hostIdsRef: { current: new Map() }, surfaceReady: true, openingReady: true, messageAnchorId: '',
    finishTargetJump: vi.fn(), flash: vi.fn(), tailPinThreshold: 8, observeTailPinned: vi.fn(),
  });
  let renderer!: ReactTestRenderer;
  const deltas: number[] = [];
  let unsubscribe: (() => void) | undefined;
  try {
    await act(async () => { renderer = create(<Transcript />); });
    unsubscribe = nav().subscribeTailGrowth((delta) => deltas.push(delta));
    act(() => nav().onLoad());
    // First layout commit seeds the baseline height without emitting a delta.
    act(() => nav().syncTailLayout());
    expect(deltas).toEqual([]);

    // Streaming draft growth emits the exact positive delta.
    childHeight = 5745;
    act(() => nav().syncTailLayout());
    expect(deltas).toEqual([64]);

    // Draft-to-settled shrink does not emit a negative delta, and updates the
    // baseline so subsequent growth emits from the new height.
    childHeight = 5642;
    act(() => nav().syncTailLayout());
    expect(deltas).toEqual([64]);

    // Grow -> already pinned -> send: toNewest() while already pinned keeps the
    // height baseline intact so the newly sent row's growth still emits cleanly.
    childHeight = 5690;
    act(() => nav().syncTailLayout());
    expect(deltas).toEqual([64, 48]);

    const pinEvents: boolean[] = [];
    const unsubPin = nav().subscribeTailPinned((pinned) => pinEvents.push(pinned));
    act(() => nav().toNewest());
    expect(pinEvents).toEqual([true, true]);
    childHeight = 5770;
    act(() => nav().syncTailLayout());
    expect(deltas).toEqual([64, 48, 80]);
    // Sub-threshold fractional growth accumulates against the prior baseline
    // until the combined delta exceeds 0.5 dp rather than drifting short.
    childHeight = 5770.3;
    act(() => nav().syncTailLayout());
    expect(deltas).toEqual([64, 48, 80]);
    childHeight = 5770.7;
    act(() => nav().syncTailLayout());
    expect(deltas.slice(0, 3)).toEqual([64, 48, 80]);
    expect(deltas[3]).toBeCloseTo(0.7, 5);
    unsubPin();
  } finally {
    unsubscribe?.();
    Object.assign(Platform, { OS: prevOS });
    if (renderer) await act(async () => renderer.unmount());
  }
});
