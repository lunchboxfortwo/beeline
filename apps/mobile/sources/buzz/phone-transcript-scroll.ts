import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import {
  createTranscriptScrollController,
  phoneTranscriptList,
  type TranscriptRowDestination,
  type TranscriptScrollController,
  type TranscriptScrollDestination,
  type TranscriptScrollRow,
} from './transcript-scroll-controller';
import { useScrollFollowOnArrival } from './room-scroll-follow';
import { boundaryRowIndex } from './room-new-message-boundary';
import { hostRowIndex, type TranscriptHistoryStatus } from './room-message-store';
import { usePhoneUnderfillHistory } from './phone-underfill-history';
import { visibleTranscriptWindow } from './transcript-presentation';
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
  canScrollTo?: (destination: TranscriptRowDestination, index: number) => boolean;
  onInterruptedJump?: () => void;
  onLanded: (destination: TranscriptRowDestination, rowId: string) => void;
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
    onLanded: options.onLanded,
    onCancelled: (destination, reason) => {
      if (reason === 'drag' && destination.kind === 'message' && destination.jump) options.onInterruptedJump?.();
    },
    holdsLanding: (destination) =>
      destination.kind === 'firstUnread' || (destination.kind === 'message' && destination.jump),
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
  messageAnchorId: string;
  notificationMessageId?: string;
  notificationResponseId?: string;
  notificationTarget?: string;
  transcriptMessages: readonly ChatDisplayMessage[];
  transcriptMessagesRef: { current: readonly ChatDisplayMessage[] };
  foldedMessages: readonly ChatDisplayMessage[];
  transcriptHostIdsRef: { current: ReadonlyMap<string, string> };
  transcriptFillStatus?: TranscriptHistoryStatus;
  visibleMessageCount?: number;
  roomClient: unknown;
  hydrationFailed?: boolean;
  cacheViewerPubkey: string;
  roomSurface: { room: { id: string } } | null;
  jumpToTranscriptMessage: (messageId: string) => void;
  loadLatestTranscriptMessages: () => void;
  loadOlderTranscriptMessages: () => void;
  finishTargetJump?: () => void;
  endTranscriptJump?: () => void;
  fillTranscript?: (visibleCount: number) => void;
  liveDraftStore: { subscribeCommit(listener: () => void): () => void };
  voiceCallId: string | null;
  observeTailPinned: (pinned: boolean, caughtUp: boolean) => void;
  raiseSourceLandingFlash?: (messageId: string) => void;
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
    const messageId = (opts.notificationMessageId ?? opts.notificationTarget)?.trim();
    if (!messageId) return;
    const key = `${opts.notificationResponseId ?? messageId}:${messageId}`;
    if (handledRef.current === key) return;
    if (!opts.cacheViewerPubkey || opts.roomSurface?.room.id !== opts.decodedId) return;
    const index = hostRowIndex(opts.transcriptMessages, opts.transcriptHostIdsRef.current, messageId);
    if (index < 0 && !opts.roomClient && !opts.hydrationFailed) return;
    handledRef.current = key;
    controller.cancel();
    opts.endTranscriptJump?.();
    if (index >= 0) controller.request({ kind: 'message', messageId: opts.transcriptMessages[index]!.id, align: 'top', jump: true });
    else opts.jumpToTranscriptMessage(messageId);
  }, [
    opts.enabled, opts.cacheViewerPubkey, opts.decodedId, handledRef, opts.jumpToTranscriptMessage,
    opts.notificationMessageId, opts.notificationTarget, opts.notificationResponseId, opts.endTranscriptJump,
    opts.roomSurface, opts.roomClient, opts.hydrationFailed, controller, opts.transcriptHostIdsRef, opts.transcriptMessages,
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
  opts: SharedTranscriptScrollOptions,
) {
  const {
    enabled, decodedId, messageAnchorId, transcriptMessages,
    transcriptMessagesRef, foldedMessages, transcriptHostIdsRef,
    transcriptFillStatus = 'idle', visibleMessageCount = 0,
    roomClient, cacheViewerPubkey,
    fillTranscript, observeTailPinned,
    raiseSourceLandingFlash, tailPinThreshold,
    externalController, externalHandledNotificationAnchorRef,
  } = opts;
  const flatListRef = useRef<RoomSendListRef>(null);
  const phoneContentHeightRef = useRef(0);
  const phoneScrollOffsetRef = useRef(0);
  const phoneListHeightRef = useRef(0);
  const internalHandledRef = useRef<string | null>(null);
  const handledNotificationAnchorRef = externalHandledNotificationAnchorRef ?? internalHandledRef;

  const finishTargetRef = useRef(opts.finishTargetJump);
  finishTargetRef.current = opts.finishTargetJump;
  const flashRef = useRef(raiseSourceLandingFlash);
  flashRef.current = raiseSourceLandingFlash;

  const [internalController] = useState<PhoneTranscriptScrollMachine>(() =>
    createPhoneTranscriptScrollMachine({
      getList: () => flatListRef.current,
      offsetRef: phoneScrollOffsetRef,
      listHeightRef: phoneListHeightRef,
      contentHeightRef: phoneContentHeightRef,
      rows: () => transcriptMessagesRef.current,
      hostIds: () => transcriptHostIdsRef.current,
      onInterruptedJump: () => finishTargetRef.current?.(),
      onLanded: (destination, rowId) => {
        if (destination.kind === 'message' && destination.jump) flashRef.current?.(rowId);
      },
    }),
  );

  const controller = externalController ?? internalController;

  const landing = useMemo<TranscriptLanding | null>(() => {
    if (!enabled) return null;
    if (!messageAnchorId) return { kind: 'tail' };
    const index = hostRowIndex(transcriptMessages, transcriptHostIdsRef.current, messageAnchorId);
    if (index >= 0) return { kind: 'message', id: transcriptMessages[index]!.id };
    return opts.roomSurface?.room.id === decodedId ? { kind: 'tail' } : null;
  }, [enabled, decodedId, opts.roomSurface?.room.id, messageAnchorId, transcriptMessages, transcriptHostIdsRef]);

  const landingRef = useRef<TranscriptLanding | null>(landing);
  landingRef.current = landing;
  if (enabled && !externalController) internalController.opening.syncTarget(landing);

  useLayoutEffect(() => {
    if (!enabled) return;
    if (!externalHandledNotificationAnchorRef) handledNotificationAnchorRef.current = null;
    if (!externalController) internalController.reset(landingRef.current);
  }, [decodedId, enabled, externalController, internalController]);

  useTranscriptNotificationJump(opts, controller, handledNotificationAnchorRef);
  useTranscriptLiveFollow(opts, controller, Platform.OS === 'android');

  const observePhoneTailOffset = useCallback(
    (tailDistance: number) => {
      const pinned = tailDistance <= tailPinThreshold;
      const caughtUp = controller.observeTailPinned(pinned);
      observeTailPinned(pinned, caughtUp);
    },
    [controller, observeTailPinned, tailPinThreshold],
  );

  const fillShortTranscript = useCallback(() => {
    fillTranscript?.(visibleTranscriptWindow(foldedMessages, Number.MAX_SAFE_INTEGER).length);
  }, [fillTranscript, foldedMessages]);

  const phoneUnderfill = usePhoneUnderfillHistory({
    enabled:
      enabled && transcriptMessages.length > 0 && Boolean(roomClient) && Boolean(cacheViewerPubkey),
    status: transcriptFillStatus,
    historyRevision: visibleMessageCount,
    threshold: tailPinThreshold,
    fill: fillShortTranscript,
  });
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
  };
}
