import type { DesktopWindowBindings } from './desktop-transcript-window';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { ViewToken } from 'react-native';
import {
  createTranscriptScrollController,
  desktopTranscriptList,
  type TranscriptRowDestination,
  type TranscriptScrollController,
} from './transcript-navigation';
import { boundaryRowIndex } from './room-new-message-boundary';
import { hostRowIndex } from './room-message-store';
import { useDesktopUnderfillHistory } from './phone-underfill-history';
import type { ChatDisplayMessage } from './room-view-presentation';
import {
  useTranscriptNotificationJump,
  type SharedTranscriptScrollOptions,
} from './use-transcript-navigation';

export type DesktopReadingAnchor = { id: string; offset: number };

/**
 * The ONE deterministic desktop/web transcript scroll & landing state machine.
 * Owns DOM scroll/content/row nodes, ResizeObserver, IntersectionObserver,
 * reading-anchor capture/restore, and held landings.
 */
export function useDesktopTranscriptScroll(
  opts: SharedTranscriptScrollOptions & {
    rowKey?: (messageId: string) => string;
    rowForKey?: (key: string) => ChatDisplayMessage | undefined;
    newMessageHasObservedVisibility: boolean;
    observeVisibleTranscriptMessages: (info: {
      viewableItems: ViewToken<ChatDisplayMessage>[];
    }) => void;
    externalScrollNodeRef?: { current: HTMLElement | null };
    externalContentNodeRef?: { current: HTMLElement | null };
    externalRowNodesRef?: { current: Map<string, HTMLElement> };
    externalReadingAnchorRef?: { current: DesktopReadingAnchor | null };
  },
) {
  const {
    enabled, decodedId, transcriptMessages, transcriptMessagesRef, transcriptHostIdsRef,
    newMessageHasObservedVisibility, observeTailPinned, observeVisibleTranscriptMessages,
    tailPinThreshold, externalController, externalScrollNodeRef, externalContentNodeRef,
    externalRowNodesRef, externalReadingAnchorRef, externalHandledNotificationAnchorRef,
  } = opts;
  const { messageAnchorId, notificationResponseId, raiseSourceLandingFlash } = opts.notification;
  const { roomClient, cacheViewerPubkey, loadOlderTranscriptMessages, fillTranscript, transcriptFillStatus = 'idle', historyRevision = 0 } = opts.history;
  const internalScrollNodeRef = useRef<HTMLElement | null>(null);
  const internalContentNodeRef = useRef<HTMLElement | null>(null);
  const internalRowNodesRef = useRef<Map<string, HTMLElement>>(new Map());
  const internalReadingAnchorRef = useRef<DesktopReadingAnchor | null>(null);
  const internalHandledNotificationAnchorRef = useRef<string | null>(null);

  const scrollNodeRef = externalScrollNodeRef ?? internalScrollNodeRef;
  const contentNodeRef = externalContentNodeRef ?? internalContentNodeRef;
  const rowNodesRef = externalRowNodesRef ?? internalRowNodesRef;
  const readingAnchorRef = externalReadingAnchorRef ?? internalReadingAnchorRef;
  const handledNotificationAnchorRef =
    externalHandledNotificationAnchorRef ?? internalHandledNotificationAnchorRef;

  const reveal = useRef<DesktopWindowBindings['reveal']['current']>(null);
  const windowBindings = useMemo(() => ({ viewport: scrollNodeRef, reveal }), [scrollNodeRef]);
  const contentObserverRef = useRef<ResizeObserver | null>(null);
  const visibilityObserverRef = useRef<IntersectionObserver | null>(null);
  const intersectingIdsRef = useRef<Set<string>>(new Set());
  const rowRefCallbacksRef = useRef(new Map<string, (node: HTMLElement | null) => void>());

  const notificationId = messageAnchorId.trim();
  const pendingNotificationKey =
    notificationId ? `${notificationResponseId ?? notificationId}:${notificationId}` : null;

  const latest = { observeVisibleTranscriptMessages, rowForKey: opts.rowForKey, rowKey: opts.rowKey, finishTargetJump: opts.notification.finishTargetJump, raiseSourceLandingFlash, pendingNotificationKey };
  const latestRef = useRef(latest);
  latestRef.current = latest;

  const captureAnchorRef = useRef<() => void>(() => {});

  const internalControllerRef = useRef<TranscriptScrollController<ChatDisplayMessage> | null>(null);
  if (!externalController && !internalControllerRef.current) {
    const desktopList = desktopTranscriptList(
      () => scrollNodeRef.current,
      (rowId) => rowNodesRef.current.get(latestRef.current.rowKey?.(rowId) ?? rowId),
      (index, align) => {
        if (!reveal.current) return false;
        reveal.current(index, align);
        return true;
      },
    );
    internalControllerRef.current = createTranscriptScrollController<ChatDisplayMessage>({
      list: () => desktopList,
      rows: () => transcriptMessagesRef.current,
      rowIndex: (destination: TranscriptRowDestination, rows) =>
        destination.kind === 'firstUnread'
          ? boundaryRowIndex(rows, destination.messageId)
          : hostRowIndex(rows, transcriptHostIdsRef.current, destination.messageId),
      onScrolled: () => { readingAnchorRef.current = null; },
      onLanded: (destination, rowId) => {
        captureAnchorRef.current();
        const latest = latestRef.current;
        if (destination.kind === 'message' && destination.jump) {
          latest.raiseSourceLandingFlash?.(rowId);
        }
      },
      onCancelled: (destination, reason) => {
        if (reason === 'drag' && destination.kind === 'message' && destination.jump) latestRef.current.finishTargetJump?.();
      },
      holdsLanding: destination => destination.kind === 'message' && destination.jump,
    });
  }

  const controller = externalController ?? internalControllerRef.current!;

  const captureReadingAnchor = useCallback(() => {
    const node = scrollNodeRef.current;
    readingAnchorRef.current = null;
    const anchorKey = latestRef.current.pendingNotificationKey;
    if (
      !node ||
      controller.isPinnedToTail() ||
      controller.isLanding() ||
      (anchorKey && handledNotificationAnchorRef.current !== anchorKey)
    ) {
      return;
    }
    const viewport = node.getBoundingClientRect();
    let firstTop = Infinity;
    for (const id of intersectingIdsRef.current) {
      const row = rowNodesRef.current.get(id);
      if (!row) continue;
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > viewport.top && bounds.top < viewport.bottom && bounds.top < firstTop) {
        firstTop = bounds.top;
        readingAnchorRef.current = { id, offset: bounds.top - viewport.top };
      }
    }
  }, [controller, handledNotificationAnchorRef, readingAnchorRef, rowNodesRef, scrollNodeRef]);
  captureAnchorRef.current = captureReadingAnchor;

  const restoreReadingAnchor = useCallback(() => {
    const node = scrollNodeRef.current;
    const anchor = readingAnchorRef.current;
    const row = anchor && rowNodesRef.current.get(anchor.id);
    const anchorKey = latestRef.current.pendingNotificationKey;
    if (
      node &&
      row &&
      !controller.active() &&
      !controller.isPinnedToTail() &&
      !(anchorKey && handledNotificationAnchorRef.current !== anchorKey)
    ) {
      const delta =
        row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset;
      if (delta !== 0) node.scrollTop += delta;
    }
  }, [
    controller,
    handledNotificationAnchorRef,
    readingAnchorRef,
    rowNodesRef,
    scrollNodeRef,
  ]);

  const lastPinnedOffset = useRef<number | null>(null);
  const followTail = useCallback(() => {
    const key = latestRef.current.pendingNotificationKey;
    if (key && handledNotificationAnchorRef.current !== key) return false;
    const node = scrollNodeRef.current;
    if (
      !node ||
      !controller.isPinnedToTail() || controller.isUserDragging() ||
      controller.isLanding() || controller.isHoldingLanding()
    ) {
      return false;
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight > 1) {
      controller.followNow();
    }
    lastPinnedOffset.current = node.scrollTop;
    return true;
  }, [controller, scrollNodeRef]);

  const observeDesktopResize = useCallback(() => {
    contentObserverRef.current?.disconnect();
    contentObserverRef.current = null;
    const viewport = scrollNodeRef.current;
    const content = contentNodeRef.current;
    if (!viewport || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!followTail()) restoreReadingAnchor();
    });
    observer.observe(viewport);
    observer.observe(content);
    contentObserverRef.current = observer;
  }, [contentNodeRef, followTail, restoreReadingAnchor, scrollNodeRef]);

  const setContentNode = useCallback(
    (node: HTMLElement | null) => {
      contentNodeRef.current = node;
      observeDesktopResize();
    },
    [contentNodeRef, observeDesktopResize],
  );

  const setScrollNode = useCallback(
    (node: HTMLElement | null) => {
      scrollNodeRef.current = node;
      observeDesktopResize();
      visibilityObserverRef.current?.disconnect();
      visibilityObserverRef.current = null;
      if (!node || typeof IntersectionObserver === 'undefined') return;
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset?.rowId;
            if (!id) continue;
            if (entry.isIntersecting) intersectingIdsRef.current.add(id);
            else intersectingIdsRef.current.delete(id);
          }
          captureAnchorRef.current();
          latestRef.current.observeVisibleTranscriptMessages({
            viewableItems: (latestRef.current.rowForKey
              ? Array.from(intersectingIdsRef.current, latestRef.current.rowForKey).filter((item): item is ChatDisplayMessage => !!item)
              : transcriptMessagesRef.current.filter(item => intersectingIdsRef.current.has(item.id)))
              .map((item) => ({ item, isViewable: true }) as ViewToken<ChatDisplayMessage>),
          });
        },
        { root: node, threshold: 0 },
      );
      visibilityObserverRef.current = observer;
      for (const rowNode of rowNodesRef.current.values()) observer.observe(rowNode);
    },
    [observeDesktopResize, rowNodesRef, scrollNodeRef, transcriptMessagesRef],
  );

  const registerRowNode = useCallback(
    (id: string, node: HTMLElement | null) => {
      const previous = rowNodesRef.current.get(id);
      if (previous && previous !== node) visibilityObserverRef.current?.unobserve(previous);
      if (node) {
        rowNodesRef.current.set(id, node);
        visibilityObserverRef.current?.observe(node);
        // The row store can mount a new tail after the room owner committed.
        const newest = transcriptMessagesRef.current.at(-1)?.id;
        if (newest && id === (latestRef.current.rowKey?.(newest) ?? newest)) followTail();
      } else {
        rowRefCallbacksRef.current.delete(id);
        rowNodesRef.current.delete(id);
        intersectingIdsRef.current.delete(id);
      }
    },
    [followTail, rowNodesRef, transcriptMessagesRef],
  );

  const getRowRefCallback = useCallback(
    (id: string) => {
      const map = rowRefCallbacksRef.current;
      return map.get(id) ?? map.set(id, (node) => registerRowNode(id, node)).get(id)!;
    },
    [registerRowNode],
  );

  // Room switch: reset state machine & clear DOM caches synchronously.
  useLayoutEffect(() => {
    if (!enabled) return;
    if (!externalController) controller.reset();
    lastPinnedOffset.current = null;
    rowRefCallbacksRef.current.clear();
    intersectingIdsRef.current.clear();
    readingAnchorRef.current = null;
    handledNotificationAnchorRef.current = null;
  }, [decodedId, enabled, controller]);

  // Step 1: Notify active requests of newly committed DOM rows BEFORE registering new ones.
  useLayoutEffect(() => {
    if (!enabled) return;
    controller.observeLayout();
  }, [enabled, controller, transcriptMessages]);

  useTranscriptNotificationJump(opts, controller, handledNotificationAnchorRef);

  // Step 3: Commit desktop scroll synchronously AFTER opening requests have claimed priority.
  useLayoutEffect(() => {
    if (!enabled) return;
    if (transcriptMessages.length > 0 && !(messageAnchorId && !newMessageHasObservedVisibility)) {
      if (!followTail()) restoreReadingAnchor();
    } else {
      restoreReadingAnchor();
    }
  }, [enabled, transcriptMessages, messageAnchorId, newMessageHasObservedVisibility, followTail, restoreReadingAnchor]);

  useEffect(() => {
    if (enabled && opts.voiceCallId && controller.enterCall()) opts.history.loadLatestTranscriptMessages();
  }, [enabled, opts.voiceCallId, opts.history.loadLatestTranscriptMessages, controller]);

  useDesktopUnderfillHistory({
    enabled:
      enabled &&
      opts.history.roomSurface?.room.id === decodedId &&
      Boolean(roomClient) &&
      Boolean(cacheViewerPubkey) &&
      Boolean(fillTranscript),
    status: transcriptFillStatus,
    historyRevision,
    scrollNode: scrollNodeRef,
    contentNode: contentNodeRef,
    threshold: tailPinThreshold,
    fill: fillTranscript,
  });

  useEffect(
    () => () => {
      contentObserverRef.current?.disconnect();
      visibilityObserverRef.current?.disconnect();
    },
    [],
  );

  const handleScroll = useCallback(
    (event: { currentTarget: HTMLElement }) => {
      const node = event.currentTarget;
      // A queued scroll event can arrive after rows grow at the same offset.
      // ResizeObserver will follow that growth while the reader stays pinned.
      if (node.scrollTop === lastPinnedOffset.current && controller.isPinnedToTail() &&
          !controller.isUserDragging() && node.scrollHeight - node.scrollTop - node.clientHeight > tailPinThreshold) return;
      const pinned = node.scrollHeight - node.scrollTop - node.clientHeight <= tailPinThreshold;
      const caughtUp = controller.observeTailPinned(pinned);
      observeTailPinned(pinned, caughtUp);
      captureReadingAnchor();
      if (
        (!pinned || node.scrollHeight <= node.clientHeight + tailPinThreshold) &&
        node.scrollTop <= tailPinThreshold
      ) {
        loadOlderTranscriptMessages();
      }
    },
    [
      captureReadingAnchor,
      controller,
      loadOlderTranscriptMessages,
      observeTailPinned,
      tailPinThreshold,
    ],
  );

  return {
    windowBindings,
    controller,
    followTail,
    captureReadingAnchor,
    setScrollNode,
    setContentNode,
    getRowRefCallback,
    handleScroll,
  };
}
