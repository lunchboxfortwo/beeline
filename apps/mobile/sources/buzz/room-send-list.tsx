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
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { YStack } from 'tamagui';
import { AndroidChatScrollView } from '@/ui/grammar-chat-keyboard';
import { ContainedList } from '@/ui/grammar';
import { normalizeContentContainerStyle } from './room-send-list-layout';
import { isScrollKey, type TranscriptLanding } from './transcript-landing';
import type { ChatDisplayMessage } from './room-view-presentation';
import { hasCardBody, isPillMessage } from './transcript-pills';

type PendingSend = { message: ChatDisplayMessage; key: string };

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

export type RoomSendListScrollMeta = {
  /** True when the reported tail gap comes from content growth, viewport shrink,
   * or IME/MVCP settlement while pinned rather than a reader upward scroll. */
  layoutLag: boolean;
};

export type RoomSendListRef = {
  /** Scroll to a chronological offset (`0` = oldest/top, `maxOffset` = newest/bottom). */
  scrollToOffset(params: { offset: number; animated?: boolean }): void;
  /** Cancellable one-shot scroll to a chronological `data` index (`0` = oldest, viewPosition `0` = top, `0.5` = center). */
  scrollToIndex(params: { index: number; viewPosition?: number; animated?: boolean }): void;
  /** Scroll synchronously to the newest/bottom end of the transcript. */
  scrollToEnd(params?: { animated?: boolean }): void;
  /** Measured layout of `rowId` in chronological coordinates (`y = 0` at top), or undefined if unmeasured. */
  getRowLayout(rowId: string): RoomSendListRowLayout | undefined;
  /** Whether FlashList has measured the row's real height. */
  isRowMeasured(rowId: string): boolean;
  /** Current list viewport height (excluding the keyboard inset). */
  getViewportHeight(): number;
  /** Current total scrollable content height (including any active collapse slack). */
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
  | 'onScroll'
  | 'onStartReached'
  | 'onEndReached'
  | 'getItemType'
> & {
  /** Transcript rows in chronological order (`[oldest, ..., newest]`). */
  data: ChatDisplayMessage[];
  preview: RoomSendPreview;
  keyboardOffset?: number;
  keyboardPinThreshold?: number;
  onVisibleHeightChange?: (height: number) => void;
  renderItem?: RenderItemFn | null;
  /** Keep short transcripts anchored at the visual top (threads with a lead block, detached jump windows). */
  headAligned?: boolean;
  /** Returns true when synchronous layout commits should keep the viewport pinned to the newest tail. */
  pinTailOnLayout?: () => boolean;
  /**
   * The opening landing. It is held through layout passes and stray scrolls
   * until the reader scrolls or the app scrolls the list somewhere else.
   */
  landing?: TranscriptLanding | null;
  /** Notifies the scroll controller after FlashList commits a layout pass. */
  onLayoutCommitted?: () => void;
  /** Forwarded from ListPad; applied as chronological top/bottom/horizontal padding. */
  contentContainerStyle?: StyleProp<ViewStyle>;
  /** Accepted from ListPad for API compatibility; chronological flexGrow already fills empty state. */
  emptyContentContainerStyle?: StyleProp<ViewStyle>;
  /** Called when the reader reaches the oldest (visual top) end of loaded history. */
  onStartReached?: (() => void) | null;
  onScroll?: ((event: ListScrollEvent, meta?: RoomSendListScrollMeta) => void) | null;
  onViewableItemsChanged?: ((info: {
    viewableItems: ViewToken<ChatDisplayMessage>[];
    changed: ViewToken<ChatDisplayMessage>[];
  }) => void) | null;
  /** Web wheel/touch handlers forwarded onto the underlying ScrollView. */
  onWheel?: (event: unknown) => void;
  onTouchMove?: (event: unknown) => void;
  onKeyDown?: (event: unknown) => void;
};

const separators = { highlight() {}, unhighlight() {}, updateProps() {} };

const MVCP_CONFIG = { disabled: false, startRenderingFromBottom: false } as const;
const MVCP_DISABLED = { disabled: true, startRenderingFromBottom: false } as const;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

function renderSlot(
  slot: React.ComponentType<any> | React.ReactElement | null | undefined,
): React.ReactElement | null {
  if (!slot) return null;
  return React.isValidElement(slot) ? slot : React.createElement(slot);
}

/**
 * Single-pass, non-inverted, bottom-anchored phone transcript engine backed by
 * `@shopify/flash-list` v2.
 *
 * Rows, offsets, row layouts, and slots operate in chronological coordinates
 * end-to-end (`0` = oldest/top, `maxOffset` = newest/bottom). The composer sits
 * below the list, so native keyboard lift alone is owned by
 * `KeyboardChatScrollView`, while a
 * single synchronous `onCommitLayoutEffect` handles tail pinning and list-level
 * collapse anchor preservation.
 */
export const RoomSendList = forwardRef<RoomSendListRef, Props>(function RoomSendList(
  {
    data,
    preview,
    onVisibleHeightChange,
    keyboardOffset,
    keyboardPinThreshold,
    keyExtractor,
    renderItem,
    headAligned = false,
    pinTailOnLayout,
    landing = null,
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
    onStartReached,
    onStartReachedThreshold,
    onWheel,
    onTouchMove,
    onKeyDown,
    ...props
  },
  ref,
) {
  const flashListRef = useRef<FlashListRef<ChatDisplayMessage>>(null);
  const pending = useSyncExternalStore(preview.subscribe, preview.snapshot, preview.snapshot);

  const ids = useMemo(() => new Set(data.map((message) => message.id)), [data]);

  // Chronological order: index 0 is oldest, last index is newest (plus an
  // uncommitted optimistic send appended directly in its final tail slot).
  const chronologicalData = useMemo(() => {
    if (pending && !ids.has(pending.message.id)) return [...data, pending.message];
    return data;
  }, [data, ids, pending]);

  const itemTypesByKeyRef = useRef(new Map<string, TranscriptItemType>());
  const measuredRowHeightsRef = useRef(new Map<string, number>());

  const resolveKey = useCallback(
    (item: ChatDisplayMessage, index: number) =>
      keyExtractor?.({ ...item, id: preview.key(item.id) }, index) ?? preview.key(item.id),
    [keyExtractor, preview],
  );

  // Blank space under the newest row that stands in for an in-place collapse
  // (e.g. closing an open pill) near the tail, so the shorter content does not
  // clamp the scroll offset and pull everything above the collapse down. It
  // trims smoothly as the reader scrolls away from the tail, strictly from
  // below the viewport.
  // Native lists ride the keyboard; rows behind it are outside the reader's viewport.
  const nativeKeyboard = Platform.OS !== 'web';
  const [tailSlack, setTailSlack] = useState(0);
  const tailSlackRef = useRef(0);
  tailSlackRef.current = tailSlack;
  // When FlashList shrinks its child container before our commit-time spacer
  // mounts, the host ScrollView can clamp scrollY downward in commit 1 before
  // commit 2 mounts tailSlack. Restore the exact pre-collapse scrollY
  // synchronously before paint and ignore any stale clamped scroll echo.
  const pendingCollapseRestoreYRef = useRef<number | null>(null);
  const collapseRestoreGuardRef = useRef<{ restoreY: number; clampedY: number; expiresAt: number } | null>(null);

  // FlashList gets the landing row's index only as a first-render hint, so its
  // first pass draws the rows around it. The hint is dropped once the list has
  // laid out or the reader scrolls; the landing itself is held below by id.
  const [openingHintDone, setOpeningHintDone] = useState(false);
  // The opening landing ends for good when the reader scrolls or the app
  // scrolls the list somewhere else.
  const landingEndedRef = useRef(false);
  const readerScrolledRef = useRef(false);
  const landingRef = useRef(landing);
  landingRef.current = landing;
  const landingKey = landing?.kind === 'message' ? landing.id : landing?.kind ?? null;
  const prevLandingKeyRef = useRef(landingKey);
  if (landingKey !== prevLandingKeyRef.current) {
    prevLandingKeyRef.current = landingKey;
    if (landing?.kind === 'message' && !readerScrolledRef.current) landingEndedRef.current = false;
  }
  const scrollTo = useCallback((offset: number, animated = false) => {
    flashListRef.current?.scrollToOffset({ offset, animated, skipFirstItemOffset: true });
  }, []);
  const updateTailSlack = useCallback((next: number) => {
    tailSlackRef.current = next;
    setTailSlack(next);
  }, []);

  const rowSignature = `${chronologicalData.length}:${chronologicalData[0]?.id ?? ''}:${chronologicalData.at(-1)?.id ?? ''}`;
  const prevRowSignatureRef = useRef(rowSignature);

  useLayoutEffect(() => {
    const restoreY = pendingCollapseRestoreYRef.current;
    if (restoreY === null) return;
    pendingCollapseRestoreYRef.current = null;
    if (tailSlack > 0) scrollTo(restoreY);
  }, [scrollTo, tailSlack]);

  useLayoutEffect(() => {
    const current = preview.snapshot();
    if (current && ids.has(current.message.id)) preview.remove(current.message.id);
    preview.retainKeys(ids);

    const activeKeys = new Set(chronologicalData.map(resolveKey));
    for (const map of [itemTypesByKeyRef.current, measuredRowHeightsRef.current]) {
      for (const key of map.keys()) if (!activeKeys.has(key)) map.delete(key);
    }
    if (prevRowSignatureRef.current !== rowSignature) {
      prevRowSignatureRef.current = rowSignature;
      pendingCollapseRestoreYRef.current = null;
      collapseRestoreGuardRef.current = null;
      if (tailSlackRef.current > 0) updateTailSlack(0);
    }
  }, [chronologicalData, ids, preview, resolveKey, rowSignature, updateTailSlack]);

  const { container, tailPad, isHeadAligned } = useMemo(
    () => normalizeContentContainerStyle(contentContainerStyle, headAligned),
    [contentContainerStyle, headAligned],
  );

  const bottomInset = useRef(0);
  const insetAtLastScroll = useRef(0);
  const [readingHistory, setReadingHistory] = useState(false);
  const viewportHeightRef = useRef(0);
  const contentHeightRef = useRef(0);
  const footerHeightRef = useRef(0);
  const nativeScrollYRef = useRef(0);
  const mvcpShiftPendingRef = useRef(false);
  const userGesturingRef = useRef(false);
  const committedViewportHeightRef = useRef(0);
  const committedContentHeightRef = useRef(0);
  const committedChildHeightRef = useRef(0);
  const committedRowSignatureRef = useRef(rowSignature);
  const tailPadRef = useRef(tailPad);
  tailPadRef.current = tailPad;

  const chronDataRef = useRef(chronologicalData);
  chronDataRef.current = chronologicalData;
  const rowSignatureRef = useRef(rowSignature);
  rowSignatureRef.current = rowSignature;

  const callbacks = {
    onVisibleHeightChange, pinTailOnLayout, onLayoutCommitted, onLayout, onContentSizeChange,
    onScroll, onScrollBeginDrag, onScrollEndDrag, onMomentumScrollEnd, onViewableItemsChanged,
    onStartReached, onWheel, onTouchMove, onKeyDown,
  };
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const getViewportHeight = useCallback(() => {
    // Prefer the live ScrollView layout/scroll viewport height over FlashList's
    // cached window size so viewport shrinks (e.g. thinking bar or keyboard)
    // immediately compute the exact bottom offset.
    const height = viewportHeightRef.current || flashListRef.current?.getWindowSize?.()?.height || 0;
    return Math.max(0, height - bottomInset.current);
  }, []);

  // FlashList measures its entire host. Rows behind the keyboard are outside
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

  const getMeasuredBaseHeight = useCallback(() => {
    const list = flashListRef.current;
    const dims = chronDataRef.current.length > 0 ? list?.getChildContainerDimensions?.() : undefined;
    if (!dims || dims.height <= 0) return null;
    return (list?.getFirstItemOffset?.() ?? 0) + dims.height + footerHeightRef.current + tailPadRef.current;
  }, []);

  /** FlashList's measured content height excluding temporary collapse slack. */
  const getBaseContentHeight = useCallback(
    () => getMeasuredBaseHeight() ?? Math.max(0, contentHeightRef.current - tailSlackRef.current),
    [getMeasuredBaseHeight],
  );

  /** Measured content height directly (no upward Math.max clamp) so shrinking pills settle cleanly. */
  const getContentHeight = useCallback(() => {
    const base = getMeasuredBaseHeight();
    return base !== null ? base + tailSlackRef.current : contentHeightRef.current;
  }, [getMeasuredBaseHeight]);

  const scrollToBottomSync = useCallback(
    (animated = false) => {
      if (!flashListRef.current) return;
      const target = Math.max(0, getContentHeight() - getViewportHeight());
      if (target <= 0 && Math.abs(nativeScrollYRef.current) <= 0.5) return;
      if (!animated && Math.abs(target - nativeScrollYRef.current) <= 0.5) return;
      scrollTo(target, animated);
    },
    [getContentHeight, getViewportHeight, scrollTo],
  );

  // Trim collapse slack strictly from below the viewport as the reader scrolls up.
  const trimTailSlack = useCallback((nativeY: number, baseContentH: number, viewportH: number) => {
    const current = tailSlackRef.current;
    if (current <= 0 || baseContentH <= 0 || viewportH <= 0) return;
    const visibleSlack = nativeY + viewportH - baseContentH;
    const next = visibleSlack < 0.5 ? 0 : Math.min(current, visibleSlack);
    if (current - next < 0.5 && next > 0) return;
    updateTailSlack(next);
  }, [updateTailSlack]);

  const getRowLayout = useCallback((rowId: string): RoomSendListRowLayout | undefined => {
    const list = flashListRef.current;
    const chronIndex = list ? chronDataRef.current.findIndex((row) => row.id === rowId) : -1;
    const layout = chronIndex >= 0 ? list?.getLayout?.(chronIndex) : undefined;
    if (!layout?.isHeightMeasured) return undefined;
    return { y: (list?.getFirstItemOffset?.() ?? 0) + layout.y, height: layout.height };
  }, []);

  const endLanding = useCallback(() => {
    if (landingEndedRef.current) return;
    landingEndedRef.current = true;
    setOpeningHintDone(true);
  }, []);

  const messageLandingOffset = useCallback((): number | null => {
    const target = landingRef.current;
    const list = flashListRef.current;
    if (target?.kind !== 'message' || !list) return null;
    const index = chronDataRef.current.findIndex((row) => row.id === target.id);
    const layout = index >= 0 ? list.getLayout?.(index) : undefined;
    const viewportH = getViewportHeight();
    const contentH = getContentHeight();
    if (!layout || viewportH <= 0 || contentH <= 0) return null;
    return clamp((list.getFirstItemOffset?.() ?? 0) + layout.y, 0, contentH - viewportH);
  }, [getContentHeight, getViewportHeight]);

  /**
   * Put the viewport back on the opening landing: the newest end, or the top of
   * the landing row, found by id in the current rows. Returns true when it
   * scrolled.
   */
  const holdLanding = useCallback((): boolean => {
    const target = landingRef.current;
    if (!target || landingEndedRef.current) return false;
    const index = target.kind === 'message' ? chronDataRef.current.findIndex((row) => row.id === target.id) : -1;
    // The newest end, or where a message landing waits for its row to load.
    if (index < 0) {
      const maxOffset = Math.max(0, getContentHeight() - getViewportHeight());
      if (Math.abs(maxOffset - nativeScrollYRef.current) <= 0.5) return false;
      scrollToBottomSync(false);
      return true;
    }
    const offset = messageLandingOffset();
    if (offset === null || Math.abs(offset - nativeScrollYRef.current) <= 0.5) return false;
    scrollTo(offset);
    return true;
  }, [getContentHeight, getViewportHeight, messageLandingOffset, scrollTo, scrollToBottomSync]);

  useImperativeHandle(
    ref,
    () => ({
      scrollToOffset({ offset, animated = false }) {
        const target = clamp(offset, 0, Math.max(0, getContentHeight() - getViewportHeight()));
        const landingOffset = messageLandingOffset();
        if (landingOffset === null || Math.abs(target - landingOffset) > 2) endLanding();
        if (!flashListRef.current) return;
        if (!animated && Math.abs(target - nativeScrollYRef.current) <= 0.5) return;
        scrollTo(target, animated);
      },
      scrollToIndex({ index, viewPosition = 0, animated = false }) {
        // Use a single synchronous cancellable scrollToOffset from FlashList's
        // layout estimate instead of FlashList's uncancellable 5-step async
        // scrollToIndex loop, so any reader drag/wheel/touch immediately wins.
        const list = flashListRef.current;
        const rows = chronDataRef.current;
        const chronIndex = rows.length > 0 ? clamp(index, 0, rows.length - 1) : -1;
        if (landingRef.current?.kind !== 'message' || viewPosition !== 0 || rows[chronIndex]?.id !== landingRef.current.id) {
          endLanding();
        }
        const contentH = getContentHeight();
        const viewportH = getViewportHeight();
        if (!list || rows.length === 0 || contentH <= 0 || viewportH <= 0) return;
        const maxOffset = Math.max(0, contentH - viewportH);
        const layout = list.getLayout?.(chronIndex);
        const raw = layout
          ? (list.getFirstItemOffset?.() ?? 0) + layout.y - (viewportH - layout.height) * clamp(viewPosition, 0, 1)
          : rows.length > 1 ? (chronIndex / (rows.length - 1)) * maxOffset : 0;
        scrollTo(clamp(raw, 0, maxOffset), animated);
      },
      scrollToEnd(params) {
        if (landingRef.current?.kind !== 'tail') endLanding();
        scrollToBottomSync(Boolean(params?.animated));
      },
      getRowLayout,
      isRowMeasured: (rowId: string) => getRowLayout(rowId) !== undefined,
      getViewportHeight,
      getContentHeight,
    }),
    [endLanding, getContentHeight, getRowLayout, getViewportHeight, messageLandingOffset, scrollTo, scrollToBottomSync],
  );

  const normalizeScrollEvent = useCallback(
    (
      event: ListScrollEvent,
      preservePinnedGrowth: boolean,
    ): { mapped: ListScrollEvent; layoutLag: boolean; rawTailDistance: number } => {
      const native = event.nativeEvent;
      const nativeY = native.contentOffset?.y ?? 0;
      const prevContentH = contentHeightRef.current;
      const contentH = native.contentSize?.height || prevContentH;
      if (Platform.OS === 'ios' && native.contentInset) bottomInset.current = native.contentInset.bottom;
      const viewportH = Math.max(0, (native.layoutMeasurement?.height || viewportHeightRef.current) - bottomInset.current);
      const insetChanged = insetAtLastScroll.current !== bottomInset.current;
      insetAtLastScroll.current = bottomInset.current;
      const prevNativeY = nativeScrollYRef.current;
      nativeScrollYRef.current = nativeY;
      if (native.contentSize?.height) contentHeightRef.current = native.contentSize.height;
      if (native.layoutMeasurement?.height) viewportHeightRef.current = native.layoutMeasurement.height;
      const maxOffset = Math.max(0, contentH - viewportH);
      const rawTailDistance = Math.max(0, maxOffset - nativeY);
      const contentChanged = Boolean(
        native.contentSize?.height &&
        prevContentH > 0 &&
        Math.abs(native.contentSize.height - prevContentH) > 0.5,
      );
      if (!preservePinnedGrowth || rawTailDistance <= 0.5) {
        mvcpShiftPendingRef.current = false;
      }
      // On a chronological list, cold-open settle, bottom content growth, or
      // IME inset frames increase maxOffset without the reader scrolling up.
      // Report that lag as metadata instead of falsely unpinning or issuing a
      // competing scroll command from onScroll.
      const layoutShiftActive = mvcpShiftPendingRef.current || contentChanged;
      const layoutLag =
        preservePinnedGrowth &&
        rawTailDistance > 0.5 &&
        !userGesturingRef.current &&
        (insetChanged || nativeY >= prevNativeY - 0.5 || layoutShiftActive) &&
        Boolean(callbacksRef.current.pinTailOnLayout?.());
      if (layoutLag && nativeY < prevNativeY - 0.5 && !contentChanged) {
        mvcpShiftPendingRef.current = false;
      }
      return {
        layoutLag,
        rawTailDistance,
        mapped: {
          ...event,
          nativeEvent: {
            ...native,
            contentOffset: {
              ...native.contentOffset,
              y: nativeY,
            },
            contentSize: native.contentSize ?? { width: 0, height: contentH },
            layoutMeasurement: { width: native.layoutMeasurement?.width ?? 0, height: viewportH },
          },
        } as ListScrollEvent,
      };
    },
    [],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      callbacksRef.current.onVisibleHeightChange?.(getViewportHeight());
      callbacksRef.current.onLayout?.(event);
    },
    [getViewportHeight],
  );

  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      const prevHeight = contentHeightRef.current;
      contentHeightRef.current = height;
      if (height > 0 && Math.abs(height - prevHeight) > 0.5 && callbacksRef.current.pinTailOnLayout?.()) {
        mvcpShiftPendingRef.current = true;
      }
      // A scroll made in the layout commit can run before the native content
      // has its new height and stop short at the old end. Native reports the
      // new height here, so the landing is put back once more.
      holdLanding();
      callbacksRef.current.onContentSizeChange?.(width, height);
    },
    [holdLanding],
  );

  const handleScroll = useCallback(
    (event: ListScrollEvent) => {
      const { mapped, layoutLag, rawTailDistance } = normalizeScrollEvent(event, true);
      const scrollY = mapped.nativeEvent.contentOffset.y;
      const guard = collapseRestoreGuardRef.current;
      let skipSlackTrim = false;
      if (guard !== null) {
        if (
          scrollY >= guard.restoreY - 1 ||
          userGesturingRef.current ||
          Date.now() > guard.expiresAt
        ) {
          collapseRestoreGuardRef.current = null;
        } else if (Math.abs(scrollY - guard.clampedY) <= 4) {
          // One-shot stale clamped scroll event queued from the shrink commit
          // before our synchronous pre-paint scrollToOffset(restoreY) landed.
          collapseRestoreGuardRef.current = null;
          skipSlackTrim = true;
          scrollTo(guard.restoreY);
        } else {
          collapseRestoreGuardRef.current = null;
        }
      }
      // A scroll the reader did not make (a queued library scroll, a late
      // measurement) cannot move an opening landing; a reader scroll has
      // already ended it through its drag, wheel, touch or key event.
      const heldLanding = !skipSlackTrim && !userGesturingRef.current && holdLanding();
      if (heldLanding) skipSlackTrim = true;
      if (!skipSlackTrim) {
        trimTailSlack(
          scrollY,
          getBaseContentHeight(),
          mapped.nativeEvent.layoutMeasurement.height,
        );
      }
      callbacksRef.current.onScroll?.(mapped, { layoutLag: layoutLag || skipSlackTrim });
      if (nativeKeyboard) {
        if (keyboardPinThreshold !== undefined && !heldLanding) {
          setReadingHistory(!layoutLag && !skipSlackTrim && rawTailDistance > keyboardPinThreshold);
        }
        publishVisible();
      }
    },
    [
      nativeKeyboard,
      getBaseContentHeight,
      holdLanding,
      keyboardPinThreshold,
      normalizeScrollEvent,
      publishVisible,
      scrollTo,
      trimTailSlack,
    ],
  );

  const interruptByReader = useCallback(() => {
    readerScrolledRef.current = true;
    mvcpShiftPendingRef.current = false;
    collapseRestoreGuardRef.current = null;
    endLanding();
  }, [endLanding]);

  const handleScrollBeginDrag = useCallback((event: ListScrollEvent) => {
    userGesturingRef.current = true;
    interruptByReader();
    callbacksRef.current.onScrollBeginDrag?.(event);
  }, [interruptByReader]);

  const handleScrollEndDrag = useCallback(
    (event: ListScrollEvent) => {
      const velocity = event.nativeEvent.velocity?.y;
      if (velocity !== undefined && Math.abs(velocity) <= 0.01) {
        userGesturingRef.current = false;
      }
      const { mapped } = normalizeScrollEvent(event, false);
      callbacksRef.current.onScrollEndDrag?.(mapped);
    },
    [normalizeScrollEvent],
  );

  const handleMomentumScrollEnd = useCallback(
    (event: ListScrollEvent) => {
      userGesturingRef.current = false;
      const { mapped } = normalizeScrollEvent(event, false);
      callbacksRef.current.onMomentumScrollEnd?.(mapped);
    },
    [normalizeScrollEvent],
  );

  const handleWheel = useCallback((event: unknown) => {
    interruptByReader();
    callbacksRef.current.onWheel?.(event);
  }, [interruptByReader]);

  const handleTouchMove = useCallback((event: unknown) => {
    interruptByReader();
    callbacksRef.current.onTouchMove?.(event);
  }, [interruptByReader]);

  const handleKeyDown = useCallback((event: unknown) => {
    if (isScrollKey(event)) interruptByReader();
    callbacksRef.current.onKeyDown?.(event);
  }, [interruptByReader]);

  const handleStartReached = useCallback(() => {
    callbacksRef.current.onStartReached?.();
  }, []);

  const handleCommitLayoutEffect = useCallback(() => {
    const list = flashListRef.current;
    const rows = chronDataRef.current;
    const dims = list?.getChildContainerDimensions?.();
    const childHeight = dims?.height ?? 0;
    const prevChildHeight = committedChildHeightRef.current;
    const currentSignature = rowSignatureRef.current;
    const sameRows = currentSignature === committedRowSignatureRef.current && rows.length > 0;

    // Detect whether an already-measured row shrank in place (e.g. a pill
    // collapsing) rather than an unmeasured row finishing cold-open estimation.
    let measuredRowShrank = false;
    if (list && rows.length > 0) {
      for (let i = 0; i < rows.length; i += 1) {
        const layout = list.getLayout?.(i);
        if (!layout || !layout.isHeightMeasured) continue;
        const key = resolveKey(rows[i]!, i);
        const prevHeight = measuredRowHeightsRef.current.get(key);
        if (prevHeight !== undefined && layout.height < prevHeight - 0.5) {
          measuredRowShrank = true;
        }
        measuredRowHeightsRef.current.set(key, layout.height);
      }
    }
    const hasMeasuredRows = measuredRowHeightsRef.current.size > 0;

    let absorbedShrink = false;
    const baseContentHeight = getBaseContentHeight();
    if (sameRows && prevChildHeight > 0 && childHeight > 0) {
      const delta = childHeight - prevChildHeight;
      if (delta < -0.5 && (measuredRowShrank || !hasMeasuredRows)) {
        const viewportH = getViewportHeight();
        const scrollY = nativeScrollYRef.current;
        const neededSlack =
          scrollY <= 0.5 || viewportH <= 0
            ? 0
            : Math.max(0, scrollY + viewportH - baseContentHeight);
        if (neededSlack > tailSlackRef.current + 0.5) {
          pendingCollapseRestoreYRef.current = scrollY;
          collapseRestoreGuardRef.current = {
            restoreY: scrollY,
            clampedY: Math.max(0, baseContentHeight - viewportH),
            expiresAt: Date.now() + 150,
          };
          updateTailSlack(neededSlack);
          absorbedShrink = true;
        }
      } else if (delta > 0.5 && tailSlackRef.current > 0) {
        // Expanding a row consumes active collapse slack before pushing the tail.
        const remainingSlack = tailSlackRef.current - delta;
        const nextSlack = remainingSlack < 0.5 ? 0 : remainingSlack;
        if (nextSlack !== tailSlackRef.current) updateTailSlack(nextSlack);
      }
    }

    committedChildHeightRef.current = childHeight;
    committedRowSignatureRef.current = currentSignature;

    callbacksRef.current.onLayoutCommitted?.();

    const contentHeight = getContentHeight();
    const changed = Math.abs(committedContentHeightRef.current - contentHeight) > 0.5;
    committedContentHeightRef.current = contentHeight;
    // The composer shares the column, so a taller composer is a shorter list.
    const resized = Math.abs(committedViewportHeightRef.current - viewportHeightRef.current) > 0.5;
    committedViewportHeightRef.current = viewportHeightRef.current;
    if (
      !absorbedShrink &&
      (!nativeKeyboard || changed || resized) &&
      callbacksRef.current.pinTailOnLayout?.()
    ) {
      if (changed) mvcpShiftPendingRef.current = true;
      scrollToBottomSync(false);
    }
    // Rows that load, measure or arrive cannot move an opening landing.
    if (!absorbedShrink) holdLanding();
    if (rows.length > 0 && childHeight > 0) setOpeningHintDone(true);
  }, [
    nativeKeyboard,
    getBaseContentHeight,
    getContentHeight,
    getViewportHeight,
    holdLanding,
    resolveKey,
    scrollToBottomSync,
    updateTailSlack,
  ]);

  const handleViewableItemsChanged = useCallback(
    (info: {
      viewableItems: ViewToken<ChatDisplayMessage>[];
      changed: ViewToken<ChatDisplayMessage>[];
    }) => {
      if (nativeKeyboard) {
        candidates.current = info.viewableItems;
        publishVisible();
      } else {
        callbacksRef.current.onViewableItemsChanged?.(info);
      }
    },
    [nativeKeyboard, publishVisible],
  );

  const getItemType = useCallback(
    (item: ChatDisplayMessage, index: number): TranscriptItemType => {
      const key = resolveKey(item, index);
      const cached = itemTypesByKeyRef.current.get(key);
      if (cached) return cached;
      const type = transcriptItemType(item);
      itemTypesByKeyRef.current.set(key, type);
      return type;
    },
    [resolveKey],
  );

  const flashRenderItem = useCallback<NonNullable<FlashListProps<ChatDisplayMessage>['renderItem']>>(
    ({ item, index }) => {
      if (!renderItem) return null;
      return renderItem({ item, index, separators });
    },
    [renderItem],
  );

  const handleFooterLayout = useCallback(
    (event: { nativeEvent: { layout: { height: number } } }) => {
      footerHeightRef.current = event.nativeEvent.layout.height;
    },
    [],
  );

  const visualTailFooter = useMemo(() => {
    const content = renderSlot(ListFooterComponent);
    if (!content && tailSlack === 0) {
      footerHeightRef.current = 0;
      return null;
    }
    return (
      <YStack>
        {content ? <YStack onLayout={handleFooterLayout}>{content}</YStack> : null}
        {tailSlack > 0 ? <YStack height={tailSlack} testID="transcript-collapse-slack" /> : null}
      </YStack>
    );
  }, [ListFooterComponent, handleFooterLayout, tailSlack]);

  // First-render hint only, resolved from the landing id against the rows of
  // this render.
  let initialScrollIndex: number | undefined;
  if (!openingHintDone && landing && chronologicalData.length > 0) {
    const index = landing.kind === 'message' ? chronologicalData.findIndex((row) => row.id === landing.id) : -1;
    initialScrollIndex = index >= 0 ? index : chronologicalData.length - 1;
  }

  const emptyList = chronologicalData.length === 0;
  // Remount FlashList once across cold empty -> populated opens for plain bottom-anchored
  // transcripts so RecyclerViewManager initializes with initialScrollIndex intact; keep
  // head-aligned / header-bearing lists (e.g. thread leadBlock) mounted in place.
  const listKey = emptyList && !isHeadAligned && !ListHeaderComponent ? 'empty' : 'populated';

  return (
    <ContainedList
      key={listKey}
      list={FlashList<ChatDisplayMessage>}
      container={container}
      {...props}
      {...(nativeKeyboard && {
        renderScrollComponent: KeyboardChatScrollView,
        ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView }),
        keyboardLiftBehavior: readingHistory ? 'never' : 'whenAtEnd',
        inverted: false,
        offset: keyboardOffset,
        onContentInsetChange,
      })}
      ref={flashListRef}
      data={chronologicalData}
      keyExtractor={resolveKey}
      getItemType={getItemType}
      renderItem={flashRenderItem}
      initialScrollIndex={initialScrollIndex}
      maintainVisibleContentPosition={emptyList ? MVCP_DISABLED : MVCP_CONFIG}
      ListHeaderComponent={ListHeaderComponent}
      ListFooterComponent={visualTailFooter}
      ListEmptyComponent={emptyList ? ListEmptyComponent : null}
      onStartReached={handleStartReached}
      onStartReachedThreshold={onStartReachedThreshold}
      onCommitLayoutEffect={handleCommitLayoutEffect}
      onLayout={handleLayout}
      onContentSizeChange={handleContentSizeChange}
      onScroll={handleScroll}
      onScrollBeginDrag={handleScrollBeginDrag}
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollEnd={handleMomentumScrollEnd}
      onViewableItemsChanged={handleViewableItemsChanged}
      {...(Platform.OS === 'web' || onWheel ? { onWheel: handleWheel } : null)}
      {...(Platform.OS === 'web' || onTouchMove ? { onTouchMove: handleTouchMove } : null)}
      {...(Platform.OS === 'web' || onKeyDown ? { onKeyDown: handleKeyDown } : null)}
    />
  );
});
