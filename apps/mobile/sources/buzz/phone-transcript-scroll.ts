import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import {
  createTranscriptScrollController,
  phoneTranscriptList,
  requestMessageJump,
  type TranscriptRowDestination,
  type TranscriptScrollController,
  type TranscriptScrollDestination,
  type TranscriptScrollRow,
} from './transcript-scroll-controller';
import { useScrollFollowOnArrival } from './room-scroll-follow';
import { boundaryRowIndex } from './room-new-message-boundary';
import { hostRowIndex, type RoomJump, type TranscriptHistoryStatus } from './room-message-store';
import { unreadLineSpent } from './unread-line-ticket';
import { landingFlashesArrival } from './room-arrival-flash';
import { usePhoneUnderfillHistory } from './phone-underfill-history';
import { visibleTranscriptWindow } from './transcript-presentation';
import { cancelScheduledAnimationFrame, scheduleAnimationFrame } from './host-scheduler';
import type { TranscriptLanding } from './transcript-landing';
import type { ChatDisplayMessage } from './room-view-presentation';
import type { RoomSendListRef } from './room-send-list';

export type PhoneOpeningGeometry = {
  firstItemOffset(): number;
  rawLayout(index: number): { y: number; height: number } | undefined;
  viewportHeight(): number;
  contentHeight(): number;
};

export type PhoneOpeningHoldResult =
  | { kind: 'tail'; offset: number }
  | { kind: 'offset'; offset: number }
  | null;

/**
 * Deterministic opening-landing sub-machine shared by `RoomSendList` and the
 * phone scroll controller so phone has ONE owner for opening holds (no
 * separate `landingEndedRef` in `RoomSendList`).
 */
export type PhoneOpeningLandingMachine = {
  syncTarget(target: TranscriptLanding | null): void;
  activeTarget(): TranscriptLanding | null;
  end(): void;
  reset(target?: TranscriptLanding | null): void;
  initialScrollIndex(rows: readonly TranscriptScrollRow[], hintDone: boolean): number | undefined;
  resolveHoldOffset(
    rows: readonly TranscriptScrollRow[],
    currentY: number,
    geometry: PhoneOpeningGeometry,
  ): PhoneOpeningHoldResult;
  observeImperativeScroll(
    kind: 'offset' | 'index' | 'end',
    params?: { landingRowId?: string; viewPosition?: number },
  ): void;
};

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

export function createPhoneOpeningLandingMachine(
  initialTarget: TranscriptLanding | null = null,
): PhoneOpeningLandingMachine {
  let target: TranscriptLanding | null = initialTarget;
  let ended = false;
  const matchesOpeningRow = (rowId?: string) =>
    Boolean(rowId) && target?.kind === 'message' && target.id === rowId;

  return {
    syncTarget(next) {
      target = next;
    },
    activeTarget() {
      return ended ? null : target;
    },
    end() {
      ended = true;
    },
    reset(next?: TranscriptLanding | null) {
      if (next !== undefined) target = next;
      ended = false;
    },
    initialScrollIndex(rows, hintDone) {
      if (hintDone || ended || !target || rows.length === 0) return undefined;
      const t = target;
      const index = t.kind === 'message' ? rows.findIndex((row) => row.id === t.id) : -1;
      return index >= 0 ? index : rows.length - 1;
    },
    resolveHoldOffset(rows, currentY, geometry) {
      if (ended || !target) return null;
      const t = target;
      const index = t.kind === 'message' ? rows.findIndex((row) => row.id === t.id) : -1;
      const viewportH = geometry.viewportHeight();
      const contentH = geometry.contentHeight();
      if (index < 0) {
        const maxOffset = Math.max(0, contentH - viewportH);
        if (Math.abs(maxOffset - currentY) <= 0.5) return null;
        return { kind: 'tail', offset: maxOffset };
      }
      const layout = geometry.rawLayout(index);
      if (!layout || viewportH <= 0 || contentH <= 0) return null;
      const offset = clamp(
        geometry.firstItemOffset() + layout.y,
        0,
        Math.max(0, contentH - viewportH),
      );
      if (Math.abs(offset - currentY) <= 0.5) return null;
      return { kind: 'offset', offset };
    },
    observeImperativeScroll(kind, params) {
      if (ended) return;
      if (kind === 'offset') {
        if (!matchesOpeningRow(params?.landingRowId)) ended = true;
      } else if (kind === 'index') {
        if ((params?.viewPosition ?? 0) !== 0 || !matchesOpeningRow(params?.landingRowId)) {
          ended = true;
        }
      } else if (kind === 'end') {
        if (target?.kind !== 'tail') ended = true;
      }
    },
  };
}

