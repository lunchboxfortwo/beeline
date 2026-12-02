import React, { forwardRef, memo, useCallback, useImperativeHandle, useRef, useState } from 'react';
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { KeyboardChatScrollView } from 'react-native-keyboard-controller';
import { useStore } from 'zustand';
import { AndroidChatScrollView } from '@/ui/grammar-chat-keyboard';
import { ContainedList } from '@/ui/grammar';
import { normalizeContentContainerStyle } from './room-send-list-layout';
import type { TranscriptLanding } from './transcript-landing';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomTranscriptStore } from './room-transcript-store';
import { TranscriptRowIdentity } from './transcript-row-identity';
import { hasCardBody, isPillMessage } from './transcript-pills';

/** Coarse immutable recycling buckets for FlashList cell reuse. */
export type TranscriptItemType = 'prose' | 'pill' | 'activity' | 'card';

/** Classify a transcript row into one of four stable recycling buckets. */
export function transcriptItemType(item: ChatDisplayMessage): TranscriptItemType {
  if (item.pillRun || isPillMessage(item)) return 'pill';
  if (item.isAgentActivity) return 'activity';
  if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) {
    return 'card';
  }
  return 'prose';
}

export type RoomSendListRef = Pick<FlashListRef<string>, 'scrollToOffset' | 'scrollToIndex' | 'scrollToEnd' | 'computeVisibleIndices'>;

type ListScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

type RenderItemFn = (info: {
  item: ChatDisplayMessage;
  index: number;
  separators: { highlight(): void; unhighlight(): void; updateProps(): void };
}) => React.ReactElement | null;

type Props = Omit<FlashListProps<string>, 'data' | 'renderItem' | 'onViewableItemsChanged' | 'onScroll'> & {
  store: RoomTranscriptStore;
  renderItem: RenderItemFn;
  headAligned?: boolean;
  landing?: TranscriptLanding | null;
  keyboardOffset?: number;
  keyboardPinThreshold?: number;
  onVisibleHeightChange?: (height: number) => void;
  onScroll?: (event: ListScrollEvent) => void;
  onViewableItemsChanged?: (info: { viewableItems: ViewToken<ChatDisplayMessage>[]; changed: ViewToken<ChatDisplayMessage>[] }) => void;
};

const separators = { highlight() {}, unhighlight() {}, updateProps() {} };

export const TranscriptCell = memo(function TranscriptCell({ store, rowId, renderItem, index = 0 }: {
  store: RoomTranscriptStore; rowId: string; renderItem: RenderItemFn; index?: number;
}) {
  const row = useStore(store, state => state.rowsById.get(rowId));
  return row ? <TranscriptRowIdentity.Provider value={rowId}>
    {renderItem({ item: row, index, separators })}
  </TranscriptRowIdentity.Provider> : null;
});

