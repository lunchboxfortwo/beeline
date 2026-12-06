import { localizeReportTimes } from '@beeline/api-contract/report-time';
import { useReaderZone } from '@/buzz/report-time';
import { Button } from '@/components/buzz/Button';
import { WorkStateMark } from '@/ui/screens/tags/WorkMarks';
import { RepositoryMark } from '@/components/buzz/RepositoryMark';
import React, { useRef, useState } from 'react';
import { ListItem, Separator, XStack, YStack } from 'tamagui';
import { ChevronDown, ChevronUp, CornerDownRight, Pin } from 'lucide-react-native';
import equal from 'fast-deep-equal';
import { threadWorkState, voiceDuration } from '@beeline/api-contract/phone';
import type { ChatListCorner } from '@beeline/api-contract/phone';
import type { ChatListItem, ChatListView } from '@beeline/api-contract/phone';
import { useRoomOutboxFailure } from '@/buzz/message-outbox-observer';
import { compactRelativeTime } from '@/buzz/relative-time';
import { useRoomCornerSummary } from '@/buzz/room-corner-store';
import { IdentityMark } from '@/components/buzz/IdentityMark';
import { Btn, Copy, Glyph, HEIGHT, MARK as STATE_MARK, StatusMark, T, typeStyle, useStep, useTextSize } from '@/ui/grammar';
import { ChatName } from '@/ui/screens/thread/WorkTitleRow';
import {
  chatPreview,
  chatTagged,
  chatTitle,
  joinableTitle,
  shownThreads,
  threadTitle,
  WAITING_THREADS_SHOWN,
} from './chat-tree-model';
import { threadListLabel, threadListMark } from '@/ui/screens/thread/thread-status';

const MARK = 36;
/** Holding a chat's mark this long opens a new thread in it (today's corner-glyph threshold). */
export const NEW_THREAD_HOLD_MS = 450;
/** Holding the row this long toggles its pin (React Native's default long press). */
export const PIN_HOLD_MS = 500;

type PressEvent = {
  stopPropagation?: () => void;
  nativeEvent?: { timestamp?: number };
  timeStamp?: number;
};
/** When the finger touched or lifted: native touch time, or the DOM event time on web. */
const touchTime = (event?: PressEvent) => event?.nativeEvent?.timestamp ?? event?.timeStamp;

/**
 * A hold measured between the touch's own press-in and release times, so it
 * behaves the same on web (where Tamagui calls onLongPress on every click) and
 * native, and a busy JS thread that delivers both events late cannot shorten it.
 * `press` runs `onHold` for a hold and `onTap` otherwise.
 */
export function useHold(ms: number, onHold: (() => void) | undefined, onTap: () => void, contain = false) {
  const pressedAt = useRef<number | undefined>(undefined);
  return {
    onPressIn: (event?: PressEvent) => {
      // The mark sits inside the row: its hold must not also start the row's.
      if (contain) event?.stopPropagation?.();
      pressedAt.current = touchTime(event);
    },
    onPress: (event?: PressEvent) => {
      const start = pressedAt.current;
      const end = touchTime(event);
      pressedAt.current = undefined;
      if (onHold && start !== undefined && end !== undefined && end - start >= ms) onHold();
      else onTap();
    },
  };
}

/** A chat's mark: the peer's identity for a direct message, the repository mark or chat glyph otherwise. */
function ChatMark({ item, size = MARK }: { size?: number; item: Partial<Pick<ChatListItem, 'directMessage' | 'room'>> }) {
  const peer = item.directMessage?.peer;
  if (peer) {
    return peer.kind === 'agent' ? (
      <IdentityMark
        kind="agent"
        seed={peer.pubkey}
        name={peer.name}
        avatarUrl={peer.avatar}
        face={peer.face}
        size={size}
      />
    ) : (
      <IdentityMark
        kind="human"
        seed={peer.pubkey}
        name={peer.name}
        avatarUrl={peer.avatar}
        face={peer.face}
        size={size}
      />
    );
  }
  // A chat's picture is its repository's stored icon (committed icon file, else homepage site icon); without one it is #.
  return <RepositoryMark homepageIconUrl={item.room?.homepageIcon} size={size} />;
}

