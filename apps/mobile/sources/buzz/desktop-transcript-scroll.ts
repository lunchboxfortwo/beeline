import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ViewToken } from 'react-native';
import { createTranscriptScrollController, type TranscriptScrollList } from './transcript-navigation';
import { hostRowIndex } from './room-message-store';
import { boundaryRowIndex } from './room-new-message-boundary';
import type { ChatDisplayMessage } from './room-view-presentation';
import { useTranscriptNotificationJump, type SharedTranscriptScrollOptions } from './use-transcript-navigation';
import type { DesktopWindowBindings } from './desktop-transcript-window';

export function useDesktopTranscriptScroll(opts: SharedTranscriptScrollOptions & {
  rowForKey?: (key: string) => ChatDisplayMessage | undefined;
  observeVisibleTranscriptMessages: (info: { viewableItems: ViewToken<ChatDisplayMessage>[] }) => void;
}) {
  const viewport = useRef<HTMLElement | null>(null);
  const list = useRef<TranscriptScrollList | null>(null);
  const handled = useRef<string | null>(null);
  const latest = useRef(opts);
  latest.current = opts;
  const [internal] = useState(() => createTranscriptScrollController<ChatDisplayMessage>({
    list: () => list.current,
    rows: () => latest.current.transcriptMessagesRef.current,
    rowIndex: (target, rows) => target.kind === 'firstUnread' ? boundaryRowIndex(rows, target.messageId)
      : hostRowIndex(rows, latest.current.transcriptHostIdsRef.current, target.messageId),
    onLanded: (target, id) => {
      if (target.kind === 'message' && target.jump) latest.current.notification.raiseSourceLandingFlash?.(id);
    },
    onCancelled: (target, reason) => {
      if (reason === 'drag' && target.kind === 'message' && target.jump) latest.current.notification.finishTargetJump?.();
    },
    holdsLanding: target => target.kind === 'message' && target.jump,
  }));
  const controller = opts.externalController ?? internal;
  const onOpen = useCallback(() => {
    if (!latest.current.notification.messageAnchorId) controller.followNow();
    controller.observeLayout();
  }, [controller]);
  const onVisible = useCallback((ids: readonly string[]) => {
    const { rowForKey, observeVisibleTranscriptMessages } = latest.current;
    observeVisibleTranscriptMessages({ viewableItems: ids.flatMap(key => {
      const item = rowForKey?.(key);
      return item ? [{ item, key, isViewable: true } as ViewToken<ChatDisplayMessage>] : [];
    }) });
  }, []);
  const { history, decodedId, enabled, tailPinThreshold } = opts;
  const onSize = useCallback(() => {
    const node = viewport.current;
    if (!node?.clientHeight) return;
    const overflow = node.scrollHeight - node.clientHeight;
    if (overflow - node.scrollTop > 1) controller.followNow();
    const { history, decodedId } = latest.current;
    if (overflow <= tailPinThreshold && history.roomSurface?.room.id === decodedId &&
        history.roomClient && history.cacheViewerPubkey && (history.transcriptFillStatus ?? 'idle') === 'idle') {
      history.fillTranscript?.();
    }
  }, [controller, tailPinThreshold]);
  useEffect(() => { if (enabled) onSize(); },
    [enabled, onSize, history.roomSurface?.room.id, history.cacheViewerPubkey, history.roomClient,
      history.transcriptFillStatus, history.historyRevision]);
  useLayoutEffect(() => {
    if (enabled) {
      internal.reset();
      handled.current = null;
    }
  }, [internal, enabled, decodedId]);
  useLayoutEffect(() => {
    if (enabled) controller.observeLayout();
  }, [controller, enabled, opts.transcriptMessages]);
  useTranscriptNotificationJump(opts, controller, opts.externalHandledNotificationAnchorRef ?? handled);
  useEffect(() => {
    if (enabled && opts.voiceCallId && controller.enterCall()) history.loadLatestTranscriptMessages();
  }, [controller, enabled, opts.voiceCallId, history.loadLatestTranscriptMessages]);
  const handleScroll = useCallback((event: { currentTarget: HTMLElement }) => {
    const node = event.currentTarget;
    const pinned = node.scrollHeight - node.clientHeight - node.scrollTop <= tailPinThreshold;
    latest.current.observeTailPinned(pinned, controller.observeTailPinned(pinned));
    if (!pinned && node.scrollTop <= tailPinThreshold) latest.current.history.loadOlderTranscriptMessages();
  }, [controller, tailPinThreshold]);
  const windowBindings = useMemo<DesktopWindowBindings>(() => ({ list, onOpen, onVisible, onSize, tailPinThreshold }),
    [onOpen, onVisible, onSize, tailPinThreshold]);
  return { controller, windowBindings, viewport, handleScroll, followTail: controller.followNow };
}
