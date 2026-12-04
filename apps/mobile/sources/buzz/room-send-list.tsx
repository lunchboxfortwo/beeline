import React, { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Keyboard, Platform, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native';
import { YStack } from 'tamagui';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { KeyboardChatScrollView } from 'react-native-keyboard-controller';
import { useStore } from 'zustand';
import { AndroidChatScrollView } from '@/ui/grammar-chat-keyboard';
import { Btn, HEIGHT, T, ContainedList, STEP } from '@/ui/grammar';
import { scheduleAnimationFrame, cancelScheduledAnimationFrame } from './host-scheduler';
import type { TranscriptLanding } from './transcript-landing';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomTranscriptStore } from './room-transcript-store';
import { TranscriptRowIdentity } from './transcript-row-identity';
import { TranscriptRowCellProvider, transcriptRowLeadingOffset, useTranscriptRowCell } from './transcript-row-lead';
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
  const cell = useTranscriptRowCell(rowId);
  return row ? <TranscriptRowIdentity.Provider value={rowId}>
    <TranscriptRowCellProvider value={cell}>
      <YStack ref={cell.setCell as never} collapsable={false}>{renderItem({ item: row })}</YStack>
    </TranscriptRowCellProvider>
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
  const contentHeight = useRef(0);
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
  const callbacks = useRef({ onViewableItemsChanged, onVisibleHeightChange, isLandingHeld });
  callbacks.current = { onViewableItemsChanged, onVisibleHeightChange, isLandingHeld };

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
    };
  }, [publishVisible]);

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

  const isEmpty = ids.length === 0;
  const container = useMemo(() => ({
    paddingHorizontal: STEP['4'],
    paddingTop: STEP['4'],
    paddingBottom: tailPadding,
    ...(isEmpty && { flexGrow: 1 }),
  }), [tailPadding, isEmpty]);
  const maintainVisibleContentPosition = useMemo(() => ({
    startRenderingFromBottom: bottomAligned,
    get initialScrollToEnd() { return tailLanding && !callbacks.current.isLandingHeld?.(); },
    trailingOffset,
    get autoscrollToBottomThreshold() {
      if (landing === null || callbacks.current.isLandingHeld?.()) return -1;
      const height = hostHeight.current - inset.current;
      return height > 0 ? Math.min(1, keyboardPinThreshold / height) : 0;
    },
    get autoscrollBottomInset() { return inset.current; },
    animateAutoScrollToBottom: false,
    getItemLeadingOffset: transcriptRowLeadingOffset,
  }), [bottomAligned, tailLanding, trailingOffset, landing, keyboardPinThreshold]);

  return <ContainedList
    {...props}
    key={isEmpty ? 'empty' : 'transcript'}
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
    initialScrollIndex={target >= 0 ? target : landing !== null && headAligned && ids.length ? ids.length - 1 : undefined}
    maintainVisibleContentPosition={maintainVisibleContentPosition}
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
      checkSize();
      measure();
      props.onLayout?.(event);
    }}
    onContentSizeChange={(width: number, height: number) => {
      contentHeight.current = height;
      checkSize();
      props.onContentSizeChange?.(width, height);
    }}
    onScroll={(event: ListScrollEvent) => {
      const native = event.nativeEvent;
      if (Platform.OS === 'ios' && native.contentInset && inset.current !== native.contentInset.bottom) {
        inset.current = native.contentInset.bottom;
        measure();
      }
      offset.current = native.contentOffset.y;
      const height = Math.max(0, native.layoutMeasurement.height - inset.current);
      onScroll?.(!inset.current ? event : { ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
    }}
    onScrollBeginDrag={event => {
      if (settleFrame.current !== false) cancelScheduledAnimationFrame(settleFrame.current);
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