/** One waiting thread under its chat: ↳, its name at the meta size, then its state mark. */
function ThreadLine({
  item,
  corner,
  viewer,
  onOpen,
  layout,
}: {
  layout: 'B' | 'C';
  item: ChatListItem;
  corner: ChatListCorner;
  viewer: string | undefined;
  onOpen: (roomId: string, cornerId: string, name: string) => void;
}) {
  const { word } = threadListLabel(corner, viewer);
  const title = threadTitle(item, corner);
  const { state, idle } = threadListMark(corner);
  const step = useStep();
  const metaLine = typeStyle('meta', useTextSize()).lineHeight;
  const markSlot = Math.max(STATE_MARK, metaLine);
  return (
    <ListItem
      minHeight={HEIGHT.control}
      padding="0"
      paddingVertical={step('2')}
      alignItems="center"
      justifyContent="flex-start"
      backgroundColor="transparent"
      onPress={() => onOpen(item.room.id, corner.id, corner.name)}
      paddingRight="2"
      aria-label={`Thread ${title}, ${word}`}
      accessibilityRole="button"
      testID={`thread-row-${corner.id}`}
    >
      <XStack flex={1} minWidth={0} gap={layout === 'C' ? '3' : step('3')} alignItems="flex-start">
        <XStack width={layout === 'C' ? 40 : undefined} height={markSlot} flexShrink={0} alignItems="center">
          <Glyph icon={CornerDownRight} size={16} alignTo="meta" />
        </XStack>
        <YStack flex={1} minWidth={0} gap="1">
          <T
            v={state === 'needs-you' ? 'metaStrong' : 'meta'}
            color={state === 'needs-you' ? 'ink' : 'secondary'}
            numberOfLines={1}
          >
            {title}
          </T>
          {corner.workingAgentName || idle ? <T v="meta" color="secondary">{word}</T> : null}
        </YStack>
        <YStack width={STATE_MARK} height={markSlot} flexShrink={0} alignItems="center" justifyContent="center">
          <WorkStateMark state={state} idle={idle} />
        </YStack>
      </XStack>
    </ListItem>
  );
}

type ChatRowProps = {
  item: ChatListItem;
  viewer?: string;
  now: number;
  first: boolean;
  /** The list draws the divider outside a swipeable row, so the row starts on it. */
  dividerOutside?: boolean;
  last?: boolean;
  selected?: boolean;
  pinned?: boolean;
  /** Local design comparison only; the shipped status-only layout remains B. */
  threadLayout?: 'B' | 'C';
  onOpen: (roomId: string) => void;
  onPin: (roomId: string) => void;
  onOpenThread: (roomId: string, cornerId: string, name: string) => void;
  /** Long-press of the chat's mark opens a new thread in it; absent for agents. */
  onNewThread?: (roomId: string) => void;
};

