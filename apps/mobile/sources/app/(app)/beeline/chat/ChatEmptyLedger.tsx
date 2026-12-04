import { YStack } from 'tamagui';
import {
  EmptyLedgerState,
  cornerNeedsStarter,
  type EmptyLedgerStarterPrompt,
} from '@/components/buzz/EmptyLedgerState';
import {
  RoomReviewerAutoMergeNotice,
  RoomReviewerSurfaceNotice,
} from '@/components/buzz/RoomReviewerActions';
import type { ChatRoomOwner } from './useChatRoomOwner';
import type { ChatWindowOwner } from './useChatWindowOwner';

export type EmptyLedgerRoomSlice = Pick<
  ChatRoomOwner,
  'roomSurface' | 'isCorner' | 'isDirectMessage' | 'viewerIsAgent' | 'canManageWorkspace' | 'roomRepository'
>;

export type EmptyLedgerWindowSlice = Pick<
  ChatWindowOwner,
  'transcriptMessages' | 'emptyLedgerVariant' | 'displayRoomName' | 'roomName' | 'firstRoomAgent'
>;

export function renderChatEmptyLedger(
  room: EmptyLedgerRoomSlice,
  win: EmptyLedgerWindowSlice,
  {
    onStartCornerMessage,
    onFocusComposer,
    starterPrompts,
    starterIntro,
  }: {
    onStartCornerMessage: () => void;
    onFocusComposer: () => void;
    starterPrompts: EmptyLedgerStarterPrompt[] | null | undefined;
    starterIntro: string | undefined;
  },
) {
  if (!room.roomSurface) return null;
  const showEmptyLedger = room.isCorner
    ? !room.viewerIsAgent && cornerNeedsStarter(win.transcriptMessages)
    : win.transcriptMessages.length === 0;
  const reviewerNoticeEligible =
    room.canManageWorkspace && !room.isCorner && Boolean(room.roomSurface.room.reviewerAgentId);
  const showReviewerNotice = reviewerNoticeEligible && room.roomRepository?.allowAutoMerge === true;
  const reserveReviewerNotice = reviewerNoticeEligible && win.transcriptMessages.length === 0;
  return (
    <>
      {reserveReviewerNotice && !showReviewerNotice ? (
        <YStack
          opacity={0}
          aria-hidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
        >
          <RoomReviewerAutoMergeNotice visible surface testID="room-reviewer-notice-space" />
        </YStack>
      ) : (
        <RoomReviewerSurfaceNotice
          allowAutoMerge={room.roomRepository?.allowAutoMerge}
          canManage={room.canManageWorkspace}
          isCorner={room.isCorner}
          reviewerAgentId={room.roomSurface.room.reviewerAgentId}
        />
      )}
      {showEmptyLedger ? (
        <YStack flexGrow={1}>
          <EmptyLedgerState
            variant={win.emptyLedgerVariant}
            name={room.isDirectMessage ? win.displayRoomName : room.isCorner ? undefined : win.roomName}
            agentHandle={room.isCorner ? win.firstRoomAgent?.handle : undefined}
            onPress={room.isCorner ? onStartCornerMessage : onFocusComposer}
            starterPrompts={starterPrompts}
            starterIntro={starterIntro}
          />
        </YStack>
      ) : null}
    </>
  );
}
