import { createRoomTranscriptStore } from './room-transcript-store';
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
    scrollToEnd: vi.fn(),
    layouts: new Map<number, { x: number; y: number; width: number; height: number; isHeightMeasured: boolean }>(),
    firstItemOffset: 16,
    windowHeight: 600,
    childHeight: 1800,
  };
});

vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView' }));
vi.mock('react-native', () => ({
  Keyboard: { addListener: () => ({ remove() {} }) },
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
      scrollToEnd: flashMock.scrollToEnd,
      scrollToOffset: flashMock.scrollToOffset,
      scrollToIndex: flashMock.scrollToIndex,
      getNativeScrollRef: () => ({ scrollTo: vi.fn() }),
      getLayout: (index: number) => flashMock.layouts.get(index),
      getAdjustmentMargin: () => 0,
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

import { RoomSendList } from './room-send-list';
import { usePhoneTranscriptScroll } from './use-transcript-navigation';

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
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows(rows);
  const noop = () => {};
  const hostIdsRef = { current: new Map<string, string>() };
  const rowsRef = { current: rows };
  let renders = 0;
  let phone!: ReturnType<typeof usePhoneTranscriptScroll>;

  function CachedPhoneOpen({ firstUnreadMessageId, messages = rows }: { firstUnreadMessageId: string | null; messages?: typeof rows }) {
    rowsRef.current = messages;
    renders += 1;
    const roomId = firstUnreadMessageId ? 'room-cached-unread' : 'room-cached-read';
    phone = usePhoneTranscriptScroll({
      enabled: true,
      decodedId: roomId,
      transcriptMessages: messages,
      transcriptMessagesRef: rowsRef,
      transcriptHostIdsRef: hostIdsRef,
      voiceCallId: null,
      observeTailPinned: noop,
      tailPinThreshold: 32,
      notification: {
        messageAnchorId: '',
        jumpToTranscriptMessage: noop,
      },
      history: {
        hasAuthoritativeRead: true,
        roomClient: null,
        cacheViewerPubkey: 'reader',
        roomSurface: { room: { id: roomId } },
        loadLatestTranscriptMessages: noop,
        loadOlderTranscriptMessages: noop,
      },
    });
    return (
      <RoomSendList
        ref={phone.flatListRef}
        store={store}
        landing={phone.landing}
        onHostShrink={phone.controller.followNow}
        renderItem={() => null}
      />
    );
  }

  // Cached unread open: geometry arrives after mount with no second owner render.
  act(() => {
    renderer = create(<CachedPhoneOpen firstUnreadMessageId="unread-1" />);
  });
  expect(renders).toBe(1);
  const list = renderer!.root.findByType('flash-list' as never);
  expect(list.props.maintainVisibleContentPosition.startRenderingFromBottom).toBe(true);
  act(() => list.props.onLayout({ nativeEvent: { layout: { height: 600 } } }));
  expect(flashMock.scrollToOffset).not.toHaveBeenCalled();
  flashMock.scrollToEnd.mockClear();
  act(() => list.props.onLayout({ nativeEvent: { layout: { height: 520 } } }));
  expect(flashMock.scrollToEnd).toHaveBeenCalledOnce();
  act(() => phone.observePhoneTailOffset(100));
  act(() => list.props.onLayout({ nativeEvent: { layout: { width: 390, height: 450 } } }));
  expect(flashMock.scrollToEnd).toHaveBeenCalledOnce();
  // Rotating while scrolled up in history must not yank the reader back to the bottom.
  act(() => {
    list.props.onLayout({ nativeEvent: { layout: { width: 815, height: 220 } } });
    list.props.onContentSizeChange(815, 1200);
    list.props.onLayout({ nativeEvent: { layout: { width: 390, height: 600 } } });
    list.props.onContentSizeChange(390, 2200);
  });
  expect(flashMock.scrollToEnd).toHaveBeenCalledOnce();
  act(() => list.props.onContentInsetChange({ bottom: 180 }));
  void phone.flatListRef.current!.scrollToIndex({ index: 2, viewPosition: 0.5 });
  expect(flashMock.scrollToIndex).toHaveBeenCalledWith({ index: 2, viewPosition: 0.5, viewOffset: 90 });
  flashMock.scrollToEnd.mockClear();

  phone.controller.request({ kind: 'newest', untilRowId: 'sending' });
  const next = [...rows, msg('sending')];
  act(() => {
    store.projectTranscriptRows(next);
    renderer!.update(<CachedPhoneOpen firstUnreadMessageId="unread-1" messages={next} />);
  });
  expect(flashMock.scrollToEnd).toHaveBeenCalled();
  expect(phone.controller.active()).toBeNull();
});
