import React, {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  useState,
} from 'react';
import {
  Platform,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
  type ViewToken,
} from 'react-native';
import { KeyboardChatScrollView } from 'react-native-keyboard-controller';
import type { SharedValue } from 'react-native-reanimated';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { YStack } from 'tamagui';
import { AndroidChatScrollView, IOSChatScrollView, hasAndroidChatChrome } from '@/ui/grammar-chat-keyboard';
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
  extraContentPadding?: SharedValue<number>;
  keyboardOffset?: number;
  keyboardPinThreshold?: number;
  onVisibleHeightChange?: (height: number) => void;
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
    extraContentPadding,
    onVisibleHeightChange,
    keyboardOffset,
    keyboardPinThreshold,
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
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onEndReached,
    onEndReachedThreshold,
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

  // Capture the mount-time tail index once so opening a populated room or
  // thread engages the newest viewport immediately on first layout.
  const initialScrollIndexRef = useRef<number | undefined>(
    chronologicalData.length > 0 ? chronologicalData.length - 1 : undefined,
  );

  const bottomInset = useRef(0);
  const insetAtLastScroll = useRef(0);
  const [readingHistory, setReadingHistory] = useState(false);
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const footerHeightRef = useRef(0);
  const nativeScrollYRef = useRef(0);
  const tailPadRef = useRef(tailPad);
  tailPadRef.current = tailPad;

  const chronDataRef = useRef(chronologicalData);
  chronDataRef.current = chronologicalData;
  const dataLengthRef = useRef(data.length);
  dataLengthRef.current = data.length;
  const hasPreviewRef = useRef(hasUncommittedPreview);
  hasPreviewRef.current = hasUncommittedPreview;

  const callbacksRef = useRef({
    onVisibleHeightChange,
    pinTailOnLayout,
    onLayoutCommitted,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onEndReached,
  });
  callbacksRef.current = {
    onVisibleHeightChange,
    pinTailOnLayout,
    onLayoutCommitted,
    onLayout,
    onContentSizeChange,
    onScroll,
    onScrollEndDrag,
    onMomentumScrollEnd,
    onViewableItemsChanged,
    onEndReached,
  };

  const getViewportHeight = useCallback(() => {
    // Prefer the live ScrollView layout/scroll viewport height over FlashList's
    // cached window size so viewport shrinks (e.g. thinking bar or keyboard)
    // immediately compute the exact bottom offset.
    const height = viewportHeightRef.current || flashListRef.current?.getWindowSize?.()?.height || 0;
    return Math.max(0, height - bottomInset.current);
  }, []);

  // FlashList measures its entire host. Rows behind floating chrome are outside
  // the reader's viewport even when FlashList includes them in its candidates.
  type Token = ViewToken<ChatDisplayMessage>;
  const candidates = useRef<Token[]>([]);
  const visible = useRef(new Map<string, Token>());
  const publishVisible = useCallback(() => {
    const list = flashListRef.current;
    if (!list || !callbacksRef.current.onViewableItemsChanged) return;
    const top = nativeScrollYRef.current;
    const bottom = top + getViewportHeight();
    const first = list.getFirstItemOffset?.() ?? 0;
    const next = new Map<string, Token>();
    for (const token of candidates.current) {
      const row = token.index == null ? undefined : list.getLayout(token.index);
      if (row && first + row.y < bottom && first + row.y + row.height > top) next.set(token.key, token);
    }
    const changed = [...next.values()].filter(token => !visible.current.has(token.key));
    for (const [key, token] of visible.current) {
      if (!next.has(key)) changed.push({ ...token, isViewable: false });
    }
    visible.current = next;
    if (changed.length) callbacksRef.current.onViewableItemsChanged({ changed, viewableItems: [...next.values()] });
  }, [getViewportHeight]);

  const onContentInsetChange = useCallback((insets: { bottom: number }) => {
    bottomInset.current = insets.bottom;
    callbacksRef.current.onVisibleHeightChange?.(getViewportHeight());
    publishVisible();
  }, [getViewportHeight, publishVisible]);

  const getContentHeight = useCallback(() => {
    const list = flashListRef.current;
    if (list && chronDataRef.current.length > 0) {
      const dims = list.getChildContainerDimensions?.();
      const firstOffset = list.getFirstItemOffset?.() ?? 0;
      if (dims && dims.height > 0) {
        const computed = firstOffset + dims.height + footerHeightRef.current + tailPadRef.current;
        return Math.max(contentHeightRef.current, computed);
      }
    }
    return contentHeightRef.current;
  }, []);

  const scrollToBottomSync = useCallback(
    (animated = false) => {
      const list = flashListRef.current;
      if (!list) return;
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
        void list.scrollToIndex({
          index: chronIndex,
          viewPosition: chronViewPosition,
          ...(bottomInset.current ? { viewOffset: bottomInset.current * chronViewPosition } : {}),
          animated,
        });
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
      if (Platform.OS === 'ios' && native.contentInset) bottomInset.current = native.contentInset.bottom;
      const viewportH = Math.max(0, (native.layoutMeasurement?.height || viewportHeightRef.current) - bottomInset.current);
      const insetChanged = insetAtLastScroll.current !== bottomInset.current;
      insetAtLastScroll.current = bottomInset.current;
      const geometryChanged = contentH !== contentHeightRef.current ||
        (native.layoutMeasurement?.height ?? viewportHeightRef.current) !== viewportHeightRef.current;
      const prevNativeY = nativeScrollYRef.current;
      nativeScrollYRef.current = nativeY;
      if (native.contentSize?.height) contentHeightRef.current = native.contentSize.height;
      if (native.layoutMeasurement?.height) viewportHeightRef.current = native.layoutMeasurement.height;
      const rawTailY = toTailOffset(nativeY, contentH, viewportH);
      // On a chronological list, cold-open estimation settle, growing content at
      // the bottom (live drafts, tool rows), or a viewport shrink increases
      // rawTailY while nativeY stays unchanged or increases. Never report that
      // layout lag as a reader scrolling upward, or observePhoneTailOffset would
      // unpin the tail.
      const pinnedGrowthLag =
        preservePinnedGrowth &&
        rawTailY > 0.5 &&
        (extraContentPadding || insetChanged || nativeY >= prevNativeY - 0.5) &&
        Boolean(callbacksRef.current.pinTailOnLayout?.());
      const tailY = pinnedGrowthLag ? 0 : rawTailY;
      return {
        // Android publishes the target inset at IME start. Its remaining
        // scroll events are intermediate positions owned by the UI thread.
        pinnedGrowthLag: pinnedGrowthLag && !insetChanged && (!extraContentPadding || geometryChanged),
        mapped: {
          ...event,
          nativeEvent: {
            ...native,
            contentOffset: {
              ...native.contentOffset,
              y: tailY,
            },
            contentSize: native.contentSize ?? { width: 0, height: contentH },
            layoutMeasurement: { width: native.layoutMeasurement?.width ?? 0, height: viewportH },
          },
        } as ListScrollEvent,
      };
    },
    [extraContentPadding],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      if (callbacksRef.current.pinTailOnLayout?.()) {
        scrollToBottomSync(false);
      }
      callbacksRef.current.onVisibleHeightChange?.(getViewportHeight());
      callbacksRef.current.onLayout?.(event);
    },
    [getViewportHeight, scrollToBottomSync],
  );

  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      contentHeightRef.current = height;
      if (callbacksRef.current.pinTailOnLayout?.()) {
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
      if (extraContentPadding) {
        if (keyboardPinThreshold !== undefined) {
          setReadingHistory(mapped.nativeEvent.contentOffset.y > keyboardPinThreshold);
        }
        publishVisible();
      }
      if (pinnedGrowthLag) {
        scrollToBottomSync(false);
      }
    },
    [mapScrollEvent, scrollToBottomSync, extraContentPadding, keyboardPinThreshold, publishVisible],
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

  const committedContentHeight = useRef(0);
  const handleCommitLayoutEffect = useCallback(() => {
    callbacksRef.current.onLayoutCommitted?.();
    const contentHeight = getContentHeight();
    const changed = committedContentHeight.current !== contentHeight;
    committedContentHeight.current = contentHeight;
    if ((!extraContentPadding || changed) && callbacksRef.current.pinTailOnLayout?.()) {
      scrollToBottomSync(false);
    }
  }, [extraContentPadding, getContentHeight, scrollToBottomSync]);

  const handleViewableItemsChanged = useCallback(
    (info: {
      viewableItems: ViewToken<ChatDisplayMessage>[];
      changed: ViewToken<ChatDisplayMessage>[];
    }) => {
      if (extraContentPadding) {
        candidates.current = info.viewableItems;
        publishVisible();
      } else {
        callbacksRef.current.onViewableItemsChanged?.(info);
      }
    },
    [extraContentPadding, publishVisible],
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

  const nativeChrome = Platform.OS === 'android' && hasAndroidChatChrome && !!extraContentPadding;
  const initialScrollIndex =
    pinTailOnLayout && !pinTailOnLayout() ? undefined : initialScrollIndexRef.current;

  return (
    <ContainedList
      list={FlashList<ChatDisplayMessage>}
      container={container}
      {...props}
      {...(Platform.OS !== 'web' && {
        renderScrollComponent: KeyboardChatScrollView,
        ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView, chromePadding: extraContentPadding }),
        ...(Platform.OS === 'ios' && extraContentPadding && {
          ScrollViewComponent: IOSChatScrollView, chromePadding: extraContentPadding, keyboardOffset, readingHistory,
        }),
        keyboardLiftBehavior: readingHistory ? 'never' : 'whenAtEnd',
        inverted: false,
        offset: keyboardOffset,
        extraContentPadding,
        ...(nativeChrome ? {
          freeze: true,
          chromePinThreshold: keyboardPinThreshold,
          onNativeChromeInset: onContentInsetChange,
        } : { onContentInsetChange }),
      })}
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
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollEnd={handleMomentumScrollEnd}
      onViewableItemsChanged={handleViewableItemsChanged}
    />
  );
});