export const RoomSendList = forwardRef<RoomSendListRef, Props>(function RoomSendList({
  store, renderItem, headAligned = false, keyboardOffset, keyboardPinThreshold = 24,
  landing, contentContainerStyle, onScroll, onViewableItemsChanged, onVisibleHeightChange,
  onLayout, onContentSizeChange, ...props
}, ref) {
  const list = useRef<FlashListRef<string>>(null);
  const ids = useStore(store, state => state.orderedIds);
  const { container, isHeadAligned } = normalizeContentContainerStyle(contentContainerStyle, headAligned);
  const [viewport, setViewport] = useState({ height: 0, bottomInset: 0 });
  const [readingHistory, setReadingHistory] = useState(false);
  const hostHeight = useRef(0);
  const inset = useRef(0);
  const offset = useRef(0);
  const candidates = useRef<ViewToken<string>[]>([]);
  const visible = useRef(new Map<string, ViewToken<ChatDisplayMessage>>());
  const callbacks = useRef({ onViewableItemsChanged, onVisibleHeightChange });
  callbacks.current = { onViewableItemsChanged, onVisibleHeightChange };

  const publishVisible = useCallback(() => {
    const next = new Map<string, ViewToken<ChatDisplayMessage>>();
    const top = offset.current;
    const bottom = top + hostHeight.current - inset.current;
    const first = list.current?.getFirstItemOffset() ?? 0;
    for (const token of candidates.current) {
      const row = store.getState().rowsById.get(token.item);
      if (!row) continue;
      if (Platform.OS !== 'web') {
        const box = token.index == null ? undefined : list.current?.getLayout(token.index);
        if (!box || first + box.y >= bottom || first + box.y + box.height <= top) continue;
      }
      next.set(token.key, { ...token, item: row });
    }
    const changed = [...next.values()].filter(token => visible.current.get(token.key)?.item !== token.item);
    for (const [key, token] of visible.current) if (!next.has(key)) changed.push({ ...token, isViewable: false });
    visible.current = next;
    if (changed.length) callbacks.current.onViewableItemsChanged?.({ viewableItems: [...next.values()], changed });
  }, [store]);

  const measure = () => {
    const bottomInset = inset.current;
    const height = Math.max(0, hostHeight.current - bottomInset);
    setViewport(previous => previous.height === height && previous.bottomInset === bottomInset
      ? previous : { height, bottomInset });
    callbacks.current.onVisibleHeightChange?.(height);
    publishVisible();
  };
  useImperativeHandle(ref, () => ({
    computeVisibleIndices: () => list.current?.computeVisibleIndices() ?? { startIndex: -1, endIndex: -1 },
    scrollToOffset: params => list.current?.scrollToOffset(params),
    scrollToIndex: async params => { await list.current?.scrollToIndex(params); },
    scrollToEnd: async params => { await list.current?.scrollToEnd(params); },
  }), []);
  const viewabilityChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken<string>[] }) => {
    candidates.current = viewableItems;
    publishVisible();
  }, [publishVisible]);
  const render = useCallback(({ item, index }: { item: string; index: number }) =>
    <TranscriptCell store={store} rowId={item} index={index} renderItem={renderItem} />, [renderItem, store]);
  const target = landing?.kind === 'message' ? ids.indexOf(store.key(landing.id)) : -1;

  return <ContainedList
    {...props}
    key={ids.length === 0 ? 'empty' : 'transcript'}
    list={FlashList<string>}
    ref={list}
    container={container}
    data={ids}
    keyExtractor={(id: string) => id}
    getItemType={(id: string) => {
      const row = store.getState().rowsById.get(id);
      return row ? transcriptItemType(row) : 'prose';
    }}
    renderItem={render}
    initialScrollIndex={target >= 0 ? target : isHeadAligned && ids.length ? ids.length - 1 : undefined}
    maintainVisibleContentPosition={{
      startRenderingFromBottom: ids.length > 0 && !isHeadAligned && target < 0,
      autoscrollToBottomThreshold: viewport.height > 0 ? Math.min(1, keyboardPinThreshold / viewport.height) : 0,
      autoscrollBottomInset: viewport.bottomInset,
      animateAutoScrollToBottom: false,
    }}
    {...(Platform.OS !== 'web' && {
      renderScrollComponent: KeyboardChatScrollView,
      ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView }),
      keyboardLiftBehavior: readingHistory ? 'never' : 'whenAtEnd',
      inverted: false, offset: keyboardOffset,
      onContentInsetChange: (value: { bottom: number }) => {
        inset.current = value.bottom;
        measure();
      },
    })}
    onLayout={(event: Parameters<NonNullable<Props['onLayout']>>[0]) => {
      hostHeight.current = event.nativeEvent.layout.height;
      measure();
      onLayout?.(event);
    }}
    onContentSizeChange={(width: number, height: number) => {
      onContentSizeChange?.(width, height);
    }}
    onScroll={(event: ListScrollEvent) => {
      const native = event.nativeEvent;
      if (Platform.OS === 'ios' && native.contentInset && inset.current !== native.contentInset.bottom) {
        inset.current = native.contentInset.bottom;
        measure();
      }
      offset.current = native.contentOffset.y;
      const height = Math.max(0, native.layoutMeasurement.height - inset.current);
      setReadingHistory(native.contentSize.height - height - offset.current > keyboardPinThreshold);
      onScroll?.({ ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
      publishVisible();
    }}
    onViewableItemsChanged={viewabilityChanged}
  />;
});