/** Resolve the phone opening landing by row id (never an index). */
export function resolvePhoneOpeningLanding({
  decodedId,
  firstUnreadMessageId,
  messageAnchorId,
  transcriptMessages,
  hostIds,
}: {
  decodedId: string;
  firstUnreadMessageId: string | null;
  messageAnchorId: string;
  transcriptMessages: readonly ChatDisplayMessage[];
  hostIds: ReadonlyMap<string, string>;
}): { openingBoundary: string | null; landing: TranscriptLanding } {
  const openingBoundary = unreadLineSpent(decodedId, firstUnreadMessageId)
    ? null
    : firstUnreadMessageId;
  const target = messageAnchorId || openingBoundary;
  if (!target) return { openingBoundary, landing: { kind: 'tail' } };
  const index = messageAnchorId
    ? hostRowIndex(transcriptMessages, hostIds, messageAnchorId)
    : boundaryRowIndex(transcriptMessages, target);
  return {
    openingBoundary,
    landing: { kind: 'message', id: index >= 0 ? transcriptMessages[index]!.id : target },
  };
}

export type PhoneTranscriptScrollMachine = TranscriptScrollController<ChatDisplayMessage> & {
  readonly opening: PhoneOpeningLandingMachine;
  reset(next?: TranscriptLanding | null): void;
};

/**
 * The ONE deterministic phone transcript scroll & landing state machine.
 */
export function createPhoneTranscriptScrollMachine(options: {
  getList: () => RoomSendListRef | null;
  offsetRef: { current: number };
  listHeightRef: { current: number };
  contentHeightRef: { current: number };
  rows: () => readonly ChatDisplayMessage[];
  hostIds: () => ReadonlyMap<string, string>;
  canScrollTo: (destination: TranscriptRowDestination, index: number) => boolean;
  onUnreachable: (destination: TranscriptRowDestination) => void;
  onScrolled: (destination: TranscriptRowDestination, rowId: string) => void;
  onLanded: (destination: TranscriptRowDestination, rowId: string) => void;
  onCancelled: (destination: TranscriptScrollDestination) => void;
}): PhoneTranscriptScrollMachine {
  const opening = createPhoneOpeningLandingMachine();
  const readMeasured = (rowId: string) => options.getList()?.getRowLayout?.(rowId);
  const listAdapter = phoneTranscriptList(
    options.getList,
    (rowId) => Boolean(readMeasured(rowId)),
    () => options.offsetRef,
    {
      row: readMeasured,
      viewportHeight: () =>
        options.getList()?.getViewportHeight?.() || options.listHeightRef.current,
      contentHeight: () =>
        options.getList()?.getContentHeight?.() || options.contentHeightRef.current,
    },
  );
  const core = createTranscriptScrollController<ChatDisplayMessage>({
    list: () => listAdapter,
    rows: options.rows,
    rowIndex: (destination, rows) =>
      destination.kind === 'firstUnread'
        ? boundaryRowIndex(rows, destination.messageId)
        : hostRowIndex(rows, options.hostIds(), destination.messageId),
    canScrollTo: options.canScrollTo,
    onUnreachable: options.onUnreachable,
    onScrolled: options.onScrolled,
    onLanded: options.onLanded,
    holdsLanding: (destination) =>
      destination.kind === 'firstUnread' || (destination.kind === 'message' && destination.jump),
    onCancelled: (destination) => options.onCancelled(destination),
  });

  const endOpeningForDestination = (destination: TranscriptScrollDestination) => {
    const active = opening.activeTarget();
    if (!active) return;
    if (destination.kind === 'newest') {
      if (active.kind !== 'tail') opening.end();
      return;
    }
    if (destination.kind === 'offset' || (destination.kind === 'message' && destination.align !== 'top')) {
      opening.end();
      return;
    }
    if (active.kind !== 'message') {
      opening.end();
      return;
    }
    const rows = options.rows();
    const index =
      destination.kind === 'firstUnread'
        ? boundaryRowIndex(rows, destination.messageId)
        : hostRowIndex(rows, options.hostIds(), destination.messageId);
    const resolvedId = index >= 0 ? rows[index]!.id : destination.messageId;
    if (active.id !== resolvedId && active.id !== destination.messageId) opening.end();
  };

  return {
    ...core,
    opening,
    request(destination) {
      endOpeningForDestination(destination);
      core.request(destination);
    },
    dragStarted() {
      opening.end();
      core.dragStarted();
    },
    userScrolled() {
      opening.end();
      core.userScrolled();
    },
    reset(next?: TranscriptLanding | null) {
      opening.reset(next);
      core.reset();
    },
  };
}

