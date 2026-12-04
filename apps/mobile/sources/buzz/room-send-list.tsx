import React, { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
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
  const hostWidth = useRef(0);
  const contentHeight = useRef(0);
  const contentWidth = useRef(0);
  const reconciling = useRef(false);
  const reconcileTail = useRef(false);
  const contentReflowed = useRef(false);
  const hasObservedScroll = useRef(false);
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

  const isAtTail = (
    viewportH: number,
    contentH: number,
    insetBottom: number,
    scrollOffset: number,
  ) => {
    const visibleH = Math.max(0, viewportH - insetBottom);
    if (!hasObservedScroll.current || contentH <= visibleH + 1) return true;
    return Math.max(0, contentH - visibleH - scrollOffset) <= keyboardPinThreshold;
  };
  const clearReconcileIfShort = () => {
    if (!reconciling.current || !contentReflowed.current) return;
    const visibleH = Math.max(0, hostHeight.current - inset.current);
    if (contentHeight.current > 0 && contentHeight.current <= visibleH + 1) {
      reconciling.current = false;
      reconcileTail.current = false;
    }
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
      renderScrollComponent: ChatKeyboardScrollView,
      ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView }),
      keyboardLiftBehavior: 'whenAtEnd',
      inverted: false, offset: keyboardOffset,
      onContentInsetChange: (value: { bottom: number }) => {
        const prevInset = inset.current;
        const changed = Math.abs(prevInset - value.bottom) > 0.5;
        inset.current = value.bottom;
        measure();
        if (changed && reconciling.current && reconcileTail.current) {
          onHostShrink?.();
        }
        clearReconcileIfShort();
      },
    })}
    onLayout={(event: Parameters<NonNullable<Props['onLayout']>>[0]) => {
      const { width, height } = event.nativeEvent.layout;
      const prevHeight = hostHeight.current;
      const prevWidth = hostWidth.current;
      const widthChanged = typeof width === 'number' && width > 0 && prevWidth > 0 && Math.abs(prevWidth - width) > 1;
      const heightChanged = prevHeight > 0 && Math.abs(prevHeight - height) > 1;
      const wasAtTail = prevHeight > 0 && isAtTail(prevHeight, contentHeight.current, inset.current, offset.current);
      hostHeight.current = height;
      if (typeof width === 'number' && width > 0) hostWidth.current = width;
      if (widthChanged) {
        // Preserve the reader's pre-rotation tail position across arbitrarily
        // delayed layout, content-size, and inset updates instead of guessing a frame window.
        if (!reconciling.current) reconcileTail.current = wasAtTail;
        reconciling.current = true;
        contentReflowed.current = false;
        if (reconcileTail.current) onHostShrink?.();
        clearReconcileIfShort();
      } else if (heightChanged) {
        if (!reconciling.current || reconcileTail.current) onHostShrink?.();
        clearReconcileIfShort();
      }
      checkSize();
      measure();
      props.onLayout?.(event);
    }}
    onContentSizeChange={(width: number, height: number) => {
      const prevContentHeight = contentHeight.current;
      const prevContentWidth = contentWidth.current;
      contentWidth.current = width;
      contentHeight.current = height;
      checkSize();
      if (reconciling.current && (Math.abs(prevContentHeight - height) > 1 || Math.abs(prevContentWidth - width) > 1)) {
        contentReflowed.current = true;
        if (reconcileTail.current) {
          onHostShrink?.();
          clearReconcileIfShort();
        } else {
          reconciling.current = false;
        }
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
      if (reconciling.current && !moving.current) {
        const visibleH = Math.max(0, native.layoutMeasurement.height - inset.current);
        const dist = Math.max(0, native.contentSize.height - visibleH - native.contentOffset.y);
        const layoutMatches = hostHeight.current <= 0 || Math.abs(native.layoutMeasurement.height - hostHeight.current) <= 1;
        if (reconcileTail.current) {
          if (!contentReflowed.current || !layoutMatches || dist > keyboardPinThreshold) {
            if (layoutMatches && contentReflowed.current) onHostShrink?.();
            return;
          }
          if (Math.abs(native.contentSize.height - contentHeight.current) > 1) return;
          reconciling.current = false;
          reconcileTail.current = false;
        } else {
          if (!layoutMatches || !contentReflowed.current) return;
          reconciling.current = false;
        }
      }
      hasObservedScroll.current = true;
      const height = Math.max(0, native.layoutMeasurement.height - inset.current);
      onScroll?.(!inset.current ? event : { ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
    }}
    onScrollBeginDrag={event => {
      if (settleFrame.current !== false) cancelScheduledAnimationFrame(settleFrame.current);
      reconciling.current = false;
      reconcileTail.current = false;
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
