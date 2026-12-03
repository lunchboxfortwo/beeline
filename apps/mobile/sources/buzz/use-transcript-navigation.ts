import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  createTranscriptScrollController,
  type TranscriptScrollController,
} from './transcript-navigation';
import { hostRowIndex, type TranscriptHistoryStatus } from './room-message-store';
import { usePhoneUnderfillHistory } from './phone-underfill-history';
import type { TranscriptLanding } from './transcript-landing';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomSendListRef } from './room-send-list';

export type SharedTranscriptScrollOptions = {
  notification: {
    messageAnchorId: string;
    notificationMessageId?: string;
    notificationResponseId?: string;
    jumpToTranscriptMessage: (messageId: string) => void;
    finishTargetJump?: () => void;
    endTranscriptJump?: () => void;
    raiseSourceLandingFlash?: (messageId: string) => void;
  };
  history: {
    hasAuthoritativeRead: boolean;
    transcriptFillStatus?: TranscriptHistoryStatus;
    historyRevision?: number;
    roomClient: unknown;
    cacheViewerPubkey: string;
    roomSurface: { room: { id: string } } | null;
    loadLatestTranscriptMessages: () => void;
    loadOlderTranscriptMessages: () => void;
    fillTranscript?: () => void;
  };
  enabled: boolean;
  decodedId: string;
  transcriptMessages: readonly ChatDisplayMessage[];
  transcriptMessagesRef: { current: readonly ChatDisplayMessage[] };
  transcriptHostIdsRef: { current: ReadonlyMap<string, string> };
  voiceCallId: string | null;
  observeTailPinned: (pinned: boolean, caughtUp: boolean) => void;
  tailPinThreshold: number;
  externalController?: TranscriptScrollController<ChatDisplayMessage>;
  externalHandledNotificationAnchorRef?: { current: string | null };
};

export function useTranscriptNotificationJump(
  opts: SharedTranscriptScrollOptions,
  controller: TranscriptScrollController<ChatDisplayMessage>,
  handledRef: { current: string | null },
) {
  useLayoutEffect(() => {
    if (!opts.enabled) return;
    const messageId = opts.notification.notificationMessageId?.trim();
    if (!messageId) return;
    const key = `${opts.notification.notificationResponseId ?? messageId}:${messageId}`;
    if (handledRef.current === key) return;
    if (!opts.history.cacheViewerPubkey || opts.history.roomSurface?.room.id !== opts.decodedId) return;
    const index = hostRowIndex(opts.transcriptMessages, opts.transcriptHostIdsRef.current, messageId);
    if (index < 0 && !opts.history.hasAuthoritativeRead) return;
    handledRef.current = key;
    controller.cancel();
    opts.notification.endTranscriptJump?.();
    if (index >= 0) controller.request({ kind: 'message', messageId: opts.transcriptMessages[index]!.id, align: 'top', jump: true });
    else opts.notification.jumpToTranscriptMessage(messageId);
  }, [
    opts.enabled, opts.history.cacheViewerPubkey, opts.decodedId, handledRef, opts.notification.jumpToTranscriptMessage,
    opts.notification.notificationMessageId, opts.notification.notificationResponseId, opts.notification.endTranscriptJump,
    opts.history.roomSurface, opts.history.hasAuthoritativeRead, controller, opts.transcriptHostIdsRef, opts.transcriptMessages,
  ]);
}