/** One chat: mark, #name, "Who: last message", age and status, then its threads on a rail. */
export const ChatRow = React.memo(
  function ChatRow({
    item,
    viewer,
    now,
    first,
    dividerOutside = false,
    last = false,
    selected = false,
    pinned = false,
    threadLayout = 'B',
    onOpen,
    onPin,
    onOpenThread,
    onNewThread,
  }: ChatRowProps) {
    const refused = useRoomOutboxFailure(item.room.id);
    const summary = useRoomCornerSummary(item.room.id);
    const [expanded, setExpanded] = useState(false);
    const openCorners = summary?.openCorners ?? item.openCorners;
    const { shown: threads, more } = shownThreads(item, openCorners, expanded, viewer);
    const canToggleThreads = more > 0 || threads.length > WAITING_THREADS_SHOWN;
    const title = chatTitle(item);
    const zone = useReaderZone();
    const preview = chatPreview(item, viewer);
    const unread = item.unread === true;
    // Needs you: the chat's own ask or @mention, or a thread waiting on the viewer that is not
    // already listed under it with its own mark.
    const tagged = chatTagged(item) || (openCorners ?? []).some((corner) =>
      threadWorkState(corner, viewer) === 'needs-you' && !threads.some((shown) => shown.id === corner.id));
    const nameLine = typeStyle('listTitle', useTextSize()).lineHeight;
    const call = item.directMessage?.peer.kind === 'agent' && item.voiceCall && !item.voiceCall.endedAt ? item.voiceCall : null;
    const age = call
      ? voiceDuration(now / 1000 - call.startedAt)
      : compactRelativeTime(item.latestMessage?.createdAt ?? item.room.updatedAt, now);
    const open = () => onOpen(item.room.id);
    const pinHold = useHold(PIN_HOLD_MS, () => onPin(item.room.id), open);
    const threadHold = useHold(NEW_THREAD_HOLD_MS, onNewThread ? () => onNewThread(item.room.id) : undefined, open, true);
    const step = useStep();
    return (
      <YStack
        paddingHorizontal="4"
        paddingTop={step('3')}
        // With the divider outside, this row also owns the gap above the next divider.
        paddingBottom={dividerOutside && !last ? step('6') : step('3')}
        testID={`chat-${item.room.id}`}
      >
        {first || dividerOutside ? null : (
          <Separator borderColor="stroke" marginBottom={step('3')} />
        )}
        <ListItem
          minHeight={HEIGHT.control}
          paddingHorizontal="2"
          paddingVertical="2"
          gap="3"
          alignItems="flex-start"
          justifyContent="flex-start"
          backgroundColor={selected ? 'highlight' : 'transparent'}
          borderLeftWidth={1}
          borderColor={selected ? 'needsYou' : 'transparent'}
          onPressIn={pinHold.onPressIn}
          onPress={pinHold.onPress}
          aria-label={`Open chat ${title}${unread ? ', unread' : ''}${tagged ? ', tagged you' : ''}${pinned ? ', pinned' : ''}`}
          aria-current={selected ? 'page' : undefined}
          accessibilityRole="button"
          accessibilityHint="Long press to toggle this conversation's pin"
          testID={`room-${item.room.id}`}
        >
          {onNewThread ? (
            <YStack
              onPressIn={threadHold.onPressIn}
              onPress={threadHold.onPress}
              aria-label={`Open chat ${title}`}
              accessibilityRole="button"
              accessibilityHint="Long press to open a new thread"
              accessibilityActions={[{ name: 'longpress', label: 'New thread' }]}
              onAccessibilityAction={(event: { nativeEvent: { actionName: string } }) => {
                if (event.nativeEvent.actionName === 'longpress') onNewThread(item.room.id);
              }}
              testID={`room-${item.room.id}-new-thread`}
            >
              <ChatMark item={item} size={threadLayout === 'C' ? 40 : MARK} />
            </YStack>
          ) : (
            <ChatMark item={item} size={threadLayout === 'C' ? 40 : MARK} />
          )}
          <YStack flex={1} minWidth={0} gap={step('1')}>
            <ChatName v="listTitle" name={title} testID={`room-${item.room.id}-title`} />
            {refused ? (
              <Copy small numberOfLines={2} color="removed" testID={`room-${item.room.id}-preview`}>
                Not sent: {refused.row.text}
              </Copy>
            ) : call ? (
              <Copy small numberOfLines={2} accent testID={`room-${item.room.id}-preview`}>
                Ongoing call
              </Copy>
            ) : (
              <Copy small numberOfLines={2} quiet={!unread} testID={`room-${item.room.id}-preview`}>
                {preview.who ? (
                  <T v="metaStrong" color="secondary">
                    {preview.who}:{' '}
                  </T>
                ) : null}
                {localizeReportTimes(preview.text, zone)}
              </Copy>
            )}
          </YStack>
          <YStack alignItems="flex-end" gap="2">
            <XStack height={nameLine} alignItems="center" gap="2">
              <Copy small quiet testID={`room-${item.room.id}-age`}>
                {age}
              </Copy>
              <YStack width={STATE_MARK} alignItems="center">
                <StatusMark unread={unread} tagged={tagged} />
              </YStack>
            </XStack>
            {pinned ? <Glyph icon={Pin} size={14} /> : null}
          </YStack>
        </ListItem>
        {threads.length ? (
          <YStack
            marginLeft={threadLayout === 'C' ? "0" : "4"}
            marginTop={step('2')}
            paddingLeft={threadLayout === 'C' ? "2" : "4"}
            borderLeftWidth={1}
            borderColor="strongStroke"
            testID={`nest-${item.room.id}`}
          >
            {threads.map((corner) => (
              <ThreadLine
                key={corner.id}
                item={item}
                corner={corner}
                viewer={viewer}
                onOpen={onOpenThread}
                layout={threadLayout}
              />
            ))}
            {canToggleThreads ? (
              <ListItem
                minHeight={HEIGHT.control}
                padding="0"
                paddingVertical={step('2')}
                gap="1"
                alignItems="center"
                justifyContent="flex-start"
                backgroundColor="transparent"
                onPress={() => setExpanded(!expanded)}
                aria-label={expanded ? 'Show fewer threads' : `Show ${more} more ${more === 1 ? 'thread' : 'threads'}`}
                aria-expanded={expanded}
                accessibilityRole="button"
                testID={`${expanded ? 'less' : 'more'}-${item.room.id}`}
              >
                <T v="meta" color="secondary">{expanded ? 'Show fewer' : `${more} more`}</T>
                {expanded ? <Glyph icon={ChevronUp} size={14} /> : <Glyph icon={ChevronDown} size={14} />}
              </ListItem>
            ) : null}
          </YStack>
        ) : null}
      </YStack>
    );
  },
  (previous, next) => {
    if (previous.threadLayout !== next.threadLayout) return false;
    // Server snapshots can replace unchanged DTOs; compare values, keep every callback.
    const { item: beforeItem, ...before } = previous;
    const { item: afterItem, ...after } = next;
    return (
      equal(beforeItem, afterItem) &&
      Object.keys(before).every(
        (key) => before[key as keyof typeof before] === after[key as keyof typeof after],
      )
    );
  },
);

