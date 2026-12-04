import React, { forwardRef, memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { useStore } from 'zustand';
import { AndroidChatScrollView, ChatKeyboardScrollView } from '@/ui/grammar-chat-keyboard';
import { ContainedList, STEP } from '@/ui/grammar';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomTranscriptStore } from './room-transcript-store';
import { TranscriptRowIdentity } from './transcript-row-identity';
import { hasCardBody, isPillMessage } from './transcript-pills';
import { TranscriptCellPart, transcriptHeadOwner, transcriptListIds, transcriptListIndex } from './transcript-row-part';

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

export type RoomSendListRef = FlashListRef<string>;

type ListScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/** How far above the newest message still counts as at it when a keyboard opens. */
const TAIL_SLOP = 8;
type RenderItemFn = (info: { item: ChatDisplayMessage }) => React.ReactElement | null;

type Props = Omit<FlashListProps<string>, 'data' | 'renderItem' | 'onViewableItemsChanged' | 'onScroll' | 'contentContainerStyle'> & {
  store: RoomTranscriptStore;
  renderItem: RenderItemFn;
  /** Opens on this row instead of the newest one. */
  initialRowId?: string;
  tailPadding?: number;
  keyboardOffset?: number;
  /** Fraction of the visible height within which new rows follow the tail. */
  followThreshold: number;
  /** The scroll event, with the keyboard-covered height taken off the viewport. */
  onScroll?: (event: ListScrollEvent) => void;
  onViewableItemsChanged?: (info: { viewableItems: ViewToken<ChatDisplayMessage>[] }) => void;
};

export const TranscriptCell = memo(function TranscriptCell({ store, rowId, renderItem }: {
  store: RoomTranscriptStore; rowId: string; renderItem: RenderItemFn;
}) {
  const owner = transcriptHeadOwner(rowId);
  const row = useStore(store, state => state.rowsById.get(owner ?? rowId));
  return row ? <TranscriptRowIdentity.Provider value={owner ?? rowId}>
    <TranscriptCellPart.Provider value={owner ? 'head' : 'body'}>{renderItem({ item: row })}</TranscriptCellPart.Provider>
  </TranscriptRowIdentity.Provider> : null;
});

