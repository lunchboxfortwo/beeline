import { memo, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react';
import type { ViewToken } from 'react-native';
import { YStack } from 'tamagui';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { RoomSendList } from '@/buzz/room-send-list';
import type { RoomTranscriptStore } from '@/buzz/room-transcript-store';
import { tailDistance, type useTranscriptNavigation } from '@/buzz/use-transcript-navigation';
import { StarPromptCard, type useStarPrompt } from '@/components/buzz/StarPromptCard';
import type { TranscriptPositions } from '@/buzz/transcript-positions';
import { TRANSCRIPT_TAIL_PADDING } from '@/buzz/room-bottom-chrome';
import { chatKeyboardPlatform } from '@/ui/grammar-chat-keyboard';
import { RoomUnreadControls } from '@/components/buzz/RoomUnreadControls';
import { KeyboardChatControls, STEP } from '@/ui/grammar';
import { TAIL_PIN_THRESHOLD } from './chat-surface-values';

type Props = {
  keyboardOffset?: number;
  navigation: ReturnType<typeof useTranscriptNavigation>;
  hasTranscriptMessages: boolean;
  emptyLedger: ReactElement | null;
  transcriptHistoryLine: ReactNode;
  renderItem: ({ item }: { item: ChatDisplayMessage }) => ReactElement;
  transcriptForwardLine: ReactNode;
  transcriptStore: RoomTranscriptStore;
  isArchived: boolean;
  transcriptPositions: TranscriptPositions;
  observeVisibleTranscriptMessages: ({ viewableItems }: { viewableItems: ViewToken<ChatDisplayMessage>[]; }) => void;
  allowOlderHistoryRef: RefObject<boolean>;
  loadOlderTranscriptMessages: () => void;
  /** Loads an older page even after a failed one; only a reader's own scroll asks for it. */
  retryOlderTranscriptMessages: () => void;
  starPrompt: ReturnType<typeof useStarPrompt>;
  desktopExperience: boolean;
  isCorner: boolean;
  newMessageBadgeCount: number;
  newestJumpDiscShown: boolean;
  landAtNewestMessage: () => void;
  /** The transcript's first (oldest) block: a thread's title block (header B). */
  leadBlock?: { content: ReactNode; onLayout?: () => void } | null;
};

/** Desktop web reads in one centred 720 px column, its gutters included. */
const COLUMN = { width: '100%', maxWidth: 720 - 2 * STEP['4'], alignSelf: 'center' } as const;

/** Older history loads within half a screen of the top. */
const START_THRESHOLD = 0.5;
/** Idle window after web wheel/touch/key/scroll activity before reader scrolling settles. */
const WEB_SCROLL_SETTLE_MS = 150;

type TranscriptListProps = Omit<
  Props,
  'isCorner' | 'newMessageBadgeCount' | 'newestJumpDiscShown' | 'landAtNewestMessage' | 'transcriptHistoryLine'
>;

const ChatSurfaceTranscriptList = memo(function ChatSurfaceTranscriptList({
  keyboardOffset,
  navigation,
  hasTranscriptMessages,
  emptyLedger,
  renderItem,
  transcriptForwardLine,
  transcriptStore,
  isArchived,
  transcriptPositions,
  observeVisibleTranscriptMessages,
  allowOlderHistoryRef,
  loadOlderTranscriptMessages,
  retryOlderTranscriptMessages,
  starPrompt,
  desktopExperience,
  leadBlock,
}: TranscriptListProps) {
  const { native, dismissMode } = chatKeyboardPlatform();
  const size = useRef({ content: 0, viewport: 0, layout: 0, offset: 0 });
  const [viewportHeight, setViewportHeight] = useState(0);
  const renderRow = useCallback(({ item }: { item: ChatDisplayMessage }) =>
    native ? renderItem({ item }) : <YStack {...COLUMN}>{renderItem({ item })}</YStack>, [native, renderItem]);
  // One older page per ask: the reader scrolled, or the chat is too short to
  // scroll at all, which asks once per Room.
  const shortPageFor = useRef<RoomTranscriptStore | null>(null);
  const loadOlder = useCallback(() => {
    const short = size.current.content > 0 && size.current.content <= size.current.viewport &&
      shortPageFor.current !== transcriptStore;
    const asked = allowOlderHistoryRef.current;
    if (!asked && !short) return;
    if (short) shortPageFor.current = transcriptStore;
    allowOlderHistoryRef.current = false;
    // A reader's own scroll also recovers from a failed page.
    if (asked) retryOlderTranscriptMessages();
    else loadOlderTranscriptMessages();
  }, [allowOlderHistoryRef, loadOlderTranscriptMessages, retryOlderTranscriptMessages, transcriptStore]);
  const webScrollSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearWebScrollSettle = useCallback(() => {
    if (webScrollSettleTimerRef.current !== null) {
      clearTimeout(webScrollSettleTimerRef.current);
      webScrollSettleTimerRef.current = null;
    }
  }, []);
  useEffect(() => clearWebScrollSettle, [clearWebScrollSettle]);
  const scheduleWebScrollSettle = useCallback(() => {
    if (native) return;
    clearWebScrollSettle();
    webScrollSettleTimerRef.current = setTimeout(() => {
      webScrollSettleTimerRef.current = null;
      if (!navigation.isReaderScrolling()) return;
      navigation.readerScrolled(false);
      // Catch up any tail growth that landed while the gesture was still settling.
      navigation.syncTailLayout?.();
    }, WEB_SCROLL_SETTLE_MS);
  }, [native, clearWebScrollSettle, navigation]);
  const readerScrolling = () => {
    allowOlderHistoryRef.current = true;
    navigation.readerScrolled(true);
    scheduleWebScrollSettle();
  };
  const starCard = !desktopExperience && (starPrompt.prompt || starPrompt.starred) ? (
    <YStack paddingTop="4">
      <StarPromptCard
        prompt={starPrompt.prompt}
        busy={starPrompt.busy}
        starred={starPrompt.starred}
        onAnswer={(action) => void starPrompt.answer(action)}
      />
    </YStack>
  ) : null;
  const footer = transcriptForwardLine || starCard ? (
    <YStack {...(!native && COLUMN)}>
      {transcriptForwardLine}
      {starCard}
    </YStack>
  ) : null;

  return (
    <RoomSendList
      keyboardOffset={keyboardOffset}
      followThreshold={viewportHeight > 0 ? Math.min(1, TAIL_PIN_THRESHOLD / viewportHeight) : 0}
      tailPadding={isArchived ? undefined : TRANSCRIPT_TAIL_PADDING}
      initialRowId={navigation.initialRowId}
      store={transcriptStore}
      testID="chat-messages"
      ref={navigation.listRef}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={dismissMode}
      showsVerticalScrollIndicator={true}
      onLoad={() => {
        navigation.onLoad();
        if (hasTranscriptMessages) leadBlock?.onLayout?.();
      }}
      onCommitLayoutEffect={navigation.syncTailLayout}
      subscribeTailPinned={navigation.subscribeTailPinned}
      subscribeTailGrowth={navigation.subscribeTailGrowth}
      initialTailPinned={!navigation.initialRowId}
      onLayout={(event) => {
        const shrank = event.nativeEvent.layout.height < size.current.layout;
        size.current.layout = event.nativeEvent.layout.height;
        size.current.viewport = event.nativeEvent.layout.height;
        setViewportHeight(event.nativeEvent.layout.height);
        // A taller composer (a reply preview, more lines) shortens the list;
        // a reader at the newest message keeps seeing it.
        if (shrank) navigation.followTail();
      }}
      onScroll={(event) => {
        const { nativeEvent } = event;
        const previous = size.current.offset;
        size.current.viewport = nativeEvent.layoutMeasurement.height;
        size.current.offset = nativeEvent.contentOffset.y;
        if (!native && navigation.isReaderScrolling()) scheduleWebScrollSettle();
        // FlashList asks for the start only when the list crosses into it. A
        // reader already inside it when the list opened asks by scrolling up.
        if (allowOlderHistoryRef.current && nativeEvent.contentOffset.y < previous &&
            nativeEvent.contentOffset.y <= START_THRESHOLD * size.current.viewport) loadOlder();
        navigation.observeScroll(nativeEvent);
        // The position store reads offsets from the tail.
        transcriptPositions.observeScroll(
          { ...nativeEvent, contentOffset: { ...nativeEvent.contentOffset, y: tailDistance(nativeEvent) } },
          !native || navigation.isReaderScrolling() || navigation.isJumping(),
        );
      }}
      onContentSizeChange={(_width, height) => {
        size.current.content = height;
        transcriptPositions.observeContentSize(height);
        // A row that measures taller after it arrived would otherwise leave
        // a reader who was at the newest message just short of it.
        navigation.followTail();
      }}
      scrollEventThrottle={16}
      onViewableItemsChanged={observeVisibleTranscriptMessages}
      onScrollBeginDrag={readerScrolling}
      onScrollEndDrag={(event) => {
        const velocity = event.nativeEvent.velocity?.y;
        if (velocity !== undefined && Math.abs(velocity) <= 0.01) navigation.readerScrolled(false);
      }}
      onMomentumScrollEnd={() => navigation.readerScrolled(false)}
      // React Native Web has no drag events; a wheel, touch or scroll key is the same signal.
      {...(!native && {
        onTouchMove: readerScrolling,
        onWheel: readerScrolling,
        onKeyDown: readerScrolling,
      })}
      renderItem={renderRow}
      onStartReached={loadOlder}
      onStartReachedThreshold={START_THRESHOLD}
      ListEmptyComponent={emptyLedger}
      ListHeaderComponent={
        leadBlock || (hasTranscriptMessages && emptyLedger) ? (
          <YStack {...(!native && COLUMN)}>
            {leadBlock?.content}
            {hasTranscriptMessages && emptyLedger}
          </YStack>
        ) : null
      }
      ListFooterComponent={footer}
    />
  );
});

export const ChatSurfaceTranscript = memo(function ChatSurfaceTranscript({
  isCorner,
  newMessageBadgeCount,
  newestJumpDiscShown,
  landAtNewestMessage,
  transcriptHistoryLine,
  ...listProps
}: Props) {
  const { native } = chatKeyboardPlatform();
  const controls = (
    <RoomUnreadControls
      corner={isCorner}
      badgeCount={newMessageBadgeCount}
      discVisible={newestJumpDiscShown}
      onJumpToNewest={landAtNewestMessage}
    />
  );

  return (
    <YStack flex={1} position="relative"
      {...(!native && {
        onScrollEndCapture: () => {
          listProps.navigation.readerScrolled(false);
          listProps.navigation.syncTailLayout?.();
        },
      })}>
      <ChatSurfaceTranscriptList {...listProps} />
      {/* Older-history loading floats over the transcript top, outside the
          list, so rows never move when it appears or goes away. */}
      {transcriptHistoryLine ? (
        <YStack position="absolute" top={STEP['3']} left={0} right={0} alignItems="center"
          pointerEvents="none" zIndex={1}>
          {transcriptHistoryLine}
        </YStack>
      ) : null}
      {native ? <KeyboardChatControls keyboardOffset={listProps.keyboardOffset}>{controls}</KeyboardChatControls> : controls}
    </YStack>
  );
});
