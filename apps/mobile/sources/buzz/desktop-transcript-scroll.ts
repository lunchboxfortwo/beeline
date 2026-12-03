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
  const readerScrolled = useRef(false);
  const peakScrollTop = useRef<number | null>(null);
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
  const { decodedId, enabled, tailPinThreshold } = opts;
  const onProgrammaticScroll = useCallback((target: number) => {
    const node = viewport.current;
    const maxScroll = node ? Math.max(0, node.scrollHeight - node.clientHeight) : target;
    peakScrollTop.current = Math.min(target, maxScroll);
  }, []);
  const onSize = useCallback((force = false) => {
    const anchor = latest.current.notification.messageAnchorId;
    if (anchor) {
      const pendingKey = `${latest.current.notification.notificationResponseId ?? anchor}:${anchor}`;
      const activeHandled = latest.current.externalHandledNotificationAnchorRef?.current ?? handled.current;
      if (activeHandled !== pendingKey) return;
    }
    const node = viewport.current;
    if (!node?.clientHeight) return;
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
    const prevPeak = peakScrollTop.current;
    if (!force && prevPeak !== null && node.scrollTop < Math.min(prevPeak, maxScroll) - 1) return;
    if (force || maxScroll - node.scrollTop > 1) controller.followNow();
  }, [controller]);
  useLayoutEffect(() => {
    if (enabled) {
      internal.reset();
      handled.current = null;
      readerScrolled.current = false;
      peakScrollTop.current = null;
    }
  }, [internal, enabled, decodedId]);
  useLayoutEffect(() => {
    if (enabled) controller.observeLayout();
  }, [controller, enabled, opts.transcriptMessages]);
  useTranscriptNotificationJump(opts, controller, opts.externalHandledNotificationAnchorRef ?? handled);
  useEffect(() => {
    if (enabled && opts.voiceCallId) controller.enterCall();
  }, [controller, enabled, opts.voiceCallId]);
  const handleScroll = useCallback((event: { currentTarget: HTMLElement }) => {
    const node = event.currentTarget;
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
    const scrollTop = node.scrollTop;
    if (controller.isLanding()) {
      peakScrollTop.current = scrollTop;
      return;
    }
    const prevPeak = peakScrollTop.current;
    const effectivePeak = prevPeak === null ? null : Math.min(prevPeak, maxScroll);
    const movedUp = effectivePeak !== null && scrollTop < effectivePeak - 1;
    const userScrolling = controller.isUserScrolling();
    if (userScrolling || movedUp) readerScrolled.current = true;
    const pinned = maxScroll - scrollTop <= tailPinThreshold;
    if (pinned || prevPeak === null || scrollTop > prevPeak) {
      peakScrollTop.current = Math.min(scrollTop, maxScroll);
    } else if (effectivePeak !== null && effectivePeak < prevPeak) {
      peakScrollTop.current = effectivePeak;
    }
    if (pinned || userScrolling || movedUp || !controller.isPinnedToTail()) {
      latest.current.observeTailPinned(pinned, controller.observeTailPinned(pinned));
    }
    if (!pinned && readerScrolled.current && scrollTop <= tailPinThreshold) {
      latest.current.history.loadOlderTranscriptMessages();
    }
  }, [controller, tailPinThreshold]);
  const windowBindings = useMemo<DesktopWindowBindings>(() => ({ list, onOpen, onVisible, onSize, onProgrammaticScroll, tailPinThreshold }),
    [onOpen, onVisible, onSize, onProgrammaticScroll, tailPinThreshold]);
  return { controller, windowBindings, viewport, handleScroll, followTail: controller.followNow };
}