/** The transcript: one plain FlashList that owns landing, tail follow and older-page anchoring. */
export const RoomSendList = forwardRef<RoomSendListRef, Props>(function RoomSendList({
  store, renderItem, initialRowId, tailPadding = STEP['4'], keyboardOffset, followThreshold,
  onScroll, onViewableItemsChanged, ...props
}, ref) {
  const list = useRef<FlashListRef<string> | null>(null);
  const setList = useCallback((node: FlashListRef<string> | null) => {
    list.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  const rowIds = useStore(store, state => state.orderedIds);
  // Every message is a head row (day caption, byline) and then a body row.
  const ids = useMemo(() => transcriptListIds(rowIds), [rowIds]);
  const isEmpty = ids.length === 0;
  useOlderPageHold(list, ids);
  // The keyboard's bottom inset, and the last offset: rows under the keyboard are not read.
  const inset = useRef(0);
  const offset = useRef(0);
  // The content and viewport heights while no keyboard covers the list.
  const tail = useRef({ content: 0, height: 0 });
  const viewable = useRef<ViewToken<string>[]>([]);
  const report = useRef(onViewableItemsChanged);
  report.current = onViewableItemsChanged;

  const publishVisible = useCallback(() => {
    if (!report.current) return;
    const rows = store.getState().rowsById;
    const node = list.current;
    const bottom = offset.current + (node?.getWindowSize().height ?? 0) - inset.current;
    const top = node ? node.getFirstItemOffset() : 0;
    const viewableItems: ViewToken<ChatDisplayMessage>[] = [];
    for (const token of viewable.current) {
      const row = rows.get(token.item);
      if (!row) continue;
      const box = inset.current > 0 && token.index != null ? node?.getLayout(token.index) : undefined;
      if (box && top + box.y >= bottom) continue;
      viewableItems.push({ ...token, item: row });
    }
    report.current({ viewableItems });
  }, [store]);

  const viewabilityChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken<string>[] }) => {
    viewable.current = viewableItems;
    publishVisible();
  }, [publishVisible]);
  const render = useCallback(({ item }: { item: string }) =>
    <TranscriptCell store={store} rowId={item} renderItem={renderItem} />, [renderItem, store]);

  const container = useMemo(() => ({
    paddingHorizontal: STEP['4'],
    paddingTop: STEP['4'],
    paddingBottom: tailPadding,
    ...(isEmpty && { flexGrow: 1 }),
  }), [tailPadding, isEmpty]);
  const maintainVisibleContentPosition = useMemo(() => ({
    startRenderingFromBottom: true,
    autoscrollToBottomThreshold: followThreshold,
    animateAutoScrollToBottom: false,
  }), [followThreshold]);
  // A jump opens on the target's head, so its caption and byline show too.
  const initialIndex = initialRowId ? transcriptListIndex(rowIds.indexOf(store.key(initialRowId))) : -1;

  return <ContainedList
    {...props}
    // Rows arriving into an empty list remount it, so it opens on them.
    key={isEmpty ? 'empty' : 'transcript'}
    list={FlashList<string>}
    ref={setList}
    container={container}
    data={ids}
    keyExtractor={(id: string) => id}
    getItemType={(id: string) => {
      if (transcriptHeadOwner(id)) return 'head';
      const row = store.getState().rowsById.get(id);
      return row ? transcriptItemType(row) : 'prose';
    }}
    renderItem={render}
    initialScrollIndex={initialIndex >= 0 ? initialIndex : undefined}
    maintainVisibleContentPosition={maintainVisibleContentPosition}
    onLoad={isEmpty ? undefined : props.onLoad}
    {...(Platform.OS !== 'web' && {
      renderScrollComponent: ChatKeyboardScrollView,
      ...(Platform.OS === 'android' && { ScrollViewComponent: AndroidChatScrollView }),
      keyboardLiftBehavior: 'whenAtEnd',
      offset: keyboardOffset,
      onContentInsetChange: (value: { bottom: number }) => {
        // A keyboard opening over a reader at the newest message keeps the
        // newest message above it, as when the keyboard lifts the list itself.
        const atTail = tail.current.content - tail.current.height - offset.current <= TAIL_SLOP;
        const opening = value.bottom > inset.current;
        inset.current = value.bottom;
        publishVisible();
        if (opening && atTail) list.current?.scrollToEnd({ animated: false });
      },
    })}
    onScroll={(event: ListScrollEvent) => {
      const native = event.nativeEvent;
      if (Platform.OS === 'ios' && native.contentInset) inset.current = native.contentInset.bottom;
      offset.current = native.contentOffset.y;
      if (!inset.current) tail.current = { content: native.contentSize.height, height: native.layoutMeasurement.height };
      const height = Math.max(0, native.layoutMeasurement.height - inset.current);
      onScroll?.(!inset.current ? event : { ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
    }}
    onViewableItemsChanged={viewabilityChanged}
  />;
});

/** How long after an older page lands the reader's message is held in place. */
const SETTLE_MS = 500;
const READER_INPUT = ['wheel', 'touchstart', 'pointerdown'] as const;

type Hold = { id: string; top: number };

/**
 * Web: keeps the message the reader is on where it was when an older page
 * loads. FlashList holds the first row on screen in place, but it can briefly
 * place that row from a guessed height, and a head row that loses its caption
 * and byline to the older page shrinks under its own fixed top. Either moves
 * the text under the reader. For a short while after the load this puts the
 * first message body that was on screen back where it was, and stops as soon
 * as the reader scrolls.
 */
export function useOlderPageHold(list: { current: FlashListRef<string> | null }, ids: readonly string[]) {
  const shown = useRef(ids);
  const hold = useRef<Hold | null>(null);
  if (shown.current !== ids) {
    const before = shown.current;
    shown.current = ids;
    const node = list.current;
    if (Platform.OS === 'web' && node && before.length > 0 && ids.indexOf(before[0]!) > 0) {
      hold.current = readerRow(node, before);
    }
  }
  useLayoutEffect(() => {
    const target = hold.current;
    hold.current = null;
    const node = list.current;
    if (!target || !node) return;
    const scroller = node.getScrollableNode() as HTMLElement | null;
    if (!scroller) return;
    let frame = 0;
    let moved = false;
    const stop = () => {
      cancelAnimationFrame(frame);
      for (const type of READER_INPUT) scroller.removeEventListener(type, stop);
      // Let the list read the corrected offset it may have skipped while settling.
      if (moved) scroller.dispatchEvent(new Event('scroll'));
    };
    for (const type of READER_INPUT) scroller.addEventListener(type, stop, { passive: true });
    const until = performance.now() + SETTLE_MS;
    const step = () => {
      const index = ids.indexOf(target.id);
      const box = index >= 0 ? node.getLayout(index) : undefined;
      if (box) {
        const drift = node.getFirstItemOffset() + box.y - scroller.scrollTop - target.top;
        if (Math.abs(drift) >= 1) {
          scroller.scrollTop += drift;
          moved = true;
        }
      }
      if (performance.now() < until) frame = requestAnimationFrame(step);
      else stop();
    };
    frame = requestAnimationFrame(step);
    return stop;
  }, [ids, list]);
}

/** The first message body whose top is on screen, and where it is. */
function readerRow(node: FlashListRef<string>, ids: readonly string[]): Hold | null {
  const scroller = node.getScrollableNode() as HTMLElement | null;
  if (!scroller) return null;
  const { startIndex, endIndex } = node.computeVisibleIndices();
  for (let index = Math.max(0, startIndex); index <= endIndex && index < ids.length; index++) {
    const id = ids[index]!;
    if (transcriptHeadOwner(id)) continue;
    const box = node.getLayout(index);
    const top = box ? node.getFirstItemOffset() + box.y - scroller.scrollTop : -1;
    if (top >= 0) return { id, top };
  }
  return null;
}
