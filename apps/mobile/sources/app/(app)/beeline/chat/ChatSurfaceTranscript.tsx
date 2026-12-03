import { useStore } from 'zustand';
import { memo, useCallback, useLayoutEffect, useRef, type ReactElement, type ReactNode, type RefObject } from 'react';
import type { ViewToken } from 'react-native';
import { YStack } from 'tamagui';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { RoomSendList, type RoomSendListRef } from '@/buzz/room-send-list';
import { isScrollKey, type TranscriptLanding } from '@/buzz/transcript-landing';
import { StarPromptCard, type useStarPrompt } from '@/components/buzz/StarPromptCard';
import { beginDesktopScrollbarDrag } from '@/buzz/transcript-scroll-adapters';
import type { TranscriptScrollController } from '@/buzz/transcript-navigation';
import type { TranscriptPositions } from '@/buzz/transcript-positions';
import { PHONE_TRANSCRIPT_TAIL_PADDING } from '@/buzz/room-bottom-chrome';
import { chatKeyboardPlatform } from '@/ui/grammar-chat-keyboard';
import { RoomUnreadControls } from '@/components/buzz/RoomUnreadControls';
import { KeyboardChatControls, DesktopScroll, ListPad } from '@/ui/grammar';
import { TAIL_PIN_THRESHOLD } from './chat-surface-values';

type Props = {
  keyboardOffset?: number;
  desktopTranscript: boolean;
  followDesktopTail?: () => void;
  setDesktopScrollNode: (node: HTMLElement | null) => void;
  handleDesktopScroll: (event: { currentTarget: HTMLElement; }) => void;
  scrollController: TranscriptScrollController<ChatDisplayMessage>;
  setDesktopContentNode: (node: HTMLElement | null) => void;
  hasTranscriptMessages: boolean;
  emptyLedger: ReactElement | null;
  transcriptHistoryLine: ReactNode;
  getDesktopRowRefCallback: (id: string) => (node: HTMLElement | null) => void;
  renderItem: ({ item }: { item: ChatDisplayMessage }) => ReactElement;
  transcriptForwardLine: ReactNode;
  transcriptStore: import('@/buzz/room-transcript-store').RoomTranscriptStore;
  flatListRef: RefObject<RoomSendListRef | null>;
  isArchived: boolean;
  phoneContentHeightRef: RefObject<number>;
  phoneScrollOffsetRef: RefObject<number>;
  observePhoneTailOffset: (tailDistance: number) => void;
  transcriptPositions: TranscriptPositions;
  observeVisibleTranscriptMessages: ({ viewableItems }: { viewableItems: ViewToken<ChatDisplayMessage>[]; }) => void;
  allowOlderHistoryRef: RefObject<boolean>;
  phoneListHeightRef: RefObject<number>;
  phoneUnderfill: { observeListHeight: (height: number) => void; observeContentHeight: (height: number) => void; };
  loadOlderTranscriptIfReaderAsked: () => void;
  starPrompt: ReturnType<typeof useStarPrompt>;
  desktopExperience: boolean;
  turnChromeTopInset: number;
  isCorner: boolean;
  newMessageBadgeCount: number;
  newestJumpDiscShown: boolean;
  landAtNewestMessage: () => void;
  /** Where the phone list lands on open, by row id. */
  landing?: TranscriptLanding | null;
  /** The transcript's first (oldest) block: a thread's title block (header B). */
  leadBlock?: ReactNode;
};

const DesktopRow = memo(function DesktopRow({ transcriptStore, rowId, renderItem, getDesktopRowRefCallback }:
  Pick<Props, 'transcriptStore' | 'renderItem' | 'getDesktopRowRefCallback'> & { rowId: string }) {
  const row = useStore(transcriptStore, state => state.rowsById.get(rowId));
  if (!row) return null;
  return (
    <YStack data-row-id={row.id} ref={getDesktopRowRefCallback(row.id) as never}>
      {renderItem({ item: row })}
    </YStack>
  );
});

function DesktopRows({ followDesktopTail, ...props }: Pick<Props, 'transcriptStore' | 'renderItem' | 'getDesktopRowRefCallback' | 'followDesktopTail'>) {
  const ids = useStore(props.transcriptStore, state => state.orderedIds);
  useLayoutEffect(() => {
    if (ids.length) followDesktopTail?.();
  }, [ids, followDesktopTail]);
  return ids.map(id => <DesktopRow key={id} rowId={id} {...props} />);
}

