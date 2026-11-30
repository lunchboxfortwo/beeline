import React, {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  type ViewToken,
} from 'react-native';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { YStack } from 'tamagui';
import { ContainedList } from '@/ui/grammar';
import type { ChatDisplayMessage } from './room-view-presentation';

type PendingSend = { message: ChatDisplayMessage; key: string };

/**
 * Ephemeral single-pass optimistic send holder. The provisional message appends
 * directly into the chronological transcript data under a stable key; when the
 * signed outbox/server row arrives it inherits that exact key in-place without
 * mounting a separate header preview cell or waiting on a two-step handoff.
 */
export class RoomSendPreview {
  private value: PendingSend | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly keys = new Map<string, string>();
  private disposed = false;

  activate(): void {
    this.disposed = false;
  }

  snapshot = () => this.value;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private publish() {
    for (const listener of this.listeners) listener();
  }

  show(message: ChatDisplayMessage): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.keys.set(message.id, message.id);
    this.value = {
      message: { ...message, isPendingSend: true, isNew: false },
      key: message.id,
    };
    this.publish();
    return Promise.resolve();
  }

  reconcile(from: string, to: string): void {
    if (this.value?.message.id !== from) return;
    this.keys.set(to, this.value.key);
    this.value = { ...this.value, message: { ...this.value.message, id: to } };
    this.publish();
  }

  key(id: string): string {
    return this.keys.get(id) ?? id;
  }

  retainKeys(ids: ReadonlySet<string>): void {
    for (const id of this.keys.keys()) {
      if (!ids.has(id) && this.value?.message.id !== id) this.keys.delete(id);
    }
  }

  remove(id: string): void {
    if (this.value?.message.id !== id) return;
    this.value = null;
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.value = null;
    this.keys.clear();
  }
}

export type RoomSendListRowLayout = { y: number; height: number };

export type RoomSendListRef = {
  /** Scroll to a distance-from-tail offset (0 = newest/bottom, maxOffset = oldest/top). */
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
  /** Scroll to a `data` index (0 = newest) with tail-oriented viewPosition (1 = top, 0.5 = center). */
  scrollToIndex(params: { index: number; viewPosition?: number; animated?: boolean }): void;
  /** Scroll synchronously to the newest/bottom end of the transcript. */
  scrollToEnd(params?: { animated?: boolean }): void;
  /** Measured layout of `rowId` in distance-from-tail coordinates, or undefined if unmeasured. */
  getRowLayout(rowId: string): RoomSendListRowLayout | undefined;
  /** Whether FlashList has measured the row's real height. */
  isRowMeasured(rowId: string): boolean;
  /** Current list viewport height. */
  getViewportHeight(): number;
  /** Current total scrollable content height. */
  getContentHeight(): number;
};

type ListScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

type RenderItemFn = (info: {
  item: ChatDisplayMessage;
  index: number;
  separators: { highlight(): void; unhighlight(): void; updateProps(): void };
}) => React.ReactElement | null;

type Props = Omit<
  FlashListProps<ChatDisplayMessage>,
  | 'data'
  | 'renderItem'
  | 'inverted'
  | 'maintainVisibleContentPosition'
  | 'onViewableItemsChanged'
  | 'onEndReached'
> & {
  /** Transcript rows in newest-first order (`[newest, ..., oldest]`). */
  data: ChatDisplayMessage[];
  preview: RoomSendPreview;
  renderItem?: RenderItemFn | null;
  /** Keep short transcripts anchored at the visual top (threads with a lead block, detached jump windows). */
  headAligned?: boolean;
  /** Returns true when synchronous layout commits should keep the viewport pinned to the newest tail. */
  pinTailOnLayout?: () => boolean;
  /** Notifies the scroll controller after FlashList commits a layout pass. */
  onLayoutCommitted?: () => void;
  /** Forwarded from ListPad; applied as chronological top/bottom/horizontal padding. */
  contentContainerStyle?: StyleProp<ViewStyle>;
  /** Accepted from ListPad for API compatibility; chronological flexGrow already fills empty state. */
  emptyContentContainerStyle?: StyleProp<ViewStyle>;
  /** Called when the reader reaches the oldest (visual top) end of loaded history. */
  onEndReached?: (() => void) | null;
  onViewableItemsChanged?: ((info: {
    viewableItems: ViewToken<ChatDisplayMessage>[];
    changed: ViewToken<ChatDisplayMessage>[];
  }) => void) | null;
  /** Web wheel/touch handlers forwarded onto the underlying ScrollView. */
  onWheel?: (event: unknown) => void;
  onTouchMove?: (event: unknown) => void;
};

