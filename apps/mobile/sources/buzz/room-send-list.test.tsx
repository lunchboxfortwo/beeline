import { afterEach, expect, it, vi } from 'vitest';
import React from 'react';
// @ts-expect-error react-test-renderer has no declarations in this workspace.
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { ChatDisplayMessage } from './room-view-presentation';

const flashMock = vi.hoisted(() => {
  const nativeScrollTo = vi.fn();
  const nativeScrollHost = {
    scrollTo: (...args: unknown[]) => nativeScrollTo(...args),
  };
  const scrollToOffset = vi.fn((params: { offset: number; animated?: boolean }) => {
    nativeScrollHost.scrollTo({ x: 0, y: params.offset, animated: Boolean(params.animated) });
  });
  return {
    nativeScrollTo,
    nativeScrollHost,
    scrollToOffset,
    scrollToIndex: vi.fn(),
    mounts: [] as Array<{ initialScrollIndex: number | undefined; dataLength: number; isInitialScrollComplete: boolean }>,
    layouts: new Map<number, { x: number; y: number; width: number; height: number; isHeightMeasured: boolean }>(),
    firstItemOffset: 16,
    windowHeight: 600,
    childHeight: 1744,
  };
});

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native-keyboard-controller', () => ({ KeyboardChatScrollView: 'KeyboardChatScrollView' }));
vi.mock('react-native', () => ({
  Platform: platform,
  StyleSheet: {
    flatten: (style: unknown) => {
      if (!style) return {};
      if (Array.isArray(style)) return Object.assign({}, ...style.filter(Boolean));
      return style;
    },
  },
  View: (props: Record<string, unknown>) => React.createElement('view', props),
}));

vi.mock('@shopify/flash-list', async () => {
  const ReactMod = await import('react');
  const FlashList = ReactMod.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
    const mountRecordRef = ReactMod.useRef<
      { initialScrollIndex: number | undefined; dataLength: number; isInitialScrollComplete: boolean } | null
    >(null);
    if (!mountRecordRef.current) {
      const initialScrollIndex = props.initialScrollIndex as number | undefined;
      const data = (props.data as unknown[] | undefined) ?? [];
      mountRecordRef.current = {
        initialScrollIndex,
        dataLength: data.length,
        // Mirrors RecyclerViewManager constructor line 52:
        // `this.isInitialScrollComplete = this.getInitialScrollIndex() === undefined`.
        isInitialScrollComplete: initialScrollIndex === undefined,
      };
      flashMock.mounts.push(mountRecordRef.current);
    }
    ReactMod.useImperativeHandle(ref, () => ({
      scrollToOffset: flashMock.scrollToOffset,
      scrollToIndex: flashMock.scrollToIndex,
      getNativeScrollRef: () => flashMock.nativeScrollHost,
      getLayout: (index: number) => flashMock.layouts.get(index),
      getFirstItemOffset: () => flashMock.firstItemOffset,
      getWindowSize: () => ({ width: 390, height: flashMock.windowHeight }),
      getChildContainerDimensions: () => ({ width: 390, height: flashMock.childHeight }),
    }));
    const render = props.renderItem as (info: { item: string; index: number }) => React.ReactNode;
    return ReactMod.createElement('flash-list', props, (props.data as string[]).map((item, index) => ReactMod.createElement(ReactMod.Fragment, { key: item }, render({ item, index }))));
  });
  return { FlashList };
});

vi.mock('tamagui', () => ({
  YStack: (props: Record<string, unknown>) => React.createElement('y-stack', props),
}));
vi.mock('lucide-react-native', async () => (await import('@/ui/screens/transcript/grammar-hosts.test-support')).lucideHosts());
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { RoomSendList } from './room-send-list';
import { createRoomTranscriptStore } from './room-transcript-store';

const message = (id: string, text = id): ChatDisplayMessage => ({
  id,
  text,
  timestamp: 1,
  isUser: true,
});

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  if (renderer) {
    act(() => renderer!.unmount());
    renderer = undefined;
  }
  flashMock.nativeScrollTo.mockClear();
  flashMock.nativeScrollHost.scrollTo = (...args: unknown[]) => flashMock.nativeScrollTo(...args);
  flashMock.scrollToOffset.mockClear();
  flashMock.scrollToIndex.mockClear();
  flashMock.mounts.length = 0;
  flashMock.layouts.clear();
  flashMock.firstItemOffset = 16;
  flashMock.windowHeight = 600;
  flashMock.childHeight = 1744;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('updates streaming text without rendering a sibling or changing the list order', () => {
  const store = createRoomTranscriptStore();
  const prose = message('prose');
  const draft = message('draft');
  store.projectTranscriptRows([prose, draft]);
  const renderItem = vi.fn(({ item }: { item: ChatDisplayMessage }) => React.createElement('row', null, item.text));
  act(() => { renderer = create(<RoomSendList store={store} renderItem={renderItem} />); });
  const list = () => renderer!.root.findByType('flash-list' as never);
  const ids = list().props.data;
  renderItem.mockClear();
  act(() => store.projectTranscriptRows([prose, { ...draft, text: 'streamed' }]));
  expect(list().props.data).toBe(ids);
  expect(renderItem.mock.calls.map(([{ item }]) => item.id)).toEqual(['draft']);
  expect(renderer!.root.findAllByType('row').map((node: any) => node.children[0])).toEqual(['prose', 'streamed']);
});

it.each([600, 1600])('keeps the follow boundary at the same distance in a %i point viewport', height => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('tail')]);
  const view = (headAligned: boolean) => <RoomSendList store={store} headAligned={headAligned} keyboardPinThreshold={32} renderItem={() => null} />;
  act(() => { renderer = create(view(false)); });
  const list = () => renderer!.root.findByType('flash-list' as never);
  act(() => list().props.onLayout({ nativeEvent: { layout: { height } } }));
  const config = list().props.maintainVisibleContentPosition;
  expect(config.startRenderingFromBottom).toBe(true);
  expect(config.animateAutoScrollToBottom).toBe(false);
  const distance = height * config.autoscrollToBottomThreshold;
  expect(31 <= distance).toBe(true);
  expect(33 <= distance).toBe(false);
  act(() => renderer!.update(view(true)));
  expect(list().props.maintainVisibleContentPosition.startRenderingFromBottom).toBe(false);
});

it('clips native visibility at the keyboard inset and restores the tail on dismissal', () => {
  const store = createRoomTranscriptStore();
  store.projectTranscriptRows([message('upper'), message('lower')]);
  flashMock.firstItemOffset = 0;
  for (const [index, y] of [100, 400].entries()) {
    flashMock.layouts.set(index, { x: 0, y, width: 300, height: 60, isHeightMeasured: true });
  }
  const visible = vi.fn();
  act(() => { renderer = create(<RoomSendList store={store} renderItem={() => null} onViewableItemsChanged={visible} />); });
  const list = renderer!.root.findByType('flash-list' as never);
  const tokens = ['upper', 'lower'].map((id, index) => ({ item: id, key: id, index, isViewable: true }));
  act(() => {
    list.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
    list.props.onViewableItemsChanged({ viewableItems: tokens, changed: tokens });
    list.props.onContentInsetChange({ bottom: 250 });
  });
  expect(visible.mock.lastCall?.[0].viewableItems.map((t: any) => t.item.id)).toEqual(['upper']);
  act(() => list.props.onContentInsetChange({ bottom: 0 }));
  expect(visible.mock.lastCall?.[0].viewableItems.map((t: any) => t.item.id)).toEqual(['upper', 'lower']);
});
