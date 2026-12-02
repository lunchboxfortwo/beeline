import { afterEach, expect, it, vi } from 'vitest';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ChatDisplayMessage } from './room-view-presentation';

const flashMock = vi.hoisted(() => {
  const scrollToOffset = vi.fn();
  return {
    scrollToOffset,
    scrollToIndex: vi.fn(),
    layouts: new Map<number, { x: number; y: number; width: number; height: number; isHeightMeasured: boolean }>(),
    firstItemOffset: 16,
    windowHeight: 600,
    childHeight: 1800,
  };
});

vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView' }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  StyleSheet: {
    flatten: (style: unknown) =>
      !style ? {} : Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : style,
  },
  View: (props: Record<string, unknown>) => React.createElement('view', props),
}));
vi.mock('@shopify/flash-list', async () => {
  const ReactMod = await import('react');
  const FlashList = ReactMod.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
    ReactMod.useImperativeHandle(ref, () => ({
      scrollToOffset: flashMock.scrollToOffset,
      scrollToIndex: flashMock.scrollToIndex,
      getNativeScrollRef: () => ({ scrollTo: vi.fn() }),
      getLayout: (index: number) => flashMock.layouts.get(index),
      getFirstItemOffset: () => flashMock.firstItemOffset,
      getWindowSize: () => ({ width: 390, height: flashMock.windowHeight }),
      getChildContainerDimensions: () => ({ width: 390, height: flashMock.childHeight }),
    }));
    return ReactMod.createElement('flash-list', props);
  });
  return { FlashList };
});
vi.mock('tamagui', () => ({
  YStack: (props: Record<string, unknown>) => React.createElement('y-stack', props),
}));
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { RoomSendList, RoomSendPreview } from './room-send-list';
import { usePhoneTranscriptScroll } from './phone-transcript-scroll';

const msg = (id: string): ChatDisplayMessage => ({ id, text: id, timestamp: 1, isUser: true });

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = undefined;
  }
  flashMock.scrollToOffset.mockClear();
  flashMock.scrollToIndex.mockClear();
  flashMock.layouts.clear();
  flashMock.firstItemOffset = 16;
  flashMock.windowHeight = 600;
  flashMock.childHeight = 1800;
});

it('preserves the opening landing target across mount reset on a cached phone open without an owner rerender', () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const rows = [msg('read-1'), msg('read-2'), msg('unread-1'), msg('unread-2')];
  let y = 0;
  for (const [index, height] of [400, 400, 400, 600].entries()) {
    flashMock.layouts.set(index, { x: 0, y, width: 390, height, isHeightMeasured: true });
    y += height;
  }
  flashMock.childHeight = y;
  const preview = new RoomSendPreview();
  const noop = () => {};
  const hostIdsRef = { current: new Map<string, string>() };
  const rowsRef = { current: rows };
  let renders = 0;
  let phone!: ReturnType<typeof usePhoneTranscriptScroll>;

  function CachedPhoneOpen({ firstUnreadMessageId }: { firstUnreadMessageId: string | null }) {
    renders += 1;
    const roomId = firstUnreadMessageId ? 'room-cached-unread' : 'room-cached-read';
    phone = usePhoneTranscriptScroll({
      enabled: true,
      decodedId: roomId,
      firstUnreadMessageId,
      messageAnchorId: '',
      transcriptMessages: rows,
      transcriptMessagesRef: rowsRef,
      foldedMessages: rows,
      transcriptHostIdsRef: hostIdsRef,
      transcriptJump: null,
      transcriptHistoryStatus: 'idle',
      anchoredSegmentActive: false,
      roomClient: null,
      cacheViewerPubkey: 'reader',
      roomSurface: { room: { id: roomId } },
      jumpToTranscriptMessage: noop,
      loadLatestTranscriptMessages: noop,
      loadOlderTranscriptMessages: noop,
      liveDraftStore: { subscribeCommit: () => noop },
      voiceCallId: null,
      observeTailPinned: noop,
      tailPinThreshold: 32,
      firstRenderRows: 16,
    });
    return (
      <RoomSendList
        ref={phone.flatListRef}
        preview={preview}
        data={rows}
        landing={phone.landing}
        openingLanding={phone.opening}
        renderItem={() => null}
      />
    );
  }

  // Cached unread open: geometry arrives after mount with no second owner render.
  act(() => {
    renderer = create(<CachedPhoneOpen firstUnreadMessageId="unread-1" />);
  });
  expect(renders).toBe(1);
  expect(phone.opening!.activeTarget()).toEqual({ kind: 'message', id: 'unread-1' });
  const list = () => renderer!.root.findByType('flash-list' as never);
  flashMock.scrollToOffset.mockClear();
  act(() => {
    list().props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list().props.onContentSizeChange(390, 1816);
  });
  expect(renders).toBe(1);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 816,
    animated: false,
    skipFirstItemOffset: true,
  });

  // Switching to a cached read room after the user ended the previous landing re-arms tail hold.
  phone.opening!.end();
  flashMock.scrollToOffset.mockClear();
  act(() => {
    renderer!.update(<CachedPhoneOpen firstUnreadMessageId={null} />);
  });
  expect(renders).toBe(2);
  expect(phone.opening!.activeTarget()).toEqual({ kind: 'tail' });
  act(() => {
    list().props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list().props.onContentSizeChange(390, 1816);
  });
  expect(renders).toBe(2);
  expect(flashMock.scrollToOffset).toHaveBeenLastCalledWith({
    offset: 1216,
    animated: false,
    skipFirstItemOffset: true,
  });
});