const separators = { highlight() {}, unhighlight() {}, updateProps() {} };

const MVCP_CONFIG = {
  disabled: false,
  startRenderingFromBottom: false,
} as const;

// Push FlashList's initial index scroll past the bottom of even a multi-screen
// newest message so the ScrollView clamps cleanly to the visual tail instead of
// stopping at the top edge of a tall last item.
const INITIAL_TAIL_SCROLL_PARAMS = { viewOffset: 100_000 } as const;

function renderSlot(
  slot: React.ComponentType<any> | React.ReactElement | null | undefined,
): React.ReactElement | null {
  if (!slot) return null;
  return React.isValidElement(slot) ? slot : React.createElement(slot);
}

function flattenViewStyle(style: unknown): ViewStyle {
  if (!style) return {};
  if (!Array.isArray(style)) return typeof style === 'object' ? (style as ViewStyle) : {};
  const merged: ViewStyle = {};
  for (const entry of style) {
    if (entry) Object.assign(merged, flattenViewStyle(entry));
  }
  return merged;
}

/**
 * Extract horizontal, head (visual top), and tail (visual bottom) padding from
 * ListPad's container style and produce a chronological bottom-anchored or
 * head-aligned FlashList contentContainerStyle.
 */
function normalizeContentContainerStyle(
  style: StyleProp<ViewStyle>,
  headAligned: boolean,
): { container: ViewStyle; headPad: number; tailPad: number; isHeadAligned: boolean } {
  const flat = flattenViewStyle(style);
  // ListPad consumes its own `headAligned` prop and encodes it as
  // `justifyContent: 'flex-end'` (for the legacy inverted list). Detect both
  // that marker and an explicit `headAligned` prop.
  const isHeadAligned = headAligned || flat.justifyContent === 'flex-end';
  const headPad = typeof flat.paddingVertical === 'number' ? flat.paddingVertical : 0;
  const tailPad = typeof flat.paddingTop === 'number' ? flat.paddingTop : headPad;
  const container: ViewStyle = {
    ...(flat.paddingHorizontal !== undefined ? { paddingHorizontal: flat.paddingHorizontal } : null),
    paddingTop: headPad,
    paddingBottom: tailPad,
    flexGrow: 1,
    justifyContent: isHeadAligned ? 'flex-start' : 'flex-end',
  };
  return { container, headPad, tailPad, isHeadAligned };
}

function toTailOffset(nativeY: number, contentHeight: number, viewportHeight: number): number {
  const maxOffset = Math.max(0, contentHeight - viewportHeight);
  return Math.max(0, maxOffset - nativeY);
}

/**
 * Single-pass, non-inverted, bottom-anchored phone transcript engine backed by
 * `@shopify/flash-list` v2.
 *
 * Rows render chronologically (`[oldest, ..., newest]`) without `inverted`
 * scale/rotate transforms, eliminating 0->1 orientation flips and two-step
 * `ListHeaderComponent` preview swaps. Public scroll offsets and row layouts
 * stay in distance-from-tail coordinates (`0` = newest/bottom) so the scroll
 * controller, unread/jump landings, and transcript scrubber share one exact
 * coordinate contract.
 */
