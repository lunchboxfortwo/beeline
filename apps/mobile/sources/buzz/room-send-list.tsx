import React, { forwardRef, memo, useCallback, useImperativeHandle, useRef, useState } from 'react';
import { View, Platform, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native';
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
}) => React.ReactElement | null;

type Props = Omit<FlashListProps<string>, 'data' | 'renderItem' | 'onViewableItemsChanged' | 'onScroll'> & {
  store: RoomTranscriptStore;
  renderItem: RenderItemFn;
  headAligned?: boolean;
  landing?: TranscriptLanding | null;
  keyboardOffset?: number;
  keyboardPinThreshold?: number;
  onHostShrink?: () => void;
  isLandingHeld?: () => boolean;
  onIntrinsicHeightChange?: (height: number) => void;
  onVisibleHeightChange?: (height: number) => void;
  onScroll?: (event: ListScrollEvent) => void;
  onViewableItemsChanged?: (info: { viewableItems: ViewToken<ChatDisplayMessage>[]; changed: ViewToken<ChatDisplayMessage>[] }) => void;
};

export const TranscriptCell = memo(function TranscriptCell({ store, rowId, renderItem }: {
  store: RoomTranscriptStore; rowId: string; renderItem: RenderItemFn;
}) {
  const row = useStore(store, state => state.rowsById.get(rowId));
  return row ? <TranscriptRowIdentity.Provider value={rowId}>
    {renderItem({ item: row })}
  </TranscriptRowIdentity.Provider> : null;
});

export const RoomSendList = forwardRef<RoomSendListRef, Props>(function RoomSendList({
  store, renderItem, headAligned = false, keyboardOffset, keyboardPinThreshold = 24,
  landing, contentContainerStyle, onScroll, onViewableItemsChanged, onVisibleHeightChange,
  onLayout, onContentSizeChange, onIntrinsicHeightChange, onHostShrink, isLandingHeld, ListFooterComponent, ...props
}, ref) {
  const list = useRef<FlashListRef<string>>(null);
  const ids = useStore(store, state => state.orderedIds);
  const { container, isHeadAligned, tailPad } = normalizeContentContainerStyle(contentContainerStyle, headAligned, !ids.length);
  const [footerHeight, setFooterHeight] = useState(0);
  const trailingOffset = tailPad + (ListFooterComponent ? footerHeight : 0);
  const hostHeight = useRef(0);
  const inset = useRef(0);
  const offset = useRef(0);
  const candidates = useRef<ViewToken<string>[]>([]);
  const visible = useRef(new Map<string, ViewToken<ChatDisplayMessage>>());
  const callbacks = useRef({ onViewableItemsChanged, onVisibleHeightChange });
  callbacks.current = { onViewableItemsChanged, onVisibleHeightChange };

  const target = landing?.kind === 'message' ? ids.indexOf(store.key(landing.id)) : -1;
  const bottomAligned = landing !== null && ids.length > 0 && !isHeadAligned && target < 0;
  const publishVisible = useCallback(() => {
    const previous = visible.current;
    const top = offset.current;
    const bottom = top + hostHeight.current - inset.current;
    const clipped = inset.current > 0 && Platform.OS !== 'web';
    const first = clipped && list.current ? list.current.getFirstItemOffset() + list.current.getAdjustmentMargin() : 0;
    const rows = store.getState().rowsById;
    let count = 0;
    let changedBounds = false;
    const inViewport = (token: ViewToken<string>) => {
      if (!rows.has(token.item)) return false;
      if (!clipped) return true;
      const box = token.index == null ? undefined : list.current?.getLayout(token.index);
      return box && first + box.y < bottom && first + box.y + box.height > top;
    };
    for (const token of candidates.current) {
      if (!inViewport(token)) continue;
      count++;
      const prior = previous.get(token.key);
      const row = rows.get(token.item)!;
      if (!prior || (prior.item !== row && !(row.isAgentDraft || row.isAgentLiveTurn || row.isAgentActivity))) changedBounds = true;
    }
    if (!changedBounds && count === previous.size) return;
    const next = new Map<string, ViewToken<ChatDisplayMessage>>();
    const changed: ViewToken<ChatDisplayMessage>[] = [];
    for (const token of candidates.current) {
      if (!inViewport(token)) continue;
      const current = { ...token, item: rows.get(token.item)! };
      next.set(token.key, current);
      if (previous.get(token.key)?.item !== current.item) changed.push(current);
    }
    for (const [key, token] of previous) if (!next.has(key)) changed.push({ ...token, isViewable: false });
    visible.current = next;
    callbacks.current.onViewableItemsChanged?.({ viewableItems: [...next.values()], changed });
  }, [store]);

  const measure = () => {
    const height = Math.max(0, hostHeight.current - inset.current);
    callbacks.current.onVisibleHeightChange?.(height);
    publishVisible();
  };
  useImperativeHandle(ref, () => ({
    computeVisibleIndices: () => list.current?.computeVisibleIndices() ?? { startIndex: -1, endIndex: -1 },
    scrollToOffset: params => list.current?.scrollToOffset(params),
    scrollToIndex: async params => {
      // FlashList adds viewOffset to the chronological scroll coordinate.
      const viewOffset = (params.viewOffset ?? 0) + inset.current * (params.viewPosition ?? 0);
      await list.current?.scrollToIndex(viewOffset ? { ...params, viewOffset } : params);
    },
    scrollToEnd: async params => { await list.current?.scrollToEnd(params); },
  }), []);
  const viewabilityChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken<string>[] }) => {
    candidates.current = viewableItems;
    publishVisible();
  }, [publishVisible]);
  const render = useCallback(({ item }: { item: string }) =>
    <TranscriptCell store={store} rowId={item} renderItem={renderItem} />, [renderItem, store]);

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
    initialScrollIndex={target >= 0 ? target : landing !== null && isHeadAligned && ids.length ? ids.length - 1 : undefined}
    maintainVisibleContentPosition={{
      startRenderingFromBottom: bottomAligned,
      trailingOffset,
      get autoscrollToBottomThreshold() {
        if (landing === null || isLandingHeld?.()) return -1;
        const height = hostHeight.current - inset.current;
        return height > 0 ? Math.min(1, keyboardPinThreshold / height) : 0;
      },
      get autoscrollBottomInset() { return inset.current; },
      animateAutoScrollToBottom: false,
    }}
    {...(Platform.OS !== 'web' && {
      renderScrollComponent: KeyboardChatScrollView,
      ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView }),
      keyboardLiftBehavior: 'whenAtEnd',
      inverted: false, offset: keyboardOffset,
      onContentInsetChange: (value: { bottom: number }) => {
        inset.current = value.bottom;
        measure();
      },
    })}
    onLayout={(event: Parameters<NonNullable<Props['onLayout']>>[0]) => {
      const height = event.nativeEvent.layout.height;
      const shrink = hostHeight.current > height;
      hostHeight.current = height;
      if (shrink) onHostShrink?.();
      measure();
      onLayout?.(event);
    }}
    onContentSizeChange={(width: number, height: number) => {
      onIntrinsicHeightChange?.(height - (list.current?.getAdjustmentMargin() ?? 0));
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
      onScroll?.({ ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
      if (inset.current) publishVisible();
    }}
    ListFooterComponent={ListFooterComponent ? <View onLayout={event => setFooterHeight(event.nativeEvent.layout.height)}>
      {typeof ListFooterComponent === 'function' ? <ListFooterComponent /> : ListFooterComponent}
    </View> : null}
    onViewableItemsChanged={viewabilityChanged}
  />;
});
