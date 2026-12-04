import { useTranscriptRowState } from '@/buzz/transcript-row-identity';
import React, { useCallback, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import { TranscriptRowPartContext } from '@/buzz/transcript-row-part';
import { Platform, type View } from 'react-native';
import { XStack, YStack, type TamaguiElement } from 'tamagui';
import TranscriptSwipeable, { type TranscriptSwipeableMethods as SwipeableMethods } from '@/components/buzz/TranscriptSwipeable';
import { DesktopMessageAction } from '@/components/buzz/DesktopMessageAction';
import { ButtonRowFrame } from '@/components/buzz/ButtonRow';
import { DesktopWorkspacePortal } from '@/components/buzz/DesktopWorkspacePortal';
import { ContentTarget } from '@/components/buzz/IndexRow';
import { MESSAGE_REACTION_EMOJIS, type MessageReactionEmoji } from '@beeline/api-contract/phone';
import { CornerDownRight, CornerUpLeft } from 'lucide-react-native';
import { EmojiGlyph, Glyph, RingOutset, T } from '@/ui/grammar';

/** Rows taller than this hold the action beside the finger, not at their middle. */
const TALL_SWIPE_ROW = 96;
const SWIPE_ACTION_HALF_HEIGHT = 14;

/**
 * A swipe panel behind a message: the action's glyph beside its name, on the
 * raised surface, edged on the message's side. Glyph and name sit on one line so
 * a one-line message row holds them. On a tall message the panel holds its
 * glyph at the finger's height, so it shows in the visible part of the message.
 */
function SwipeAction({ side, icon, label, accessibilityLabel, top, testID }: {
  side: 'left' | 'right'; icon: React.ComponentProps<typeof Glyph>['icon']; label: string; accessibilityLabel: string;
  top: number | null; testID: string;
}) {
  return (
    <YStack
      accessibilityLabel={accessibilityLabel}
      paddingHorizontal="3"
      marginBottom="2"
      justifyContent={top === null ? 'center' : 'flex-start'}
      backgroundColor="raised"
      borderColor="stroke"
      borderLeftWidth={side === 'right' ? 1 : 0}
      borderRightWidth={side === 'left' ? 1 : 0}
      testID={testID}
    >
      {top === null ? null : <YStack height={top} testID={`${testID}-offset`} />}
      <XStack gap="1" alignItems="center">
        <Glyph icon={icon} size={16} accent />
        <T v="meta" color="secondary" numberOfLines={1}>{label}</T>
      </XStack>
    </YStack>
  );
}

/** The row's top on the page and its height: a native view measures; a web element reports its box. */
function measureRow(node: TamaguiElement | null, done: (pageY: number, height: number) => void) {
  const row = node as unknown as Partial<View> & Partial<HTMLElement> | null;
  if (row?.measure) {
    row.measure((_x, _y, _width, height, _pageX, pageY) => done(pageY, height));
  } else if (row?.getBoundingClientRect) {
    const box = row.getBoundingClientRect();
    done(box.top + window.scrollY, box.height);
  }
}

/** Keep the toolbar above the first fence, or below the row when the scroller clips it above. */
function placeWebMessageActions(node: View | null) {
  const toolbar = node as unknown as HTMLElement | null;
  const row = toolbar?.parentElement;
  if (!toolbar || !row) return;
  const fence = row.querySelector('.transcript-code-fence');
  if (!fence) {
    toolbar.style.removeProperty('--transcript-actions-top');
    return;
  }

  const bounds = row.getBoundingClientRect();
  const height = toolbar.getBoundingClientRect().height;
  const viewport = row.closest('[data-testid="chat-messages"]')?.getBoundingClientRect();
  const top = Math.max(viewport?.top ?? 0, 0);
  const bottom = Math.min(viewport?.bottom ?? window.innerHeight, window.innerHeight);
  const above = Math.min(bounds.top, fence.getBoundingClientRect().top - height);
  const showBelow = above < top && bounds.bottom + height <= bottom;
  toolbar.style.setProperty('--transcript-actions-top', `${(showBelow ? bounds.bottom : above) - bounds.top}px`);
}

/**
 * A swipe starts on a message's byline as well as its body, so a split row's
 * head row keeps the gesture. The desktop hover actions belong to the body row.
 */
export function SwipeToReply(props: React.ComponentProps<typeof SwipeToReplyLine>) {
  const head = useContext(TranscriptRowPartContext) === 'head';
  return head && props.isDesktop ? <>{props.children}</> : <SwipeToReplyLine {...props} />;
}

function SwipeToReplyLine({
  children,
  messageId,
  onLongPress,
  onActions,
  onPress,
  onReply,
  onReact,
  onForward,
  onReportIssue,
  onSwipeThread,
  isDesktop,
  replyOnly = false,
}: {
  children: React.ReactNode;
  messageId: string;
  onLongPress(): void;
  /** Mobile long press — opens the message actions sheet. Desktop long press
   *  keeps its copy shortcut and reaches the same sheet through More. */
  onActions?(): void;
  onPress?(): void;
  onReply?(): void;
  onReact(emoji: MessageReactionEmoji): void;
  onForward(): void;
  /** Report issue — files the message with the Beeline feedback loop. Omitted
   *  where the row offers no report (the desktop work pane's read-only copy). */
  onReportIssue?(): void;
  /** Mobile swipe right, or the desktop New thread button — open a new thread from the message. */
  onSwipeThread?(): void;
  isDesktop: boolean;
  replyOnly?: boolean;
}) {
  const web = Platform.OS === 'web';
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const swipeRowRef = useRef<TamaguiElement>(null);
  const touchPageY = useRef(0);
  const [swipeShown, setSwipeShown] = useTranscriptRowState(false);
  const [swipeActionTop, setSwipeActionTop] = useTranscriptRowState<number | null>(null);
  const showSwipe = useCallback(() => {
    setSwipeShown(true);
    const fingerY = touchPageY.current;
    measureRow(swipeRowRef.current, (pageY, height) => {
      setSwipeActionTop(height > TALL_SWIPE_ROW
        ? Math.max(0, Math.min(fingerY - pageY - SWIPE_ACTION_HALF_HEIGHT, height - 2 * SWIPE_ACTION_HALF_HEIGHT))
        : null);
    });
  }, []);
  const hideSwipe = useCallback(() => {
    setSwipeShown(false);
    setSwipeActionTop(null);
  }, []);
  useEffect(() => setSwipeShown(false), [messageId]);
  const commitSwipe = (direction: 'left' | 'right') => {
    // TranscriptSwipeable reports the movement direction. Its UI-thread spring
    // returns the message at once; a transcript swipe never rests open.
    swipeableRef.current?.close();
    // Install the quote before a composer update can recycle this row.
    if (direction === 'left') onReply?.();
    else onSwipeThread?.();
  };
  const [desktopActionsVisible, setDesktopActionsVisible] = useTranscriptRowState(false);
  const [desktopRowHovered, setDesktopRowHovered] = useTranscriptRowState(false);
  const [reactionPickerVisible, setReactionPickerVisible] = useTranscriptRowState(false);
  const actionsRef = useRef<View>(null);
  const pickerRef = useRef<View>(null);
  const [pickerPosition, setPickerPosition] = useTranscriptRowState<{ top: number; left: number } | null>(null);
  useEffect(() => setReactionPickerVisible(false), [messageId, isDesktop]);
  useLayoutEffect(() => {
    // Only the web picker uses portal coordinates. A layout update from every
    // recycled native row can stack up while FlashList measures a jump.
    if (!web || !isDesktop) return;
    if (!reactionPickerVisible) {
      setPickerPosition(null);
      return;
    }
    // RN Web rows create stacking contexts. A row-local zIndex cannot clear
    // later messages, and the transcript clips anything below its bottom edge.
    // Measure the real surface in the body portal, then keep it in the viewport.
    const anchor = actionsRef.current as unknown as HTMLElement;
    const picker = pickerRef.current as unknown as HTMLElement;
    if (!anchor || !picker) return;
    const bounds = anchor.getBoundingClientRect();
    const size = picker.getBoundingClientRect();
    const inset = 8;
    const maxTop = Math.max(inset, window.innerHeight - size.height - inset);
    setPickerPosition({
      top: Math.max(inset, Math.min(
        bounds.bottom + size.height <= window.innerHeight - inset
          ? bounds.bottom
          : bounds.top - size.height,
        maxTop,
      )),
      left: Math.max(inset, Math.min(bounds.right - size.width, window.innerWidth - size.width - inset)),
    });
    const dismiss = () => setReactionPickerVisible(false);
    const outside = (event: PointerEvent) => {
      if (!picker.contains(event.target as Node) && !anchor.contains(event.target as Node)) dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') dismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    // A scrolled/replaced row must never leave a picker pointing at old content.
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [isDesktop, messageId, reactionPickerVisible, web]);
  const message = isDesktop ? (
    <YStack flex={1} minWidth={0}>
      <ContentTarget
        webPress="content"
        accessibilityHint="Long press to copy the entire message"
        accessibilityLabel="Message"
        onLongPress={onLongPress}
        onPress={onPress}
        testID={`copy-message-${messageId}`}
      >
        {children}
      </ContentTarget>
    </YStack>
  ) : (
    <ContentTarget
      webPress="content"
      // The long press is the row's action sheet — reactions, copy, reply,
      // forward — so it deliberately claims what native text selection once
      // held on this row; Copy on the sheet is the way to the full text now.
      // A normal press opens unsent-message actions or dismisses the composer.
      onLongPress={onActions}
      onPress={onPress}
      testID={`copy-message-${messageId}`}
    >
      {children}
    </ContentTarget>
  );
  if (isDesktop) {
    const placeActions = () => placeWebMessageActions(actionsRef.current);
    const focus = web ? placeActions : () => setDesktopActionsVisible(true);
    const blur = web ? undefined : () => setDesktopActionsVisible(false);
    const actions = (
          <ButtonRowFrame
            ref={actionsRef}
            accessibilityLabel="Message actions"
            className={web ? 'transcript-pointer-actions' : undefined}
            position="absolute"
            top={web ? undefined : 0}
            right={0}
            flexDirection="row"
            opacity={web ? undefined : desktopActionsVisible || desktopRowHovered || reactionPickerVisible ? 1 : 0}
            borderWidth={1}
            borderColor="strongStroke"
            borderRadius="sm"
            backgroundColor="canvas"
            testID={`message-actions-${messageId}`}
          >
            {!replyOnly ? (
              <DesktopMessageAction action="copy" label="Copy message text" tooltip="Copy" onPress={onLongPress} onFocus={focus} onBlur={blur} testID={`copy-button-${messageId}`} />
            ) : null}
            {onReply ? <DesktopMessageAction action="reply" label="Reply to message" tooltip="Reply" onPress={onReply} onFocus={focus} onBlur={blur} testID={`reply-button-${messageId}`} /> : null}
            {!replyOnly ? (
              <>
                <DesktopMessageAction action="react" label="React to message" tooltip="React" onPress={() => setReactionPickerVisible((visible) => !visible)} onFocus={focus} onBlur={blur} testID={`react-button-${messageId}`} />
                {onReportIssue ? (
                  <DesktopMessageAction action="report" label="Report an issue with this message" tooltip="Report an issue" onPress={onReportIssue} onFocus={focus} onBlur={blur} testID={`report-button-${messageId}`} />
                ) : null}
                <DesktopMessageAction action="forward" label="Forward message" tooltip="Forward" onPress={onForward} onFocus={focus} onBlur={blur} testID={`forward-button-${messageId}`} />
                {onSwipeThread ? (
                  <DesktopMessageAction action="thread" label="Open a new thread from this message" tooltip="New thread" onPress={onSwipeThread} onFocus={focus} onBlur={blur} testID={`thread-button-${messageId}`} />
                ) : null}
              </>
            ) : null}
            {onActions ? (
              // The phone's message sheet: Copy link, Select and Delete among the rest.
              <DesktopMessageAction action="more" label="More message actions" tooltip="More" onPress={onActions} onFocus={focus} onBlur={blur} testID={`more-button-${messageId}`} />
            ) : null}
          </ButtonRowFrame>
    );
    return (
      <XStack
        className={web ? 'transcript-pointer-row' : undefined}
        alignItems="flex-start"
        position="relative"
        onPointerEnter={web ? placeActions : undefined}
        {...(!web && {
          onMouseEnter: () => setDesktopRowHovered(true),
          onMouseLeave: () => setDesktopRowHovered(false),
        })}
      >
        {message}
        {actions}
        {!replyOnly && reactionPickerVisible ? (
          <DesktopWorkspacePortal>
            <ButtonRowFrame
              ref={pickerRef}
              position={'fixed' as 'absolute'}
              zIndex={4}
              top={pickerPosition?.top}
              left={pickerPosition?.left}
              opacity={pickerPosition ? 1 : 0}
              flexDirection="row"
              padding="1"
              borderWidth={1}
              borderColor="strongStroke"
              borderRadius="sm"
              backgroundColor="canvas"
              testID={`reaction-picker-${messageId}`}
            >
            {MESSAGE_REACTION_EMOJIS.map((emoji) => (
              <YStack
                accessibilityLabel={`React with ${emoji}`}
                accessibilityRole="button"
                key={emoji}
                onPress={() => {
                  onReact(emoji);
                  setReactionPickerVisible(false);
                }}
                width={36}
                height={34}
                alignItems="center"
                justifyContent="center"
                cursor="pointer"
                testID={`reaction-choice-${messageId}-${emoji}`}
              >
                <EmojiGlyph>{emoji}</EmojiGlyph>
              </YStack>
            ))}
            </ButtonRowFrame>
          </DesktopWorkspacePortal>
        ) : null}
      </XStack>
    );
  }
  // Swipeable's container clips (`overflow: 'hidden'`) at the row's content
  // edge, where the byline tile sits — and a live agent's gold ring paints
  // `ALIVE_RING_PAD` (one step) outside that tile. The clip box is outset by
  // the ring gutter and the children padded back by the same amount, so the
  // copy column never moves and the whole tile, ring included, stays visible.
  return (
    <RingOutset>
      <YStack
        ref={swipeRowRef}
        // A touch on a phone; a pointer on the web, which sends no touch for a mouse drag.
        onTouchStart={(event) => { touchPageY.current = event.nativeEvent.pageY; }}
        onPointerDown={(event) => { touchPageY.current = event.nativeEvent.pageY; }}
      >
        <TranscriptSwipeable
          ref={swipeableRef}
          dragOffsetFromRightEdge={18}
          friction={1.35}
          actionsVisible={swipeShown}
          onSwipeableWillOpen={commitSwipe}
          onSwipeableClose={hideSwipe}
          onSwipeableOpenStartDrag={showSwipe}
          renderLeftActions={onSwipeThread ? () => (
            <SwipeAction side="left" icon={CornerDownRight} label="New thread" accessibilityLabel="Open a new thread from this message"
              top={swipeActionTop} testID={`thread-swipe-action-${messageId}`} />
          ) : undefined}
          renderRightActions={onReply ? () => (
            <SwipeAction side="right" icon={CornerUpLeft} label="Reply" accessibilityLabel="Reply to message"
              top={swipeActionTop} testID={`reply-swipe-action-${messageId}`} />
          ) : undefined}
          enabled={Boolean(onReply || onSwipeThread)}
          testID={`swipe-reply-${messageId}`}
        >
          <YStack paddingHorizontal="1">{message}</YStack>
        </TranscriptSwipeable>
      </YStack>
    </RingOutset>
  );
}