export function usePhoneTranscriptScroll(
  opts: SharedTranscriptScrollOptions,
) {
  const {
    enabled, decodedId, transcriptMessages, transcriptMessagesRef, transcriptHostIdsRef,
    observeTailPinned, tailPinThreshold, externalController, externalHandledNotificationAnchorRef,
  } = opts;
  const { messageAnchorId, raiseSourceLandingFlash } = opts.notification;
  const { transcriptFillStatus = 'idle', historyRevision = 0, roomClient, cacheViewerPubkey, fillTranscript } = opts.history;
  const flatListRef = useRef<RoomSendListRef>(null);
  const phoneContentHeightRef = useRef(0);
  const phoneScrollOffsetRef = useRef(0);
  const phoneListHeightRef = useRef(0);
  const internalHandledRef = useRef<string | null>(null);
  const handledNotificationAnchorRef = externalHandledNotificationAnchorRef ?? internalHandledRef;

  const pinCallback = useRef(observeTailPinned);
  pinCallback.current = observeTailPinned;
  const finishTargetRef = useRef(opts.notification.finishTargetJump);
  finishTargetRef.current = opts.notification.finishTargetJump;
  const flashRef = useRef(raiseSourceLandingFlash);
  flashRef.current = raiseSourceLandingFlash;

  const [internalController] = useState(() => createTranscriptScrollController<ChatDisplayMessage>({
    list: () => ({
      toNewest: () => flatListRef.current?.scrollToEnd({ animated: false }),
      toOffset: offset => flatListRef.current?.scrollToOffset({ offset, animated: false }),
      toRow: (index, rowId, align) => {
        const list = flatListRef.current;
        if (!list) return false;
        return list.scrollToIndex({ index, viewPosition: align === 'top' ? 0 : 0.5, animated: false }).then(() => {
          const { startIndex, endIndex } = list.computeVisibleIndices();
          return index >= startIndex && index <= endIndex && transcriptMessagesRef.current[index]?.id === rowId;
        });
      },
    }),
    rows: () => transcriptMessagesRef.current,
    rowIndex: (destination, rows) => hostRowIndex(rows, transcriptHostIdsRef.current, destination.messageId),
    onTailPinnedChange: pinned => pinCallback.current(pinned, false),
    onCancelled: (destination, reason) => {
      if (reason === 'drag' && destination.kind === 'message' && destination.jump) finishTargetRef.current?.();
    },
    onLanded: (destination, id) => {
      if (destination.kind === 'message' && destination.jump) flashRef.current?.(id);
    },
  }));
  const controller = externalController ?? internalController;

  const targetRow = useMemo(() => {
    if (!enabled || !messageAnchorId) return undefined;
    const index = hostRowIndex(transcriptMessages, transcriptHostIdsRef.current, messageAnchorId);
    return transcriptMessages[index]?.id;
  }, [enabled, messageAnchorId, transcriptMessages, transcriptHostIdsRef]);
  const canLandAtTail = !messageAnchorId || (opts.history.hasAuthoritativeRead && opts.history.roomSurface?.room.id === decodedId);
  const landing = useMemo<TranscriptLanding | null>(() => {
    if (!enabled) return null;
    if (targetRow) return { kind: 'message', id: targetRow };
    return canLandAtTail ? { kind: 'tail' } : null;
  }, [enabled, targetRow, canLandAtTail]);

  useLayoutEffect(() => {
    if (!enabled) return;
    if (!externalHandledNotificationAnchorRef) handledNotificationAnchorRef.current = null;
    if (!externalController) internalController.reset();
  }, [decodedId, enabled, externalController, internalController]);

  useLayoutEffect(() => {
    if (enabled) controller.observeLayout();
  }, [controller, enabled, transcriptMessages]);

  useTranscriptNotificationJump(opts, controller, handledNotificationAnchorRef);
  useEffect(() => {
    if (enabled && opts.voiceCallId && controller.enterCall()) opts.history.loadLatestTranscriptMessages();
  }, [enabled, opts.voiceCallId, opts.history.loadLatestTranscriptMessages, controller]);

  const observePhoneTailOffset = useCallback(
    (tailDistance: number) => {
      const pinned = tailDistance <= tailPinThreshold;
      const caughtUp = controller.observeTailPinned(pinned);
      observeTailPinned(controller.isPinnedToTail(), caughtUp);
    },
    [controller, observeTailPinned, tailPinThreshold],
  );

  const phoneUnderfill = usePhoneUnderfillHistory({
    enabled:
      enabled && opts.history.roomSurface?.room.id === decodedId && Boolean(roomClient) && Boolean(cacheViewerPubkey),
    status: transcriptFillStatus,
    historyRevision,
    threshold: tailPinThreshold,
    fill: fillTranscript,
  });
  return {
    controller,
    landing,
    observePhoneTailOffset,
    flatListRef,
    phoneContentHeightRef,
    phoneScrollOffsetRef,
    phoneListHeightRef,
    phoneUnderfill,
  };
}