export const RoomSendList = forwardRef<RoomSendListRef, Props>(function RoomSendList(
  {
    data,
    preview,
    keyExtractor,
    renderItem,
    headAligned = false,
    pinTailOnLayout,
    onLayoutCommitted,
    ListHeaderComponent,
    ListFooterComponent,
    ListEmptyComponent,
    contentContainerStyle,
    emptyContentContainerStyle: _emptyContentContainerStyle,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onEndReached,
    onEndReachedThreshold,
    onWheel,
    onTouchMove,
    ...props
  },
  ref,
) {
  const flashListRef = useRef<FlashListRef<ChatDisplayMessage>>(null);
  const pending = useSyncExternalStore(preview.subscribe, preview.snapshot, preview.snapshot);

  const ids = useMemo(() => new Set(data.map((message) => message.id)), [data]);
  const hasUncommittedPreview = Boolean(pending && !ids.has(pending.message.id));

  // Chronological order: index 0 is oldest, last index is newest (plus an
  // uncommitted optimistic send appended directly in its final tail slot).
  const chronologicalData = useMemo(() => {
    const ordered = [...data].reverse();
    if (pending && !ids.has(pending.message.id)) ordered.push(pending.message);
    return ordered;
  }, [data, ids, pending]);

  useLayoutEffect(() => {
    const current = preview.snapshot();
    if (current && ids.has(current.message.id)) preview.remove(current.message.id);
    preview.retainKeys(ids);
  }, [ids, preview]);

  const { container, tailPad } = useMemo(
    () => normalizeContentContainerStyle(contentContainerStyle, headAligned),
    [contentContainerStyle, headAligned],
  );

  // Capture the first non-empty tail index once so opening a populated room or
  // thread engages the newest viewport immediately on first layout.
  const initialScrollIndexRef = useRef<number | undefined>(
    chronologicalData.length > 0 ? chronologicalData.length - 1 : undefined,
  );
  if (initialScrollIndexRef.current === undefined && chronologicalData.length > 0) {
    initialScrollIndexRef.current = chronologicalData.length - 1;
  }

  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const footerHeightRef = useRef(0);
  const nativeScrollYRef = useRef(0);
  const mvcpShiftPendingRef = useRef(false);
  const lastCommittedContentHeightRef = useRef(0);
  const prevChronLengthRef = useRef(chronologicalData.length);
  const inFlightScrollToIndexRef = useRef<string | null>(null);
  const tailPadRef = useRef(tailPad);
  tailPadRef.current = tailPad;

  const chronDataRef = useRef(chronologicalData);
  chronDataRef.current = chronologicalData;
  const dataLengthRef = useRef(data.length);
  dataLengthRef.current = data.length;
  const hasPreviewRef = useRef(hasUncommittedPreview);
  hasPreviewRef.current = hasUncommittedPreview;

  const callbacksRef = useRef({
    pinTailOnLayout,
    onLayoutCommitted,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onEndReached,
    onWheel,
    onTouchMove,
  });
  callbacksRef.current = {
    pinTailOnLayout,
    onLayoutCommitted,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollBeginDrag,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onEndReached,
    onWheel,
    onTouchMove,
  };

  const getViewportHeight = useCallback(() => {
    // Prefer the live ScrollView layout/scroll viewport height over FlashList's
    // cached window size so viewport shrinks (e.g. thinking bar or keyboard)
    // immediately compute the exact bottom offset.
    if (viewportHeightRef.current > 0) return viewportHeightRef.current;
    return flashListRef.current?.getWindowSize?.()?.height ?? 0;
  }, []);

  const getComputedContentHeight = useCallback(() => {
    const list = flashListRef.current;
    if (list && chronDataRef.current.length > 0) {
      const dims = list.getChildContainerDimensions?.();
      const firstOffset = list.getFirstItemOffset?.() ?? 0;
      if (dims && dims.height > 0) {
        return firstOffset + dims.height + footerHeightRef.current + tailPadRef.current;
      }
    }
    return 0;
  }, []);

  const getContentHeight = useCallback(() => {
    const computed = getComputedContentHeight();
    if (computed > 0) return Math.max(contentHeightRef.current, computed);
    return contentHeightRef.current;
  }, [getComputedContentHeight]);

  const scrollToBottomSync = useCallback(
    (animated = false) => {
      const list = flashListRef.current;
      if (!list) return;
      inFlightScrollToIndexRef.current = null;
      const contentH = getContentHeight();
      const viewportH = getViewportHeight();
      const target = Math.max(0, contentH - viewportH);
      if (target <= 0 && nativeScrollYRef.current <= 0.5) return;
      // Deduplicate only against the last scroll offset confirmed by the
      // ScrollView itself: a commit-time scroll can clamp to an older native
      // contentSize without emitting onScroll, so onContentSizeChange must
      // still be allowed to issue the follow-up correction.
      if (!animated && Math.abs(target - nativeScrollYRef.current) <= 0.5) return;
      list.scrollToOffset({ offset: target, animated, skipFirstItemOffset: true });
    },
    [getContentHeight, getViewportHeight],
  );

  // Cold open: FlashList mounted with empty data has already marked initial
  // scroll complete, so drive the first non-empty hydration straight to the
  // tail when no unread or message landing owns the open.
  useLayoutEffect(() => {
    const previous = prevChronLengthRef.current;
    prevChronLengthRef.current = chronologicalData.length;
    if (previous === 0 && chronologicalData.length > 0 && callbacksRef.current.pinTailOnLayout?.()) {
      mvcpShiftPendingRef.current = true;
      scrollToBottomSync(false);
    }
  }, [chronologicalData.length, scrollToBottomSync]);

  const getRowLayout = useCallback(
    (rowId: string): RoomSendListRowLayout | undefined => {
      const list = flashListRef.current;
      if (!list) return undefined;
      const rows = chronDataRef.current;
      const chronIndex = rows.findIndex((row) => row.id === rowId);
      if (chronIndex < 0) return undefined;
      const layout = list.getLayout?.(chronIndex);
      if (!layout || !layout.isHeightMeasured) return undefined;
      const firstOffset = list.getFirstItemOffset?.() ?? 0;
      const chronTop = firstOffset + layout.y;
      const totalContent = getContentHeight();
      if (totalContent <= 0) return undefined;
      return {
        y: Math.max(0, totalContent - (chronTop + layout.height)),
        height: layout.height,
      };
    },
    [getContentHeight],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToOffset({ offset, animated = false }) {
        const list = flashListRef.current;
        if (!list) return;
        inFlightScrollToIndexRef.current = null;
        if (offset <= 0) {
          scrollToBottomSync(animated);
          return;
        }
        const maxOffset = Math.max(0, getContentHeight() - getViewportHeight());
        const chronOffset = Math.max(0, maxOffset - offset);
        list.scrollToOffset({ offset: chronOffset, animated, skipFirstItemOffset: true });
      },
      scrollToIndex({ index, viewPosition = 1, animated = false }) {
        const list = flashListRef.current;
        const rows = chronDataRef.current;
        if (!list || rows.length === 0) return;
        const dataLen = dataLengthRef.current;
        const baseLen = hasPreviewRef.current ? Math.max(0, rows.length - 1) : rows.length;
        const chronIndex = Math.max(0, Math.min(rows.length - 1, (dataLen > 0 ? baseLen : rows.length) - 1 - index));
        const chronViewPosition = Math.max(0, Math.min(1, 1 - viewPosition));
        const key = `${chronIndex}:${chronViewPosition}:${rows.length}`;
        if (inFlightScrollToIndexRef.current === key) return;
        const pending = list.scrollToIndex({
          index: chronIndex,
          viewPosition: chronViewPosition,
          animated,
        });
        if (pending && typeof (pending as Promise<unknown>).then === 'function') {
          inFlightScrollToIndexRef.current = key;
          void (pending as Promise<unknown>).finally(() => {
            if (inFlightScrollToIndexRef.current === key) inFlightScrollToIndexRef.current = null;
            callbacksRef.current.onLayoutCommitted?.();
          });
        }
      },
      scrollToEnd(params) {
        scrollToBottomSync(Boolean(params?.animated));
      },
      getRowLayout,
      isRowMeasured(rowId: string) {
        return getRowLayout(rowId) !== undefined;
      },
      getViewportHeight,
      getContentHeight,
    }),
    [getContentHeight, getRowLayout, getViewportHeight, scrollToBottomSync],
  );

  const mapScrollEvent = useCallback(
    (
      event: ListScrollEvent,
      preservePinnedGrowth: boolean,
    ): { mapped: ListScrollEvent; pinnedGrowthLag: boolean } => {
      const native = event.nativeEvent;
      const nativeY = native.contentOffset?.y ?? 0;
      const contentH = native.contentSize?.height || contentHeightRef.current;
      const viewportH = native.layoutMeasurement?.height || viewportHeightRef.current;
      const prevNativeY = nativeScrollYRef.current;
      const prevContentH = contentHeightRef.current;
      nativeScrollYRef.current = nativeY;
      if (native.contentSize?.height) contentHeightRef.current = native.contentSize.height;
      if (native.layoutMeasurement?.height) viewportHeightRef.current = native.layoutMeasurement.height;
      const rawTailY = toTailOffset(nativeY, contentH, viewportH);
      const contentChanged = Boolean(
        native.contentSize?.height &&
        prevContentH > 0 &&
        Math.abs(native.contentSize.height - prevContentH) > 0.5,
      );
      if (!preservePinnedGrowth || rawTailY <= 0.5) {
        mvcpShiftPendingRef.current = false;
      }
      // On a chronological list, cold-open estimation settle, growing content at
      // the bottom (live drafts, tool rows), viewport shrinks, or FlashList v2
      // MVCP layout-measurement shifts can move nativeY relative to contentH
      // without any user gesture. Never report that layout lag as a reader
      // scrolling upward, or observePhoneTailOffset would unpin the tail.
      const layoutShiftActive = mvcpShiftPendingRef.current || contentChanged;
      const pinnedGrowthLag =
        preservePinnedGrowth &&
        rawTailY > 0.5 &&
        (nativeY >= prevNativeY - 0.5 || layoutShiftActive) &&
        Boolean(callbacksRef.current.pinTailOnLayout?.());
      if (pinnedGrowthLag && nativeY < prevNativeY - 0.5 && !contentChanged) {
        mvcpShiftPendingRef.current = false;
      }
      const tailY = pinnedGrowthLag ? 0 : rawTailY;
      return {
        pinnedGrowthLag,
        mapped: {
          ...event,
          nativeEvent: {
            ...native,
            contentOffset: {
              ...native.contentOffset,
              y: tailY,
            },
            contentSize: native.contentSize ?? { width: 0, height: contentH },
            layoutMeasurement: native.layoutMeasurement ?? { width: 0, height: viewportH },
          },
        } as ListScrollEvent,
      };
    },
    [],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      if (callbacksRef.current.pinTailOnLayout?.()) {
        scrollToBottomSync(false);
      }
      callbacksRef.current.onLayout?.(event);
    },
    [scrollToBottomSync],
  );

  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      const prevHeight = contentHeightRef.current;
      contentHeightRef.current = height;
      if (callbacksRef.current.pinTailOnLayout?.()) {
        if (height > 0 && Math.abs(height - prevHeight) > 0.5) {
          mvcpShiftPendingRef.current = true;
        }
        scrollToBottomSync(false);
      }
      callbacksRef.current.onContentSizeChange?.(width, height);
    },
    [scrollToBottomSync],
  );

  const handleScroll = useCallback(
    (event: ListScrollEvent) => {
      const { mapped, pinnedGrowthLag } = mapScrollEvent(event, true);
      callbacksRef.current.onScroll?.(mapped);
      if (pinnedGrowthLag) {
        scrollToBottomSync(false);
      }
    },
    [mapScrollEvent, scrollToBottomSync],
  );

  const handleScrollBeginDrag = useCallback(
    (event: ListScrollEvent) => {
      mvcpShiftPendingRef.current = false;
      inFlightScrollToIndexRef.current = null;
      callbacksRef.current.onScrollBeginDrag?.(event);
    },
    [],
  );

  const handleWheel = useCallback(
    (event: unknown) => {
      mvcpShiftPendingRef.current = false;
      inFlightScrollToIndexRef.current = null;
      callbacksRef.current.onWheel?.(event);
    },
    [],
  );

  const handleTouchMove = useCallback(
    (event: unknown) => {
      mvcpShiftPendingRef.current = false;
      inFlightScrollToIndexRef.current = null;
      callbacksRef.current.onTouchMove?.(event);
    },
    [],
  );

  const handleScrollEndDrag = useCallback(
    (event: ListScrollEvent) => {
      const { mapped } = mapScrollEvent(event, false);
      callbacksRef.current.onScrollEndDrag?.(mapped);
    },
    [mapScrollEvent],
  );

  const handleMomentumScrollEnd = useCallback(
    (event: ListScrollEvent) => {
      const { mapped } = mapScrollEvent(event, false);
      callbacksRef.current.onMomentumScrollEnd?.(mapped);
    },
    [mapScrollEvent],
  );

  const handleStartReached = useCallback(() => {
    callbacksRef.current.onEndReached?.();
  }, []);

  const handleCommitLayoutEffect = useCallback(() => {
    const computed = getComputedContentHeight();
    if (computed > 0 && Math.abs(computed - lastCommittedContentHeightRef.current) > 0.5) {
      lastCommittedContentHeightRef.current = computed;
      if (callbacksRef.current.pinTailOnLayout?.()) {
        mvcpShiftPendingRef.current = true;
      }
    }
    callbacksRef.current.onLayoutCommitted?.();
    if (callbacksRef.current.pinTailOnLayout?.()) {
      scrollToBottomSync(false);
    }
  }, [getComputedContentHeight, scrollToBottomSync]);

  const handleViewableItemsChanged = useCallback(
    (info: {
      viewableItems: ViewToken<ChatDisplayMessage>[];
      changed: ViewToken<ChatDisplayMessage>[];
    }) => {
      callbacksRef.current.onViewableItemsChanged?.(info);
    },
    [],
  );

  const resolveKey = useCallback(
    (item: ChatDisplayMessage, index: number) =>
      keyExtractor?.({ ...item, id: preview.key(item.id) }, index) ?? preview.key(item.id),
    [keyExtractor, preview],
  );

  const flashRenderItem = useCallback<NonNullable<FlashListProps<ChatDisplayMessage>['renderItem']>>(
    ({ item, index }) => {
      if (!renderItem) return null;
      const rowKey = resolveKey(item, index);
      return (
        <React.Fragment key={rowKey}>
          {renderItem({ item, index, separators })}
        </React.Fragment>
      );
    },
    [renderItem, resolveKey],
  );

  const handleFooterLayout = useCallback(
    (event: { nativeEvent: { layout: { height: number } } }) => {
      footerHeightRef.current = event.nativeEvent.layout.height;
    },
    [],
  );

  const visualTailFooter = useMemo(() => {
    const content = renderSlot(ListHeaderComponent);
    if (!content) {
      footerHeightRef.current = 0;
      return null;
    }
    return <YStack onLayout={handleFooterLayout}>{content}</YStack>;
  }, [ListHeaderComponent, handleFooterLayout]);

  const initialScrollIndex =
    pinTailOnLayout && !pinTailOnLayout() ? undefined : initialScrollIndexRef.current;

  return (
    <ContainedList
      list={FlashList<ChatDisplayMessage>}
      container={container}
      {...props}
      ref={flashListRef}
      data={chronologicalData}
      keyExtractor={resolveKey}
      renderItem={flashRenderItem}
      initialScrollIndex={initialScrollIndex}
      initialScrollIndexParams={initialScrollIndex !== undefined ? INITIAL_TAIL_SCROLL_PARAMS : undefined}
      maintainVisibleContentPosition={MVCP_CONFIG}
      // Chronological list: visual top is the oldest end (`ListHeaderComponent`
      // + `onStartReached`), visual bottom is the newest end (`ListFooterComponent`).
      ListHeaderComponent={ListFooterComponent}
      ListFooterComponent={visualTailFooter}
      ListEmptyComponent={chronologicalData.length === 0 ? ListEmptyComponent : null}
      onStartReached={handleStartReached}
      onStartReachedThreshold={onEndReachedThreshold}
      onCommitLayoutEffect={handleCommitLayoutEffect}
      onLayout={handleLayout}
      onContentSizeChange={handleContentSizeChange}
      onScroll={handleScroll}
      onScrollBeginDrag={handleScrollBeginDrag}
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollEnd={handleMomentumScrollEnd}
      onViewableItemsChanged={handleViewableItemsChanged}
      {...(onWheel ? { onWheel: handleWheel } : null)}
      {...(onTouchMove ? { onTouchMove: handleTouchMove } : null)}
    />
  );
});
