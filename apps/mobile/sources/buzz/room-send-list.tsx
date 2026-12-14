import React, { forwardRef, memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent, type ViewToken } from 'react-native';
import { FlashList, type FlashListProps, type FlashListRef } from '@shopify/flash-list';
import { useStore } from 'zustand';
import { AndroidChatScrollView, ChatKeyboardScrollView } from '@/ui/grammar-chat-keyboard';
import { ContainedList, STEP } from '@/ui/grammar';
import { WebTranscriptCell } from '@/ui/grammar-root';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomTranscriptStore } from './room-transcript-store';
import { observeAttachmentRows } from './artifact-viewport';
import { TranscriptRowIdentity } from './transcript-row-identity';
import { hasCardBody, isPillMessage } from './transcript-pills';
import { TranscriptCellPart, transcriptHeadOwner, transcriptListIds, transcriptListIndex } from './transcript-row-part';

/** Coarse immutable recycling buckets for FlashList cell reuse. */
export type TranscriptItemType = 'prose' | 'long-prose' | 'pill' | 'activity' | 'card';

// A body of this length can fill a phone viewport on its own. FlashList
// estimates unmeasured heights by item type, so keep it apart from short prose.
const LONG_PROSE_LENGTH = 1_024;

/** Classify a transcript row into one of four stable recycling buckets. */
export function transcriptItemType(item: ChatDisplayMessage): TranscriptItemType {
  if (item.pillRun || isPillMessage(item)) return 'pill';
  if (item.isAgentActivity) return 'activity';
  if (hasCardBody(item) && (!item.choice || item.choice.mode === 'poll' || item.choice.runId)) {
    return 'card';
  }
  if (Platform.OS === 'android' && item.text.length >= LONG_PROSE_LENGTH) return 'long-prose';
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
  /** Initial tail-pin state before scroll events arrive. */
  initialTailPinned?: boolean;
  /** Subscribes native scroll chrome to tail-pin transitions without re-rendering cells. */
  subscribeTailPinned?: (listener: (pinned: boolean) => void) => () => void;
  /** Subscribes Android's monotonic tail anchor to positive content-height growth deltas. */
  subscribeTailGrowth?: (listener: (delta: number) => void) => () => void;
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
  initialTailPinned, subscribeTailPinned, subscribeTailGrowth,
  onScroll, onViewableItemsChanged, ...props
}, ref) {
  const { roomId } = store;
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
  // The keyboard's bottom inset, and the last offset: rows under the keyboard are not read.
  const inset = useRef(0);
  const offset = useRef(0);
  // The content and viewport heights while no keyboard covers the list.
  const tail = useRef({ content: 0, height: 0 });
  const viewable = useRef<ViewToken<string>[]>([]);
  const attachmentViewable = useRef<ViewToken<string>[]>([]);
  const report = useRef(onViewableItemsChanged);
  report.current = onViewableItemsChanged;

  const visibleBodyRows = useCallback((tokens: ViewToken<string>[]) => {
    const rows = store.getState().rowsById;
    const node = list.current;
    const bottom = offset.current + (node?.getWindowSize().height ?? 0) - inset.current;
    const top = node ? node.getFirstItemOffset() : 0;
    return tokens.filter(token => {
      if (!rows.has(token.item)) return false;
      const box = inset.current > 0 && token.index != null ? node?.getLayout(token.index) : undefined;
      return !box || top + box.y < bottom;
    });
  }, [store]);

  const publishVisible = useCallback(() => {
    if (!report.current) return;
    const rows = store.getState().rowsById;
    const viewableItems = visibleBodyRows(viewable.current).map(token => ({
      ...token, item: rows.get(token.item)!,
    }));
    report.current({ viewableItems });
  }, [store, visibleBodyRows]);

  const publishAttachmentVisibility = useCallback(() => {
    if (!roomId) return;
    // A provisional send keeps its row key when the upload supplies its message ID.
    observeAttachmentRows(roomId, visibleBodyRows(attachmentViewable.current).map(token => token.item));
  }, [roomId, visibleBodyRows]);

  useLayoutEffect(() => {
    if (isEmpty || !roomId) return;
    return () => {
      attachmentViewable.current = [];
      observeAttachmentRows(roomId, []);
    };
  }, [isEmpty, roomId]);

  // Keep FlashList's default delay for the read and unread observers.
  const attachmentViewability = useMemo(() => [{
    viewabilityConfig: { minimumViewTime: 0 },
    onViewableItemsChanged: ({ viewableItems }: { viewableItems: ViewToken<string>[] }) => {
      attachmentViewable.current = viewableItems;
      publishAttachmentVisibility();
    },
  }], [publishAttachmentVisibility]);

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
  // A jump into history opens on the target's head. A jump to the newest
  // message shares the list's normal tail placement and visibility check.
  const targetIndex = initialRowId ? rowIds.indexOf(store.key(initialRowId)) : -1;
  const initialIndex = targetIndex >= 0 && targetIndex < rowIds.length - 1
    ? transcriptListIndex(targetIndex) : undefined;
  // FlashList caps the first batch to the viewport. Let it measure that
  // viewport together on Android for both tail opens and anchored opens.
  const overrideProps = Platform.OS === 'android' && !isEmpty
    ? { ...props.overrideProps, initialDrawBatchSize: ids.length }
    : props.overrideProps;

  return <ContainedList
    {...props}
    // Rows arriving into an empty list remount it, so it opens on them.
    key={isEmpty ? 'empty' : 'transcript'}
    list={FlashList<string>}
    {...(Platform.OS === 'web' && { CellRendererComponent: WebTranscriptCell })}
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
    initialScrollIndex={initialIndex}
    overrideProps={overrideProps}
    maintainVisibleContentPosition={maintainVisibleContentPosition}
    onLoad={isEmpty ? undefined : props.onLoad}
    {...(Platform.OS !== 'web' && {
      renderScrollComponent: ChatKeyboardScrollView,
      ...(Platform.OS === 'android' && {
        ScrollViewComponent: AndroidChatScrollView,
        initialTailPinned,
        subscribeTailPinned,
        subscribeTailGrowth,
      }),
      keyboardLiftBehavior: 'whenAtEnd',
      offset: keyboardOffset,
      onContentInsetChange: (value: { bottom: number }) => {
        // A keyboard opening over a reader at the newest message keeps the
        // newest message above it, as when the keyboard lifts the list itself.
        const atTail = tail.current.content - tail.current.height - offset.current <= TAIL_SLOP;
        const opening = value.bottom > inset.current;
        inset.current = value.bottom;
        publishVisible();
        publishAttachmentVisibility();
        if (opening && atTail) list.current?.scrollToEnd({ animated: false });
      },
    })}
    onScroll={(event: ListScrollEvent) => {
      const native = event.nativeEvent;
      const previousInset = inset.current;
      if (Platform.OS === 'ios' && native.contentInset) inset.current = native.contentInset.bottom;
      offset.current = native.contentOffset.y;
      // FlashList reports viewability before forwarding the scroll event.
      if (previousInset || inset.current) publishAttachmentVisibility();
      if (!inset.current) tail.current = { content: native.contentSize.height, height: native.layoutMeasurement.height };
      const height = Math.max(0, native.layoutMeasurement.height - inset.current);
      onScroll?.(!inset.current ? event : { ...event, nativeEvent: { ...native, layoutMeasurement: { ...native.layoutMeasurement, height } } });
    }}
    onViewableItemsChanged={viewabilityChanged}
    {...(roomId && { viewabilityConfigCallbackPairs: attachmentViewability })}
  />;
});
