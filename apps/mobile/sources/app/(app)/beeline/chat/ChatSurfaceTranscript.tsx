import { memo, useCallback, useRef, type ReactElement, type ReactNode, type RefObject } from 'react';
import type { ViewToken } from 'react-native';
import { YStack } from 'tamagui';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { RoomSendList, RoomSendPreview, type RoomSendListRef } from '@/buzz/room-send-list';
import { isScrollKey, type TranscriptLanding } from '@/buzz/transcript-landing';
import type { PhoneOpeningLandingMachine } from '@/buzz/phone-transcript-scroll';
import { StarPromptCard, type useStarPrompt } from '@/components/buzz/StarPromptCard';
import type { TranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import type { TranscriptScrubberStore } from '@/buzz/use-transcript-scrubber';
import { PHONE_TRANSCRIPT_TAIL_PADDING } from '@/buzz/room-bottom-chrome';
import { chatKeyboardPlatform } from '@/ui/grammar-chat-keyboard';
import { RoomUnreadControls } from '@/components/buzz/RoomUnreadControls';
import { TranscriptScrubber } from '@/components/buzz/TranscriptScrubber';
import { KeyboardChatControls, DesktopScroll, ListPad } from '@/ui/grammar';
import { TAIL_PIN_THRESHOLD } from './chat-surface-values';

type Props = {
  keyboardOffset?: number;
  desktopTranscript: boolean;
  setDesktopScrollNode: (node: HTMLElement | null) => void;
  handleDesktopScroll: (event: { currentTarget: HTMLElement; }) => void;
  scrollController: TranscriptScrollController<ChatDisplayMessage>;
  setDesktopContentNode: (node: HTMLElement | null) => void;
  transcriptMessages: ChatDisplayMessage[];
  emptyLedger: ReactElement | null;
  transcriptHistoryLine: ReactNode;
  getDesktopRowRefCallback: (id: string) => (node: HTMLElement | null) => void;
  renderItem: ({ item }: { item: ChatDisplayMessage }) => ReactElement;
  transcriptForwardLine: ReactNode;
  sendPreview: RoomSendPreview;
  flatListRef: RefObject<RoomSendListRef | null>;
  phoneRowKey: (rowId: string) => string;
  isArchived: boolean;
  anchoredSegmentActive: boolean;
  phoneContentHeightRef: RefObject<number>;
  phoneScrollOffsetRef: RefObject<number>;
  observePhoneTailOffset: (tailDistance: number) => void;
  transcriptPositions: TranscriptScrubberStore;
  loadNewerTranscriptMessages: () => void;
  observeVisibleTranscriptMessages: ({ viewableItems }: { viewableItems: ViewToken<ChatDisplayMessage>[]; }) => void;
  allowOlderHistoryRef: RefObject<boolean>;
  phoneListHeightRef: RefObject<number>;
  phoneUnderfill: { observeListHeight: (height: number) => void; observeContentHeight: (height: number) => void; };
  detachedFillMeasuredRef: RefObject<boolean>;
  loadOlderTranscriptIfReaderAsked: () => void;
  starPrompt: ReturnType<typeof useStarPrompt>;
  loadOlderTranscriptMessages: () => void;
  desktopExperience: boolean;
  turnChromeTopInset: number;
  isCorner: boolean;
  newMessageBadgeCount: number;
  newestJumpDiscShown: boolean;
  landAtNewestMessage: () => void;
  /** Where the phone list lands on open, by row id. */
  landing?: TranscriptLanding | null;
  /** Shared phone opening-landing state machine from the phone scroll owner. */
  openingLanding?: PhoneOpeningLandingMachine;
  /** The transcript's first (oldest) block: a thread's title block (header B). */
  leadBlock?: ReactNode;
};

export const ChatSurfaceTranscript = memo(function ChatSurfaceTranscript({
  keyboardOffset,
  desktopTranscript,
  setDesktopScrollNode,
  handleDesktopScroll,
  scrollController,
  setDesktopContentNode,
  transcriptMessages,
  emptyLedger,
  transcriptHistoryLine,
  getDesktopRowRefCallback,
  renderItem,
  transcriptForwardLine,
  sendPreview,
  flatListRef,
  phoneRowKey,
  isArchived,
  anchoredSegmentActive,
  phoneContentHeightRef,
  phoneScrollOffsetRef,
  observePhoneTailOffset,
  transcriptPositions,
  loadNewerTranscriptMessages,
  observeVisibleTranscriptMessages,
  allowOlderHistoryRef,
  phoneListHeightRef,
  phoneUnderfill,
  detachedFillMeasuredRef,
  loadOlderTranscriptIfReaderAsked,
  starPrompt,
  loadOlderTranscriptMessages,
  desktopExperience,
  turnChromeTopInset,
  isCorner,
  newMessageBadgeCount,
  newestJumpDiscShown,
  landAtNewestMessage,
  landing = null,
  openingLanding,
  leadBlock,
}: Props) {
  const { native, dismissMode } = chatKeyboardPlatform();
  const pinTailOnLayout = useCallback(
    () =>
      !anchoredSegmentActive &&
      landing?.kind !== 'message' &&
      scrollController.isPinnedToTail() &&
      !scrollController.isUserDragging() &&
      !scrollController.isLanding() &&
      !scrollController.isHoldingLanding(),
    [anchoredSegmentActive, landing?.kind, scrollController],
  );
  // A held landing is put back after each layout pass, so it is observed too.
  const handleLayoutCommitted = useCallback(() => {
    if (scrollController.isLanding() || scrollController.isHoldingLanding()) scrollController.observeLayout();
  }, [scrollController]);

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
  const releaseDesktopScroll = (node: HTMLElement | undefined, forward: boolean) => {
    scrollController.userScrolled();
    if (anchoredSegmentActive && forward && node && node.scrollHeight - node.scrollTop - node.clientHeight <= TAIL_PIN_THRESHOLD)
      loadNewerTranscriptMessages();
  };

  const controls = <>
    {!desktopTranscript && (
      <TranscriptScrubber
        positions={transcriptPositions}
        loadOlder={loadOlderTranscriptMessages}
        scrollController={scrollController}
      />
    )}
    <RoomUnreadControls
      bottomInset={!desktopExperience && !isArchived ? turnChromeTopInset : undefined}
      corner={isCorner}
      badgeCount={newMessageBadgeCount}
      discVisible={newestJumpDiscShown}
      onJumpToNewest={landAtNewestMessage}
    />
  </>;

  return (<YStack flex={1} position="relative">
              {desktopTranscript ? (
                // A plain scrollable View over real DOM — no FlatList/
                // VirtualizedList. See `shouldFollowDesktopTail` in
                // `buzz/room-scroll-follow.ts` and the append-overlap investigation
                // NOTES.md for why RN Web's own list machinery raced the browser's
                // real layout on this surface.
                <DesktopScroll
                  testID="chat-messages"
                  ref={setDesktopScrollNode as never}
                  {...{
                    onScroll: handleDesktopScroll,
                    // A wheel, touch, or scroll-key input is the reader taking the list.
                    onWheel: (e: any) => releaseDesktopScroll(e?.currentTarget, e?.deltaY > 0),
                    onTouchStart: (e: any) => { touchStartRef.current = touchPoint(e); },
                    onTouchMove: (e: any) => {
                      const s = touchStartRef.current;
                      const p = touchPoint(e);
                      if (s && p && Math.abs(p.clientX - s.clientX) >= Math.abs(p.clientY - s.clientY)) return;
                      releaseDesktopScroll(e?.currentTarget, Boolean(s && p && p.clientY < s.clientY));
                    },
                    onTouchEnd: clearTouch,
                    onTouchCancel: clearTouch,
                    onKeyDown: (e: any) => {
                      if (isScrollKey(e) && !(e.altKey || e.ctrlKey || e.metaKey))
                        releaseDesktopScroll(e.currentTarget, !e.shiftKey && /^(ArrowDown|PageDown|End| )$/.test(e.key));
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
                    {transcriptMessages.length > 0 && (
                      <>
                        {transcriptHistoryLine}
                        {transcriptMessages.map((item) => (
                          <YStack
                            key={item.id}
                            data-row-id={item.id}
                            ref={getDesktopRowRefCallback(item.id) as never}
                          >
                            {renderItem({ item })}
                          </YStack>
                        ))}
                        {transcriptForwardLine}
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
                  headAligned={Boolean(leadBlock) || Boolean(anchoredSegmentActive)}
                  preview={sendPreview}
                  pinTailOnLayout={pinTailOnLayout}
                  landing={landing}
                  openingLanding={openingLanding}
                  onLayoutCommitted={handleLayoutCommitted}
                  testID="chat-messages"
                  ref={flatListRef}
                  data={transcriptMessages}
                  keyExtractor={(item: ChatDisplayMessage) => phoneRowKey(item.id)}
                  keyboardShouldPersistTaps="handled"
                  keyboardDismissMode={dismissMode}
                  // The transcript scrubber below is this list's scroll bar.
                  showsVerticalScrollIndicator={false}
                  onScroll={(event, meta) => {
                    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
                    phoneScrollOffsetRef.current = contentOffset.y;
                    if (contentSize?.height && phoneContentHeightRef) {
                      phoneContentHeightRef.current = contentSize.height;
                    }
                    scrollController.observeScroll();
                    const tailDistance = tailDistanceFromEvent(event.nativeEvent);
                    if (!meta?.layoutLag) observePhoneTailOffset(tailDistance);
                    transcriptPositions.observeScroll(
                      {
                        ...event.nativeEvent,
                        contentOffset: { ...contentOffset, y: tailDistance },
                      },
                      !native || scrollController.isUserDragging() || scrollController.isLanding(),
                    );
                    if (
                      anchoredSegmentActive &&
                      tailDistance <= TAIL_PIN_THRESHOLD &&
                      !scrollController.isLanding() &&
                      // Native can deliver a queued tail offset after landing.
                      // Keep the target until a reader gesture releases it.
                      !scrollController.isHoldingLanding()
                    )
                      loadNewerTranscriptMessages();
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
                    phoneUnderfill.observeListHeight(height);
                  }}
                  onLayout={() => {
                    if (scrollController.isLanding() || scrollController.isHoldingLanding()) scrollController.observeLayout();
                  }}
                  onContentSizeChange={(_width, height) => {
                    if (phoneContentHeightRef) phoneContentHeightRef.current = height;
                    transcriptPositions.observeContentSize(height);
                    detachedFillMeasuredRef.current = true;
                    phoneUnderfill.observeContentHeight(height);
                    scrollController.observeLayout();
                  }}
                  renderItem={renderItem}
                  onStartReached={loadOlderTranscriptIfReaderAsked}
                  onStartReachedThreshold={0.5}
                  ListEmptyComponent={emptyLedger}
                  // Visual head slot (rendered at the top of the chronological FlashList
                  // across both empty and populated states so `leadBlock` never remounts).
                  ListHeaderComponent={
                    leadBlock || transcriptHistoryLine || (transcriptMessages.length > 0 && emptyLedger) ? (
                      <>
                        {leadBlock}
                        {transcriptHistoryLine}
                        {transcriptMessages.length > 0 && emptyLedger}
                      </>
                    ) : null
                  }
                  // Visual tail slot (rendered at the bottom of the chronological FlashList).
                  ListFooterComponent={
                    starPrompt.prompt || starPrompt.starred || transcriptForwardLine ? (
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
                    ) : null
                  }
                />
              )}
              {native ? <KeyboardChatControls keyboardOffset={keyboardOffset}>{controls}</KeyboardChatControls> : controls}
            </YStack>);
});