export type SharedTranscriptScrollOptions = {
  enabled: boolean;
  decodedId: string;
  firstUnreadMessageId: string | null;
  messageAnchorId: string;
  notificationMessageId?: string;
  notificationResponseId?: string;
  notificationTarget?: string;
  transcriptMessages: readonly ChatDisplayMessage[];
  transcriptMessagesRef: { current: readonly ChatDisplayMessage[] };
  foldedMessages: readonly ChatDisplayMessage[];
  transcriptHostIdsRef: { current: ReadonlyMap<string, string> };
  transcriptJump: RoomJump | null;
  transcriptFillStatus?: TranscriptHistoryStatus;
  visibleMessageCount?: number;
  anchoredSegmentActive: boolean;
  roomClient: unknown;
  cacheViewerPubkey: string;
  roomSurface: { room: { id: string } } | null;
  jumpToTranscriptMessage: (messageId: string) => void;
  loadLatestTranscriptMessages: () => void;
  loadOlderTranscriptMessages: () => void;
  revealTranscriptThrough?: (count: number) => void;
  endTranscriptJump?: () => void;
  fillTranscript?: (visibleCount: number) => void;
  liveDraftStore: { subscribeCommit(listener: () => void): () => void };
  voiceCallId: string | null;
  observeTailPinned: (pinned: boolean) => void;
  raiseSourceLandingFlash?: (messageId: string) => void;
  raiseArrivalFlash?: (messageId: string) => void;
  tailPinThreshold: number;
  externalController?: TranscriptScrollController<ChatDisplayMessage>;
  externalHandledNotificationAnchorRef?: { current: string | null };
};

export function useTranscriptNotificationJump(
  opts: SharedTranscriptScrollOptions,
  controller: TranscriptScrollController<ChatDisplayMessage>,
  handledRef: { current: string | null },
  canScrollTo: (messageId: string, index: number) => boolean,
) {
  useLayoutEffect(() => {
    if (!opts.enabled) return;
    const messageId = opts.notificationMessageId?.trim();
    if (!messageId) return;
    const key = `${opts.notificationResponseId ?? messageId}:${messageId}`;
    if (handledRef.current === key) return;
    const hostIndex = hostRowIndex(opts.transcriptMessages, opts.transcriptHostIdsRef.current, messageId);
    const needsRead =
      opts.transcriptJump?.messageId !== messageId &&
      !(hostIndex >= 0 && canScrollTo(messageId, hostIndex));
    if (
      needsRead &&
      (!opts.roomClient || !opts.cacheViewerPubkey || opts.roomSurface?.room.id !== opts.decodedId)
    ) {
      return;
    }
    handledRef.current = key;
    requestMessageJump(controller, messageId, needsRead ? opts.jumpToTranscriptMessage : null);
  }, [
    opts.enabled, opts.cacheViewerPubkey, opts.decodedId, handledRef, opts.jumpToTranscriptMessage,
    canScrollTo, opts.notificationMessageId, opts.notificationResponseId, opts.notificationTarget,
    opts.roomClient, opts.roomSurface, controller, opts.transcriptJump, opts.transcriptHostIdsRef,
    opts.transcriptMessages,
  ]);
}

export function useTranscriptLiveFollow(
  opts: SharedTranscriptScrollOptions,
  controller: TranscriptScrollController<ChatDisplayMessage>,
  followAfterLayout: boolean,
) {
  useEffect(() => {
    if (!opts.enabled) return;
    return opts.liveDraftStore.subscribeCommit(() => {
      if (!controller.isPinnedToTail()) return;
      if (followAfterLayout) controller.followAfterLayout();
      else controller.follow();
    });
  }, [opts.enabled, opts.liveDraftStore, controller, followAfterLayout]);

  useEffect(() => {
    if (opts.enabled && opts.voiceCallId && controller.enterCall()) opts.loadLatestTranscriptMessages();
  }, [opts.enabled, opts.voiceCallId, opts.loadLatestTranscriptMessages, controller]);

  const newestMessageId = opts.foldedMessages.at(-1)?.id ?? null;
  const arrivalFollow = useScrollFollowOnArrival({
    newestId: opts.enabled ? newestMessageId : null,
    isPinnedToTail: controller.isPinnedToTail(),
    isUserDragging: controller.isUserDragging(),
  });
  useLayoutEffect(() => {
    if (!opts.enabled || arrivalFollow === 'hold' || !controller.isPinnedToTail()) return;
    if (followAfterLayout) controller.followAfterLayout();
    else controller.follow();
  }, [opts.enabled, newestMessageId, controller, followAfterLayout]);
}

