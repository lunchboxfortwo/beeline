import React, { useCallback, useState, useRef } from 'react';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { RoomSendPreview, type RoomSendListRef } from '@/buzz/room-send-list';
import { desktopTranscriptList, phoneTranscriptList, useTranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import { landingFlashesArrival } from '@/buzz/room-arrival-flash';
import { hostRowIndex } from '@/buzz/room-message-store';
import { boundaryRowIndex } from '@/buzz/room-new-message-boundary';

type Props = [
  sendPreview: RoomSendPreview,
  readDesktopScrollNodeRef: () => React.RefObject<HTMLElement | null>,
  readDesktopRowNodesRef: () => React.RefObject<Map<string, HTMLElement>>,
  readDesktopTranscript: () => boolean,
  readTranscriptMessagesRef: () => React.RefObject<ChatDisplayMessage[]>,
  readTranscriptHostIdsRef: () => React.RefObject<ReadonlyMap<string, string>>,
  readMessageJumpCanScrollTo: () => (messageId: string, index: number) => boolean,
  readFoldedMessages: () => ChatDisplayMessage[],
  readRevealTranscriptThrough: () => (count: number) => void,
  readTranscriptHistoryStatus: () => import("@/buzz/room-message-store").TranscriptHistoryStatus,
  readLoadOlderTranscriptMessages: () => () => void,
  readTranscriptJump: () => import("@/buzz/room-message-store").RoomJump | null,
  readEndTranscriptJump: () => () => void,
  readPhoneContentHeightRef: () => React.RefObject<number>,
  readPhoneScrollOffsetRef: () => React.RefObject<number>,
  readPhoneListHeightRef: () => React.RefObject<number>,
  readRaiseSourceLandingFlash: () => (messageId: string) => void,
  readMessageAnchorIdRef: () => React.RefObject<string>,
  readRaiseArrivalFlash: () => (messageId: string) => void,
];

export function useChatScrollState([
  sendPreview, readDesktopScrollNodeRef, readDesktopRowNodesRef, readDesktopTranscript,
  readTranscriptMessagesRef, readTranscriptHostIdsRef, readMessageJumpCanScrollTo,
  readFoldedMessages, readRevealTranscriptThrough, readTranscriptHistoryStatus,
  readLoadOlderTranscriptMessages, readTranscriptJump, readEndTranscriptJump,
  readPhoneContentHeightRef, readPhoneScrollOffsetRef, readPhoneListHeightRef,
  readRaiseSourceLandingFlash, readMessageAnchorIdRef, readRaiseArrivalFlash,
]: Props): [
  transcriptWindowIdRef: React.RefObject<number>,
  scrollController: import("@/buzz/transcript-scroll-controller").TranscriptScrollController<ChatDisplayMessage>,
  handledNotificationAnchorRef: React.RefObject<string | null>,
  flatListRef: React.RefObject<RoomSendListRef | null>,
  phoneRowKey: (rowId: string) => string,
] {
  const flatListRef = useRef<RoomSendListRef>(null);
  // Each window's rows get their own keys (`transcriptWindowId`) so a detached
  // jump window starts with fresh measurements.
  const transcriptWindowIdRef = useRef(0);
  const sendPreviewRef = useRef(sendPreview);
  sendPreviewRef.current = sendPreview;
  const phoneRowKey = useCallback(
    (rowId: string) => `${transcriptWindowIdRef.current}:${sendPreviewRef.current.key(rowId)}`,
    [],
  );
  const readMeasuredRowLayout = (rowId: string) => flatListRef.current?.getRowLayout?.(rowId);
  const [phoneScrollList] = useState(() =>
    phoneTranscriptList(
      () => flatListRef.current,
      (rowId) => Boolean(readMeasuredRowLayout(rowId)),
      readPhoneScrollOffsetRef,
      {
        row: (id) => readMeasuredRowLayout(id),
        viewportHeight: () =>
          flatListRef.current?.getViewportHeight?.() || readPhoneListHeightRef().current,
        contentHeight: () =>
          flatListRef.current?.getContentHeight?.() || readPhoneContentHeightRef().current,
      },
    ),
  );
  const [desktopScrollList] = useState(() =>
    desktopTranscriptList(
      () => readDesktopScrollNodeRef().current,
      (rowId) => readDesktopRowNodesRef().current.get(rowId),
    ),
  );
  // The only code that moves the transcript list
  // (`buzz/transcript-scroll-controller.ts`). Features below ask it for a
  // destination: the newest end, a message, or the first unread row. It also
  // holds the tail pin and the drag state.
  const scrollController = useTranscriptScrollController<ChatDisplayMessage>({
    list: () => (readDesktopTranscript() ? desktopScrollList : phoneScrollList),
    rows: () => readTranscriptMessagesRef().current,
    rowIndex: (destination, rows) =>
      destination.kind === 'firstUnread'
        ? boundaryRowIndex(rows, destination.messageId)
        : hostRowIndex(rows, readTranscriptHostIdsRef().current, destination.messageId),
    canScrollTo: (destination, index) =>
      destination.kind !== 'message' ||
      !destination.jump ||
      readMessageJumpCanScrollTo()(destination.messageId, index),
    onUnreachable: (destination) => {
      if (destination.kind === 'firstUnread') {
        const residentIndex = boundaryRowIndex(readFoldedMessages(), destination.messageId);
        if (residentIndex >= 0) {
          const count = readFoldedMessages().length;
          readRevealTranscriptThrough()(Math.min(count, count - residentIndex + 1));
        } else if (!readDesktopTranscript() && readTranscriptHistoryStatus() === 'idle') {
          readLoadOlderTranscriptMessages()();
        }
        return;
      }
      // Loading: the row lands when it arrives. Error: the retry line shows.
      // Missing: the room stays at its newest rows under a short note.
      if (
        destination.jump &&
        readTranscriptJump()?.messageId === destination.messageId &&
        readTranscriptJump()!.status === 'missing'
      ) {
        scrollController.cancel();
      }
    },
    onScrolled: (destination) => {
      if (destination.kind !== 'message' || !destination.jump) return;
      readEndTranscriptJump()();
    },
    onLanded: (destination, rowId) => {
      // The landing is COMPLETE here — the row is aligned on screen.
      if (destination.kind === 'message' && destination.jump) readRaiseSourceLandingFlash()(rowId);
      if (
        destination.kind === 'firstUnread' &&
        landingFlashesArrival({
          landedBoundaryId: destination.messageId,
          messageAnchorId: readMessageAnchorIdRef().current,
        })
      ) {
        readRaiseArrivalFlash()(destination.messageId);
      }
    },
    // Keep a landed unread or jump target from being pulled back to the tail
    // until the reader scrolls or chooses another destination.
    holdsLanding: (destination) =>
      destination.kind === 'firstUnread' || (destination.kind === 'message' && destination.jump),
    // A jump the reader left drops its own read so it cannot move them later.
    onCancelled: (destination) => {
      if (
        destination.kind === 'message' &&
        destination.jump &&
        readTranscriptJump()?.messageId === destination.messageId
      )
        readEndTranscriptJump()();
    },
  });
  const handledNotificationAnchorRef = useRef<string | null>(null);
  return [
    transcriptWindowIdRef,
    scrollController,
    handledNotificationAnchorRef,
    flatListRef,
    phoneRowKey,
  ];
}