export const ChatSurfaceTranscript = memo(function ChatSurfaceTranscript({
  keyboardOffset,
  desktopTranscript,
  followDesktopTail,
  setDesktopScrollNode,
  handleDesktopScroll,
  scrollController,
  setDesktopContentNode,
  hasTranscriptMessages,
  emptyLedger,
  transcriptHistoryLine,
  getDesktopRowRefCallback,
  renderItem,
  transcriptForwardLine,
  transcriptStore,
  flatListRef,
  isArchived,
  phoneContentHeightRef,
  phoneScrollOffsetRef,
  observePhoneTailOffset,
  transcriptPositions,
  observeVisibleTranscriptMessages,
  allowOlderHistoryRef,
  phoneListHeightRef,
  phoneUnderfill,
  loadOlderTranscriptIfReaderAsked,
  starPrompt,
  desktopExperience,
  turnChromeTopInset,
  isCorner,
  newMessageBadgeCount,
  newestJumpDiscShown,
  landAtNewestMessage,
  landing = null,
  leadBlock,
}: Props) {
  const { native, dismissMode } = chatKeyboardPlatform();
  const tailDistanceFromEvent = useCallback(
    (nativeEvent: {
      contentOffset: { y: number };
      contentSize?: { height: number };
      layoutMeasurement?: { height: number };
    }) => {
      const contentH = nativeEvent.contentSize?.height ?? phoneContentHeightRef?.current ?? 0;
      const viewportH = nativeEvent.layoutMeasurement?.height ?? phoneListHeightRef?.current ?? 0;
      return Math.max(0, contentH - viewportH - nativeEvent.contentOffset.y);
    },
    [phoneContentHeightRef, phoneListHeightRef],
  );

  const touchStartRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const clearTouch = () => { touchStartRef.current = null; };
  const touchPoint = (e: any) => {
    const t = (e?.touches ?? e?.changedTouches ?? e?.nativeEvent?.touches)?.[0];
    return typeof t?.clientX === 'number' && typeof t?.clientY === 'number' ? t : null;
  };
  const footer = starPrompt.prompt || starPrompt.starred || transcriptForwardLine ? (
    <YStack>
      {transcriptForwardLine}
      {starPrompt.prompt || starPrompt.starred ? (
        <YStack paddingTop="4">
          <StarPromptCard
            prompt={starPrompt.prompt}
            busy={starPrompt.busy}
            starred={starPrompt.starred}
            onAnswer={(action) => void starPrompt.answer(action)}
          />
        </YStack>
      ) : null}
    </YStack>
  ) : null;
  const controls = <>
    <RoomUnreadControls
      bottomInset={!desktopExperience && !isArchived ? turnChromeTopInset : undefined}
      corner={isCorner}
      badgeCount={newMessageBadgeCount}
      discVisible={newestJumpDiscShown}
      onJumpToNewest={landAtNewestMessage}
    />
  </>;

  return (<YStack flex={1} position="relative"
    {...(!native && { onScrollEndCapture: scrollController.userScrollEnded })}>
              {desktopTranscript ? (
                // Keep selectable DOM rows mounted across desktop transcript updates.
                <DesktopScroll
                  testID="chat-messages"
                  ref={setDesktopScrollNode as never}
                  {...{
                    onScroll: handleDesktopScroll,
                    onMouseDownCapture: (event: React.MouseEvent<HTMLElement>) => beginDesktopScrollbarDrag(event, scrollController),
                    // A wheel, touch, or scroll-key input is the reader taking the list.
                    onWheel: () => scrollController.userScrolled(),
                    onTouchStart: (e: any) => { touchStartRef.current = touchPoint(e); },
                    onTouchMove: (e: any) => {
                      const s = touchStartRef.current;
                      const p = touchPoint(e);
                      if (s && p && Math.abs(p.clientX - s.clientX) >= Math.abs(p.clientY - s.clientY)) return;
                      scrollController.userScrolled();
                    },
                    onTouchEnd: clearTouch,
                    onTouchCancel: clearTouch,
                    onKeyDown: (e: any) => {
                      if (isScrollKey(e) && !(e.altKey || e.ctrlKey || e.metaKey))
                        scrollController.userScrolled();
                    },
                  }}
                >
                  <YStack
                    ref={setDesktopContentNode as never}
                    padding="4"
                    width="100%"
                    maxWidth={720}
                    alignSelf="center"
                    flexGrow={1}
                    justifyContent={leadBlock ? "flex-start" : "flex-end"}
                  >
                    {leadBlock}
                    {emptyLedger}
                    {hasTranscriptMessages && (
                      <>
                        {transcriptHistoryLine}
                        <DesktopRows followDesktopTail={followDesktopTail} transcriptStore={transcriptStore} renderItem={renderItem} getDesktopRowRefCallback={getDesktopRowRefCallback} />
                        {desktopExperience ? transcriptForwardLine : footer}
                      </>
                    )}
                  </YStack>
                </DesktopScroll>
              ) : (
                <ListPad
                  list={RoomSendList}
                  keyboardOffset={keyboardOffset}
                  keyboardPinThreshold={TAIL_PIN_THRESHOLD}
                  x="4"
                  y="4"
                  // Chronological bottom-anchored list (`RoomSendList` maps
                  // `top` to the visual tail padding at the bottom while
                  // keeping `y="4"` as the consistent visual head gutter
                  // before both empty and filled transcripts).
                  top={isArchived ? undefined : PHONE_TRANSCRIPT_TAIL_PADDING}
                  emptyGrow
                  headAligned={Boolean(leadBlock)}
                  store={transcriptStore}
                  landing={landing}
                  onHostShrink={scrollController.followNow}
                  isLandingHeld={() => scrollController.isLanding() || scrollController.isHoldingLanding()}
                  onIntrinsicHeightChange={phoneUnderfill?.observeContentHeight}
                  testID="chat-messages"
                  ref={flatListRef}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode={dismissMode}
                  showsVerticalScrollIndicator={true}
                  onScroll={(event) => {
                    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
                    phoneScrollOffsetRef.current = contentOffset.y;
                    if (contentSize?.height && phoneContentHeightRef) {
                      phoneContentHeightRef.current = contentSize.height;
                    }
                    const tailDistance = tailDistanceFromEvent(event.nativeEvent);
                    observePhoneTailOffset(tailDistance);
                    transcriptPositions.observeScroll(
                      {
                        ...event.nativeEvent,
                        contentOffset: { ...contentOffset, y: tailDistance },
                      },
                      !native || scrollController.isUserDragging() || scrollController.isLanding(),
                    );
                  }}
                  // One frame, the list's own default. A wider window leaves the
                  // viewability report (which settles the badge and the unread
                  // line) on an offset the list has already scrolled past.
                  scrollEventThrottle={16}
                  onViewableItemsChanged={observeVisibleTranscriptMessages}
                  // A drag is the reader taking the list: it cancels any
                  // landing or follow in progress. These fire only for a real
                  // gesture, never for a programmatic scroll.
                  onScrollBeginDrag={() => {
                    allowOlderHistoryRef.current = true;
                    scrollController.dragStarted();
                  }}
                  onScrollEndDrag={(event) => {
                    // Drag-end precedes momentum-begin. Missing optional velocity is
                    // not proof that the gesture stopped: the drag stays held for a
                    // frame, so momentum-begin can claim it.
                    const velocity = event.nativeEvent.velocity?.y;
                    const momentumMayFollow = velocity === undefined || Math.abs(velocity) > 0.01;
                    // No momentum follows, so this is where the list rests. With
                    // momentum it is an in-flight offset; momentum-end rests it.
                    if (!momentumMayFollow)
                      observePhoneTailOffset(tailDistanceFromEvent(event.nativeEvent));
                    scrollController.dragEnded(momentumMayFollow);
                  }}
                  onMomentumScrollBegin={() => {
                    allowOlderHistoryRef.current = true;
                    scrollController.momentumStarted();
                  }}
                  onMomentumScrollEnd={(event) => {
                    observePhoneTailOffset(tailDistanceFromEvent(event.nativeEvent));
                    scrollController.momentumEnded();
                  }}
                  // React Native Web has no drag events; a wheel or touch
                  // scroll is the same signal there.
                  {...(!native
                    ? {
                        onTouchMove: () => {
                          allowOlderHistoryRef.current = true;
                          scrollController.userScrolled();
                        },
                        onWheel: () => {
                          allowOlderHistoryRef.current = true;
                          scrollController.userScrolled();
                        },
                        onKeyDown: (event: unknown) => {
                          if (!isScrollKey(event)) return;
                          allowOlderHistoryRef.current = true;
                          scrollController.userScrolled();
                        },
                      }
                    : {})}
                  onVisibleHeightChange={(height: number) => {
                    phoneListHeightRef.current = height;
                  }}
                  onLayout={(event) => {
                    phoneUnderfill.observeListHeight(event.nativeEvent.layout.height);
                    if (scrollController.isLanding() || scrollController.isHoldingLanding()) scrollController.observeLayout();
                  }}
                  onContentSizeChange={(_width, height) => {
                    if (phoneContentHeightRef) phoneContentHeightRef.current = height;
                    transcriptPositions.observeContentSize(height);
                    scrollController.observeLayout();
                  }}
                  renderItem={renderItem}
                  onStartReached={loadOlderTranscriptIfReaderAsked}
                  onStartReachedThreshold={0.5}
                  ListEmptyComponent={emptyLedger}
                  // Visual head slot (rendered at the top of the chronological FlashList
                  // across both empty and populated states so `leadBlock` never remounts).
                  ListHeaderComponent={
                    leadBlock || transcriptHistoryLine || (hasTranscriptMessages && emptyLedger) ? (
                      <>
                        {leadBlock}
                        {transcriptHistoryLine}
                        {hasTranscriptMessages && emptyLedger}
                      </>
                    ) : null
                  }
                  // Visual tail slot (rendered at the bottom of the chronological FlashList).
                  ListFooterComponent={footer}
                />
              )}
              {native ? <KeyboardChatControls keyboardOffset={keyboardOffset}>{controls}</KeyboardChatControls> : controls}
            </YStack>);
});