/** The divider above a chat row whose swipe must span exactly the row between dividers. */
export function ChatRowDivider({ roomId }: { roomId: string }) {
  return (
    <YStack paddingHorizontal="4" testID={`chat-divider-${roomId}`}>
      <Separator borderColor="stroke" />
    </YStack>
  );
}

/** Public chats in the Workspace the viewer has not joined, each with Join. */
export function JoinableChats({
  chats,
  joining,
  clearing,
  onClear,
  onJoin,
}: {
  chats: NonNullable<ChatListView['joinable']>;
  joining: string | null;
  clearing: boolean;
  onClear: () => void;
  onJoin: (roomId: string, name: string) => void;
}) {
  if (!chats.length) return null;
  return (
    <YStack paddingHorizontal="4" paddingTop="3" paddingBottom="4" gap="2" testID="public-to-join">
      <Separator borderColor="stroke" marginBottom="2" />
      <XStack gap="2" alignItems="center">
        <T v="metaStrong" color="secondary" flex={1}>Public chats you can join</T>
        <Button label="Clear" size="inline" variant="secondary" alignSelf="center"
          disabled={clearing} onPress={onClear} testID="clear-joinable" />
      </XStack>
      {chats.map((chat) => (
        <XStack
          key={chat.id}
          gap="3"
          alignItems="center"
          paddingVertical="2"
          testID={`joinable-${chat.id}`}
        >
          <ChatMark item={{}} />
          <YStack flex={1} minWidth={0}>
            <Copy>{joinableTitle(chat.name)}</Copy>
            <Copy small quiet>
              {chat.memberCount} {chat.memberCount === 1 ? 'member' : 'members'}
            </Copy>
          </YStack>
          <Btn
            kind="accent"
            label={`Join ${joinableTitle(chat.name)}`}
            disabled={joining !== null}
            onPress={() => onJoin(chat.id, chat.name)}
            testID={`join-${chat.id}`}
          >
            Join
          </Btn>
        </XStack>
      ))}
    </YStack>
  );
}
