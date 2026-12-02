import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { ViewToken } from 'react-native';
import {
  createTranscriptScrollController,
  desktopTranscriptList,
  type TranscriptRowDestination,
  type TranscriptScrollController,
  type TranscriptScrollDestination,
} from './transcript-scroll-controller';
import { shouldFollowDesktopTail } from './room-scroll-follow';
import { boundaryRowIndex } from './room-new-message-boundary';
import { hostRowIndex, type TranscriptHistoryStatus } from './room-message-store';
import { unreadLineSpent } from './unread-line-ticket';
import { useDesktopUnderfillHistory } from './phone-underfill-history';
import { visibleTranscriptWindow } from './transcript-presentation';
import type { ChatDisplayMessage } from './room-view-presentation';
import {
  useTranscriptLiveFollow,
  useTranscriptNotificationJump,
  type SharedTranscriptScrollOptions,
} from './phone-transcript-scroll';

export type DesktopReadingAnchor = { id: string; offset: number };

const desktopCanScrollTo = () => true;

/**
 * The ONE deterministic desktop/web transcript scroll & landing state machine.
 * Owns DOM scroll/content/row nodes, ResizeObserver, IntersectionObserver,
 * reading-anchor capture/restore, held landings, and detached paging guards.
 */
export function useDesktopTranscriptScroll(
  opts: SharedTranscriptScrollOptions & {
    transcriptNewerStatus: TranscriptHistoryStatus;
    newMessageHasObservedVisibility: boolean;
    loadNewerTranscriptMessages: () => void;
    observeVisibleTranscriptMessages: (info: {
      viewableItems: ViewToken<ChatDisplayMessage>[];
    }) => void;
    landingFlashesArrival?: (params: {
      landedBoundaryId: string;
      messageAnchorId: string;
    }) => boolean;
    externalScrollNodeRef?: { current: HTMLElement | null };
    externalContentNodeRef?: { current: HTMLElement | null };
    externalRowNodesRef?: { current: Map<string, HTMLElement> };
    externalReadingAnchorRef?: { current: DesktopReadingAnchor | null };
  },
) {
  const {
    enabled, decodedId, firstUnreadMessageId, messageAnchorId, notificationMessageId,
    notificationResponseId, transcriptMessages, transcriptMessagesRef, foldedMessages,
    transcriptHostIdsRef, transcriptJump, transcriptNewerStatus, anchoredSegmentActive,
    newMessageHasObservedVisibility, roomClient, cacheViewerPubkey, loadOlderTranscriptMessages,
    loadNewerTranscriptMessages, revealTranscriptThrough, endTranscriptJump, fillTranscript,
    transcriptFillStatus = 'idle', visibleMessageCount = 0, observeTailPinned,
    observeVisibleTranscriptMessages, raiseSourceLandingFlash, raiseArrivalFlash,
    landingFlashesArrival, tailPinThreshold, externalController, externalScrollNodeRef,
    externalContentNodeRef, externalRowNodesRef, externalReadingAnchorRef,
    externalHandledNotificationAnchorRef,
  } = opts;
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

  const contentObserverRef = useRef<ResizeObserver | null>(null);
  const visibilityObserverRef = useRef<IntersectionObserver | null>(null);
  const intersectingIdsRef = useRef<Set<string>>(new Set());
  const rowRefCallbacksRef = useRef(new Map<string, (node: HTMLElement | null) => void>());

  const notificationId = notificationMessageId?.trim();
  const pendingNotificationKey =
    notificationId ? `${notificationResponseId ?? notificationId}:${notificationId}` : null;

  const latestRef = useRef({
    foldedMessages,
    transcriptJump,
    revealTranscriptThrough,
    endTranscriptJump,
    raiseSourceLandingFlash,
    raiseArrivalFlash,
    landingFlashesArrival,
    messageAnchorId,
    pendingNotificationKey,
  });
  latestRef.current = {
    foldedMessages,
    transcriptJump,
    revealTranscriptThrough,
    endTranscriptJump,
    raiseSourceLandingFlash,
    raiseArrivalFlash,
    landingFlashesArrival,
    messageAnchorId,
    pendingNotificationKey,
  };

  const captureAnchorRef = useRef<() => void>(() => {});

  const internalControllerRef = useRef<TranscriptScrollController<ChatDisplayMessage> | null>(null);
  if (!externalController && !internalControllerRef.current) {
    const desktopList = desktopTranscriptList(
      () => scrollNodeRef.current,
      (rowId) => rowNodesRef.current.get(rowId),
    );
    internalControllerRef.current = createTranscriptScrollController<ChatDisplayMessage>({
      list: () => desktopList,
      rows: () => transcriptMessagesRef.current,
      rowIndex: (destination: TranscriptRowDestination, rows) =>
        destination.kind === 'firstUnread'
          ? boundaryRowIndex(rows, destination.messageId)
          : hostRowIndex(rows, transcriptHostIdsRef.current, destination.messageId),
      onUnreachable: (destination) => {
        const latest = latestRef.current;
        if (destination.kind === 'firstUnread') {
          const residentIndex = boundaryRowIndex(latest.foldedMessages, destination.messageId);
          if (residentIndex >= 0) {
            const count = latest.foldedMessages.length;
            latest.revealTranscriptThrough?.(Math.min(count, count - residentIndex + 1));
          }
          return;
        }
        if (
          destination.jump &&
          latest.transcriptJump?.messageId === destination.messageId &&
          latest.transcriptJump.status === 'missing'
        ) {
          internalControllerRef.current?.cancel();
        }
      },
      onScrolled: (destination) => {
        readingAnchorRef.current = null;
        if (destination.kind === 'message' && destination.jump) {
          latestRef.current.endTranscriptJump?.();
        }
      },
      onLanded: (destination, rowId) => {
        captureAnchorRef.current();
        const latest = latestRef.current;
        if (destination.kind === 'message' && destination.jump) {
          latest.raiseSourceLandingFlash?.(rowId);
        }
        if (
          destination.kind === 'firstUnread' &&
          latest.landingFlashesArrival?.({
            landedBoundaryId: destination.messageId,
            messageAnchorId: latest.messageAnchorId,
          })
        ) {
          latest.raiseArrivalFlash?.(destination.messageId);
        }
      },
      holdsLanding: (destination) =>
        destination.kind === 'firstUnread' || (destination.kind === 'message' && destination.jump),
      onCancelled: (destination: TranscriptScrollDestination) => {
        const latest = latestRef.current;
        if (
          destination.kind === 'message' &&
          destination.jump &&
          latest.transcriptJump?.messageId === destination.messageId
        ) {
          latest.endTranscriptJump?.();
        }
      },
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
    for (const [id, row] of rowNodesRef.current) {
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
    captureReadingAnchor();
  }, [
    captureReadingAnchor,
    controller,
    handledNotificationAnchorRef,
    readingAnchorRef,
    rowNodesRef,
    scrollNodeRef,
  ]);

  const followTail = useCallback(() => {
    const node = scrollNodeRef.current;
    if (
      !node ||
      !shouldFollowDesktopTail({
        isPinnedToTail: controller.isPinnedToTail(),
        isUserDragging: controller.isUserDragging(),
        hasLandingAnchor: controller.isLanding() || controller.isHoldingLanding(),
      })
    ) {
      return false;
    }
    if (node.scrollHeight - node.scrollTop - node.clientHeight > 1) {
      controller.followNow();
    }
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
          observeVisibleTranscriptMessages({
            viewableItems: transcriptMessagesRef.current
              .filter((item) => intersectingIdsRef.current.has(item.id))
              .map((item) => ({ item, isViewable: true }) as ViewToken<ChatDisplayMessage>),
          });
        },
        { root: node, threshold: 0 },
      );
      visibilityObserverRef.current = observer;
      for (const rowNode of rowNodesRef.current.values()) observer.observe(rowNode);
    },
    [observeDesktopResize, observeVisibleTranscriptMessages, rowNodesRef, scrollNodeRef, transcriptMessagesRef],
  );

  const registerRowNode = useCallback(
    (id: string, node: HTMLElement | null) => {
      const previous = rowNodesRef.current.get(id);
      if (previous && previous !== node) visibilityObserverRef.current?.unobserve(previous);
      if (node) {
        rowNodesRef.current.set(id, node);
        visibilityObserverRef.current?.observe(node);
      } else {
        rowNodesRef.current.delete(id);
        intersectingIdsRef.current.delete(id);
      }
    },
    [rowNodesRef],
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
    rowRefCallbacksRef.current.clear();
    intersectingIdsRef.current.clear();
    readingAnchorRef.current = null;
    handledNotificationAnchorRef.current = null;
  }, [decodedId, enabled, controller]);

  // Step 1: Notify active requests of newly committed DOM rows BEFORE registering new ones.
  useLayoutEffect(() => {
    if (!enabled) return;
    controller.observeLayout();
  }, [enabled, controller, transcriptJump, transcriptMessages]);

  // Step 2: Register opening unread boundary or notification/search message jump.
  const openingBoundary = useMemo(
    () => (unreadLineSpent(decodedId, firstUnreadMessageId) ? null : firstUnreadMessageId),
    [decodedId, firstUnreadMessageId],
  );
  const residentBoundary = useMemo(
    () => Boolean(openingBoundary && boundaryRowIndex(foldedMessages, openingBoundary) >= 0),
    [openingBoundary, foldedMessages],
  );
  const anchorKey = enabled && messageAnchorId ? `${decodedId}:${messageAnchorId}` : null;
  const boundaryKey =
    enabled && residentBoundary && firstUnreadMessageId && !messageAnchorId
      ? `${decodedId}:${firstUnreadMessageId}`
      : null;

  useLayoutEffect(() => {
    if (!anchorKey) return;
    controller.observeTailPinned(false);
  }, [anchorKey, controller]);

  useLayoutEffect(() => {
    if (!boundaryKey || !firstUnreadMessageId) return;
    controller.request({ kind: 'firstUnread', messageId: firstUnreadMessageId });
  }, [boundaryKey, firstUnreadMessageId, controller]);

  useTranscriptNotificationJump(opts, controller, handledNotificationAnchorRef, desktopCanScrollTo);

  // Step 3: Commit desktop scroll synchronously AFTER opening requests have claimed priority.
  useLayoutEffect(() => {
    if (!enabled) return;
    if (transcriptMessages.length > 0 && !(messageAnchorId && !newMessageHasObservedVisibility)) {
      if (!followTail()) restoreReadingAnchor();
    } else {
      restoreReadingAnchor();
    }
  });

  useTranscriptLiveFollow(opts, controller, false);

  // Undersized detached viewport forward paging — strictly gated while landing is active or held.
  useEffect(() => {
    if (
      !enabled ||
      !anchoredSegmentActive ||
      controller.isLanding() ||
      controller.isHoldingLanding() ||
      transcriptNewerStatus !== 'idle'
    ) {
      return;
    }
    const node = scrollNodeRef.current;
    if (node && node.scrollHeight <= node.clientHeight + tailPinThreshold) {
      loadNewerTranscriptMessages();
    }
  }, [
    enabled,
    anchoredSegmentActive,
    controller,
    transcriptNewerStatus,
    transcriptMessages,
    loadNewerTranscriptMessages,
    scrollNodeRef,
    tailPinThreshold,
  ]);

  const fillShortTranscript = useCallback(() => {
    fillTranscript?.(visibleTranscriptWindow(foldedMessages, Number.MAX_SAFE_INTEGER).length);
  }, [fillTranscript, foldedMessages]);

  useDesktopUnderfillHistory({
    enabled:
      enabled &&
      !anchoredSegmentActive &&
      transcriptMessages.length > 0 &&
      Boolean(roomClient) &&
      Boolean(cacheViewerPubkey) &&
      Boolean(fillTranscript),
    status: transcriptFillStatus,
    historyRevision: visibleMessageCount,
    scrollNode: scrollNodeRef,
    contentNode: contentNodeRef,
    threshold: tailPinThreshold,
    fill: fillShortTranscript,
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
      controller.observeScroll();
      const pinned = node.scrollHeight - node.scrollTop - node.clientHeight <= tailPinThreshold;
      controller.observeTailPinned(pinned);
      observeTailPinned(pinned);
      captureReadingAnchor();
      if (
        anchoredSegmentActive &&
        pinned &&
        !controller.isLanding() &&
        !controller.isHoldingLanding()
      ) {
        loadNewerTranscriptMessages();
      }
      if (
        (!pinned || node.scrollHeight <= node.clientHeight + tailPinThreshold) &&
        node.scrollTop <= tailPinThreshold
      ) {
        loadOlderTranscriptMessages();
      }
    },
    [
      anchoredSegmentActive,
      captureReadingAnchor,
      controller,
      loadNewerTranscriptMessages,
      loadOlderTranscriptMessages,
      observeTailPinned,
      tailPinThreshold,
    ],
  );

  return {
    controller,
    captureReadingAnchor,
    setScrollNode,
    setContentNode,
    getRowRefCallback,
    handleScroll,
  };
}
