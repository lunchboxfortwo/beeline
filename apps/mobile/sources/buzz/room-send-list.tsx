import React, { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Keyboard, Platform, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native';
import { YStack } from 'tamagui';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { useStore } from 'zustand';
import { AndroidChatScrollView, ChatKeyboardScrollView } from '@/ui/grammar-chat-keyboard';
import { Btn, HEIGHT, T, ContainedList, STEP } from '@/ui/grammar';
import { scheduleAnimationFrame, cancelScheduledAnimationFrame } from './host-scheduler';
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

type Props = Omit<FlashListProps<string>, 'data' | 'renderItem' | 'onViewableItemsChanged' | 'onScroll' | 'contentContainerStyle'> & {
  store: RoomTranscriptStore;
  renderItem: RenderItemFn;
  headAligned?: boolean;
  tailPadding?: number;
  landing?: TranscriptLanding | null;
  keyboardOffset?: number;
  keyboardPinThreshold?: number;
  onHostShrink?: () => void;
  isLandingHeld?: () => boolean;
  loadEarlier?: () => void;
  onVisibleHeightChange?: (height: number) => void;
  onScroll?: (event: ListScrollEvent) => void;
  onViewableItemsChanged?: (info: { viewableItems: ViewToken<ChatDisplayMessage>[] }) => void;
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
  landing, tailPadding = STEP['4'], onScroll, onViewableItemsChanged, onVisibleHeightChange,
  loadEarlier, onHostShrink, isLandingHeld, ListFooterComponent, ListHeaderComponent, ...props
}, ref) {
  const list = useRef<FlashListRef<string>>(null);
  const ids = useStore(store, state => state.orderedIds);
  const [footerHeight, setFooterHeight] = useState(0);
  const trailingOffset = tailPadding + (ListFooterComponent ? footerHeight : 0);
  const hostHeight = useRef(0);
  const hostWidth = useRef(0);
  const contentHeight = useRef(0);
  const reflowing = useRef(false);
  const reflowFrame = useRef<number | false>(false);
  const [short, setShort] = useState(false);
  const showEarlier = Boolean(loadEarlier && short);
  function checkSize() {
    if (!loadEarlier || !contentHeight.current || !hostHeight.current) return;
    const intrinsic = contentHeight.current - (list.current?.getAdjustmentMargin() ?? 0);
    setShort(intrinsic - (showEarlier ? HEIGHT.control : 0) <= hostHeight.current + 1);
  }
  const inset = useRef(0);
  const moving = useRef(false);
  const settleFrame = useRef<number | false>(false);
  const offset = useRef(0);
  const candidates = useRef<ViewToken<string>[]>([]);
  const callbacks = useRef({ onViewableItemsChanged, onVisibleHeightChange });
  callbacks.current = { onViewableItemsChanged, onVisibleHeightChange };

  const target = landing?.kind === 'message' ? ids.indexOf(store.key(landing.id)) : -1;
  const tailLanding = landing !== null && ids.length > 0 && target < 0;
  const bottomAligned = tailLanding && !headAligned;
  const publishVisible = useCallback(() => {
    if (moving.current || !callbacks.current.onViewableItemsChanged) return;
    const top = offset.current;
    const bottom = top + hostHeight.current - inset.current;
    const clipped = inset.current > 0 && Platform.OS !== 'web';
    const first = clipped && list.current ? list.current.getFirstItemOffset() + list.current.getAdjustmentMargin() : 0;
    const rows = store.getState().rowsById;
    const viewableItems: ViewToken<ChatDisplayMessage>[] = [];
    for (const token of candidates.current) {
      const row = rows.get(token.item);
      if (!row) continue;
      if (clipped) {
        const box = token.index == null ? undefined : list.current?.getLayout(token.index);
        if (!box || first + box.y >= bottom || first + box.y + box.height <= top) continue;
      }
      viewableItems.push({ ...token, item: row });
    }
    callbacks.current.onViewableItemsChanged({ viewableItems });
  }, [store]);

  useEffect(() => {
    const shown = Platform.OS !== 'web' && Keyboard.addListener('keyboardDidShow', publishVisible);
    const hidden = Platform.OS !== 'web' && Keyboard.addListener('keyboardDidHide', publishVisible);
    return () => {
      if (shown) shown.remove();
      if (hidden) hidden.remove();
      if (settleFrame.current !== false) cancelScheduledAnimationFrame(settleFrame.current);
      if (reflowFrame.current !== false) cancelScheduledAnimationFrame(reflowFrame.current);
    };
  }, [publishVisible]);

  const scheduleReflowSettle = (frames = 3) => {
    if (reflowFrame.current !== false) cancelScheduledAnimationFrame(reflowFrame.current);
    const step = (remaining: number) => {
      const frame = scheduleAnimationFrame(() => {
        if (remaining > 1) {
          step(remaining - 1);
          return;
        }
        reflowFrame.current = false;
        reflowing.current = false;
      });
      reflowFrame.current = frame;
      if (frame === false) reflowing.current = false;
    };
    step(frames);
  };
  const settle = () => {
    settleFrame.current = false;
    moving.current = false;
    publishVisible();
  };
  const measure = () => {
    const height = Math.max(0, hostHeight.current - inset.current);
    callbacks.current.onVisibleHeightChange?.(height);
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
    container={{
      paddingHorizontal: STEP['4'],
      paddingTop: STEP['4'],
      paddingBottom: tailPadding,
      ...(ids.length === 0 && { flexGrow: 1 }),
    }}
    data={ids}
    keyExtractor={(id: string) => id}
    getItemType={(id: string) => {
      const row = store.getState().rowsById.get(id);
      return row ? transcriptItemType(row) : 'prose';
    }}
    renderItem={render}
    initialScrollIndex={target >= 0 ? target : landing !== null && headAligned && ids.length ? ids.length - 1 : undefined}
    maintainVisibleContentPosition={{
      startRenderingFromBottom: bottomAligned,
      get initialScrollToEnd() { return tailLanding && !isLandingHeld?.(); },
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
      renderScrollComponent: ChatKeyboardScrollView,
      ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView }),
      keyboardLiftBehavior: 'whenAtEnd',
      inverted: false, offset: keyboardOffset,
      onContentInsetChange: (value: { bottom: number }) => {
        const changed = Math.abs(inset.current - value.bottom) > 0.5;
        inset.current = value.bottom;
        measure();
        if (changed && reflowing.current) {
          onHostShrink?.();
          scheduleReflowSettle();
        }
      },
    })}
    onLayout={(event: Parameters<NonNullable<Props['onLayout']>>[0]) => {
      const { width, height } = event.nativeEvent.layout;
      const prevHeight = hostHeight.current;
      const prevWidth = hostWidth.current;
      const widthChanged = typeof width === 'number' && width > 0 && prevWidth > 0 && Math.abs(prevWidth - width) > 1;
      const heightChanged = prevHeight > 0 && Math.abs(prevHeight - height) > 1;
      hostHeight.current = height;
      if (typeof width === 'number' && width > 0) hostWidth.current = width;
      if (widthChanged) {
        reflowing.current = true;
        scheduleReflowSettle();
        onHostShrink?.();
      } else if (heightChanged) {
        onHostShrink?.();
      }
      checkSize();
      measure();
      props.onLayout?.(event);
    }}
    onContentSizeChange={(width: number, height: number) => {
      const prevContentHeight = contentHeight.current;
      contentHeight.current = height;
      checkSize();
      if (reflowing.current && Math.abs(prevContentHeight - height) > 1) {
        onHostShrink?.();
        scheduleReflowSettle();
      }
      props.onContentSizeChange?.(width, height);
    }}
    onScroll={(event: ListScrollEvent) => {
      const native = event.nativeEvent;
      if (Platform.OS === 'ios' && native.contentInset && inset.current !== native.contentInset.bottom) {
        inset.current = native.contentInset.bottom;
        measure();
      }
      offset.current = native.contentOffset.y;
      if (reflowing.current && !moving.current) return;
      const height = Math.max(0, native.layoutMeasurement.height - inset.current);
      onScroll?.(!inset.current ? event : { ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
    }}
    onScrollBeginDrag={event => {
      if (settleFrame.current !== false) cancelScheduledAnimationFrame(settleFrame.current);
      if (reflowFrame.current !== false) cancelScheduledAnimationFrame(reflowFrame.current);
      reflowFrame.current = false;
      reflowing.current = false;
      moving.current = true;
      props.onScrollBeginDrag?.(event);
    }}
    onScrollEndDrag={event => {
      props.onScrollEndDrag?.(event);
      const velocity = event.nativeEvent.velocity?.y;
      if (velocity !== undefined && Math.abs(velocity) <= 0.01) settle();
      else if ((settleFrame.current = scheduleAnimationFrame(settle)) === false) settle();
    }}
    onMomentumScrollBegin={event => {
      if (settleFrame.current !== false) cancelScheduledAnimationFrame(settleFrame.current);
      moving.current = true;
      props.onMomentumScrollBegin?.(event);
    }}
    onMomentumScrollEnd={event => {
      props.onMomentumScrollEnd?.(event);
      settle();
    }}
    ListHeaderComponent={showEarlier ? <>
      <Btn
        kind="quiet"
        height={HEIGHT.control}
        label="Load earlier messages"
        onPress={() => {
          list.current?.cancelTailLanding?.();
          loadEarlier?.();
        }}
        testID="load-earlier-messages"
      >
        <T v="meta" color="secondary">Load earlier messages</T>
      </Btn>
      {typeof ListHeaderComponent === 'function' ? <ListHeaderComponent /> : ListHeaderComponent}
    </> : ListHeaderComponent}
    ListFooterComponent={ListFooterComponent ? <YStack onLayout={event => setFooterHeight(event.nativeEvent.layout.height)}>
      {typeof ListFooterComponent === 'function' ? <ListFooterComponent /> : ListFooterComponent}
    </YStack> : null}
    onViewableItemsChanged={viewabilityChanged}
  />;
});