/**
 * Full phone scroll & landing owner hook (symmetric with `useDesktopTranscriptScroll`).
 * Owns the single phone state machine, list refs, opening landing, notification
 * jumps, live arrivals/drafts, voice call tail entry, and phone underfill.
 */
export function usePhoneTranscriptScroll(
  opts: SharedTranscriptScrollOptions & {
    transcriptHistoryStatus: TranscriptHistoryStatus;
    firstRenderRows: number;
  },
) {
  const {
    enabled, decodedId, firstUnreadMessageId, messageAnchorId, transcriptMessages,
    transcriptMessagesRef, foldedMessages, transcriptHostIdsRef, transcriptJump,
    transcriptHistoryStatus, transcriptFillStatus = 'idle', visibleMessageCount = 0,
    anchoredSegmentActive, roomClient, cacheViewerPubkey, loadOlderTranscriptMessages,
    revealTranscriptThrough, endTranscriptJump, fillTranscript, observeTailPinned,
    raiseSourceLandingFlash, raiseArrivalFlash, tailPinThreshold, firstRenderRows,
    externalController, externalHandledNotificationAnchorRef,
  } = opts;
  const flatListRef = useRef<RoomSendListRef>(null);
  const phoneContentHeightRef = useRef(0);
  const phoneScrollOffsetRef = useRef(0);
  const phoneListHeightRef = useRef(0);
  const internalHandledRef = useRef<string | null>(null);
  const handledNotificationAnchorRef = externalHandledNotificationAnchorRef ?? internalHandledRef;

  const messageJumpCanScrollTo = useCallback(
    (messageId: string, index: number) =>
      index >= transcriptMessagesRef.current.length - firstRenderRows ||
      (transcriptJump?.messageId === messageId &&
        (transcriptJump.status === 'ready' || transcriptJump.status === 'loading')),
    [firstRenderRows, transcriptJump, transcriptMessagesRef],
  );

  const latest = {
    foldedMessages, transcriptHistoryStatus, transcriptJump, messageAnchorId,
    messageJumpCanScrollTo, revealTranscriptThrough, loadOlderTranscriptMessages,
    endTranscriptJump, raiseSourceLandingFlash, raiseArrivalFlash,
  };
  const latestRef = useRef(latest);
  latestRef.current = latest;

  const [internalController] = useState<PhoneTranscriptScrollMachine>(() =>
    createPhoneTranscriptScrollMachine({
      getList: () => flatListRef.current,
      offsetRef: phoneScrollOffsetRef,
      listHeightRef: phoneListHeightRef,
      contentHeightRef: phoneContentHeightRef,
      rows: () => transcriptMessagesRef.current,
      hostIds: () => transcriptHostIdsRef.current,
      canScrollTo: (destination, index) =>
        destination.kind !== 'message' ||
        !destination.jump ||
        latestRef.current.messageJumpCanScrollTo(destination.messageId, index),
      onUnreachable: (destination) => {
        const latest = latestRef.current;
        if (destination.kind === 'firstUnread') {
          const residentIndex = boundaryRowIndex(latest.foldedMessages, destination.messageId);
          if (residentIndex >= 0) {
            const count = latest.foldedMessages.length;
            latest.revealTranscriptThrough?.(Math.min(count, count - residentIndex + 1));
          } else if (latest.transcriptHistoryStatus === 'idle') {
            latest.loadOlderTranscriptMessages();
          }
          return;
        }
        if (
          destination.jump &&
          latest.transcriptJump?.messageId === destination.messageId &&
          latest.transcriptJump.status === 'missing'
        ) {
          internalController.cancel();
        }
      },
      onScrolled: (destination) => {
        if (destination.kind === 'message' && destination.jump) latestRef.current.endTranscriptJump?.();
      },
      onLanded: (destination, rowId) => {
        const latest = latestRef.current;
        if (destination.kind === 'message' && destination.jump) latest.raiseSourceLandingFlash?.(rowId);
        if (
          destination.kind === 'firstUnread' &&
          landingFlashesArrival({
            landedBoundaryId: destination.messageId,
            messageAnchorId: latest.messageAnchorId,
          })
        ) {
          latest.raiseArrivalFlash?.(destination.messageId);
        }
      },
      onCancelled: (destination) => {
        const latest = latestRef.current;
        if (
          destination.kind === 'message' &&
          destination.jump &&
          latest.transcriptJump?.messageId === destination.messageId
        ) {
          latest.endTranscriptJump?.();
        }
      },
    }),
  );

  const controller = externalController ?? internalController;

  const { openingBoundary, landing } = useMemo(() => {
    if (!enabled) return { openingBoundary: null, landing: null as TranscriptLanding | null };
    return resolvePhoneOpeningLanding({
      decodedId,
      firstUnreadMessageId,
      messageAnchorId,
      transcriptMessages,
      hostIds: transcriptHostIdsRef.current,
    });
  }, [enabled, decodedId, firstUnreadMessageId, messageAnchorId, transcriptMessages, transcriptHostIdsRef]);

  const landingRef = useRef<TranscriptLanding | null>(landing);
  landingRef.current = landing;
  if (enabled && !externalController) internalController.opening.syncTarget(landing);

  useLayoutEffect(() => {
    if (!enabled) return;
    if (!externalHandledNotificationAnchorRef) handledNotificationAnchorRef.current = null;
    if (!externalController) internalController.reset(landingRef.current);
  }, [decodedId, enabled, externalController, internalController]);

  const anchorKey = enabled && messageAnchorId ? `${decodedId}:${messageAnchorId}` : null;
  const boundaryKey =
    enabled && openingBoundary && firstUnreadMessageId && !messageAnchorId
      ? `${decodedId}:${firstUnreadMessageId}`
      : null;

  useLayoutEffect(() => {
    if (anchorKey) controller.observeTailPinned(false);
  }, [anchorKey, controller]);

  useLayoutEffect(() => {
    if (boundaryKey && firstUnreadMessageId) {
      controller.request({ kind: 'firstUnread', messageId: firstUnreadMessageId });
    }
  }, [boundaryKey, firstUnreadMessageId, controller]);

  useTranscriptNotificationJump(opts, controller, handledNotificationAnchorRef, messageJumpCanScrollTo);
  useTranscriptLiveFollow(opts, controller, Platform.OS === 'android');

  const observePhoneTailOffset = useCallback(
    (tailDistance: number) => {
      const pinned = tailDistance <= tailPinThreshold;
      controller.observeTailPinned(pinned);
      observeTailPinned(pinned);
    },
    [controller, observeTailPinned, tailPinThreshold],
  );

  // Detached-window phone underfill: one page per measured content height.
  const detachedFillMeasuredRef = useRef(true);
  const fillShortTranscript = useCallback(() => {
    if (anchoredSegmentActive) {
      if (controller.isLanding() || !detachedFillMeasuredRef.current) return;
      detachedFillMeasuredRef.current = false;
    }
    fillTranscript?.(visibleTranscriptWindow(foldedMessages, Number.MAX_SAFE_INTEGER).length);
  }, [anchoredSegmentActive, controller, fillTranscript, foldedMessages]);

  const phoneUnderfill = usePhoneUnderfillHistory({
    enabled:
      enabled && transcriptMessages.length > 0 && Boolean(roomClient) && Boolean(cacheViewerPubkey),
    status: transcriptFillStatus,
    historyRevision: visibleMessageCount,
    threshold: tailPinThreshold,
    fill: fillShortTranscript,
  });
  const observeUnderfillContentHeight = phoneUnderfill.observeContentHeight;
  useEffect(() => {
    if (!enabled || !anchoredSegmentActive || detachedFillMeasuredRef.current) return;
    let second: number | false = false;
    const first = scheduleAnimationFrame(() => {
      second = scheduleAnimationFrame(() => {
        if (detachedFillMeasuredRef.current || phoneContentHeightRef.current <= 0) return;
        detachedFillMeasuredRef.current = true;
        observeUnderfillContentHeight(phoneContentHeightRef.current);
      });
    });
    return () => {
      if (first !== false) cancelScheduledAnimationFrame(first);
      if (second !== false) cancelScheduledAnimationFrame(second);
    };
  }, [anchoredSegmentActive, enabled, observeUnderfillContentHeight, transcriptMessages]);

  return {
    controller,
    opening: enabled && !externalController ? internalController.opening : undefined,
    landing,
    observePhoneTailOffset,
    flatListRef,
    phoneContentHeightRef,
    phoneScrollOffsetRef,
    phoneListHeightRef,
    phoneUnderfill,
    detachedFillMeasuredRef,
  };
}
