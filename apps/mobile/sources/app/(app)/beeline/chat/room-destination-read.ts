import { useEffect, useRef, useState } from 'react';
import type { RoomView } from '@beeline/api-contract/phone';
import { takePrefetchedPushRoom, unwrapSharedOpeningReadError } from '@/push/push-room-prefetch';
import { PhoneSocketError, RoomViewHttpError } from '@/sync/transport/phone-socket-error';

function isRetryableSharedReadError(error: unknown): boolean {
  if (error instanceof PhoneSocketError) return error.retryable;
  if (error instanceof RoomViewHttpError) {
    return error.status >= 500 || error.status === 429 || error.status === 408;
  }
  return true;
}

type RoomDestination = {
  readonly key: string | null;
  readonly targetMessageId?: string;
  readonly notificationResponseId?: string;
};

function createRoomDestination(
  channelId: string,
  targetMessageId?: string,
  notificationResponseId?: string,
): RoomDestination {
  const trimmed = targetMessageId?.trim() || undefined;
  return {
    key: channelId && trimmed ? `${channelId}:${notificationResponseId ?? trimmed}:${trimmed}` : null,
    targetMessageId: trimmed,
    notificationResponseId,
  };
}

export function roomViewHasMessage(
  view: RoomView | null,
  channelId: string,
  messageId: string | undefined,
): boolean {
  return Boolean(
    messageId &&
      view?.room.id === channelId &&
      view.messages.some((row) => row.id === messageId),
  );
}

/**
 * Tracks whether a Room read has settled for the current notification/link
 * destination so warm rooms refresh before resolving an exact-message jump
 * instead of relying on stale session readiness from an earlier visit.
 */
function createDestinationReadCoordinator({
  channelId,
  onSettled,
}: {
  channelId: string;
  onSettled(key: string): void;
}) {
  let inFlightKey: string | null = null;
  let pendingKey: string | null = null;
  let settledKey: string | null = null;

  const markSettled = (key: string, cancelled: boolean) => {
    settledKey = key;
    if (!cancelled) onSettled(key);
  };

  return {
    beginRead(destination: RoomDestination, opening: boolean) {
      const startedKey = destination.key;
      const forUnsettled = Boolean(startedKey && startedKey !== settledKey);
      inFlightKey = startedKey;
      if (pendingKey === startedKey) pendingKey = null;
      const activeTarget = destination.targetMessageId;
      const warmPrefetch =
        !opening && forUnsettled && destination.notificationResponseId
          ? takePrefetchedPushRoom(destination.notificationResponseId, channelId)
          : null;
      return { startedKey, activeTarget, warmPrefetch };
    },

    finishRead(startedKey: string | null, cancelled: boolean) {
      if (startedKey) markSettled(startedKey, cancelled);
      inFlightKey = null;
    },

    consumePending({
      latest,
      currentView,
      isCurrentVisit,
      cancelled,
      triggerRead,
    }: {
      latest: RoomDestination;
      currentView: RoomView | null;
      isCurrentVisit(): boolean;
      cancelled: boolean;
      triggerRead(): void;
    }): boolean {
      if (!pendingKey) return false;
      const nextKey = pendingKey;
      pendingKey = null;
      if (latest.key !== nextKey || !latest.targetMessageId) return false;
      if (roomViewHasMessage(currentView, channelId, latest.targetMessageId)) {
        markSettled(nextKey, cancelled);
        return false;
      }
      if (isCurrentVisit()) {
        triggerRead();
        return true;
      }
      markSettled(nextKey, cancelled);
      return false;
    },

    request({
      key,
      targetId,
      isCurrentVisit,
      cancelled,
      hasAuthoritativeRead,
      currentView,
      hasInFlightRead,
      triggerRead,
    }: {
      key: string;
      targetId: string;
      isCurrentVisit(): boolean;
      cancelled: boolean;
      hasAuthoritativeRead: boolean;
      currentView: RoomView | null;
      hasInFlightRead: boolean;
      triggerRead(): void;
    }) {
      if (!isCurrentVisit()) {
        if (!cancelled) onSettled(key);
        return;
      }
      if (settledKey === key) return;
      if (hasAuthoritativeRead && roomViewHasMessage(currentView, channelId, targetId)) {
        markSettled(key, cancelled);
        return;
      }
      if (hasInFlightRead) {
        if (inFlightKey !== key) pendingKey = key;
        return;
      }
      triggerRead();
    },
  };
}

export function useRoomDestinationReadState(
  channelId: string,
  sessionActivated: boolean,
  destination: { targetMessageId?: string; notificationResponseId?: string },
) {
  const current = createRoomDestination(channelId, destination.targetMessageId, destination.notificationResponseId);
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const latestRef = useRef<RoomDestination>(current);
  latestRef.current = current;
  const requestRef = useRef<((key: string, targetId: string) => void) | null>(null);

  useEffect(() => {
    if (!channelId || !sessionActivated || !current.key || !current.targetMessageId) return;
    requestRef.current?.(current.key, current.targetMessageId);
  }, [channelId, sessionActivated, current.key, current.targetMessageId]);

  return {
    latestRef,
    requestRef,
    reset: () => setSettledKey(null),
    settleCurrent: () => { if (latestRef.current.key) setSettledKey(latestRef.current.key); },
    bind(options: {
      isCurrentVisit(): boolean;
      isCancelled(): boolean;
      hasAuthoritativeRead(): boolean;
      currentView(): RoomView | null;
      hasInFlightRead(): boolean;
      triggerRead(): void;
    }) {
      const coordinator = createDestinationReadCoordinator({ channelId, onSettled: setSettledKey });
      requestRef.current = (key: string, targetId: string) => {
        coordinator.request({
          key,
          targetId,
          isCurrentVisit: options.isCurrentVisit,
          cancelled: options.isCancelled(),
          hasAuthoritativeRead: options.hasAuthoritativeRead(),
          currentView: options.currentView(),
          hasInFlightRead: options.hasInFlightRead(),
          triggerRead: options.triggerRead,
        });
      };
      return {
        beginRead: (opening: boolean) => coordinator.beginRead(latestRef.current, opening),
        async readForDestination<
          T extends { view: RoomView; readStamp: number; freshNetworkRead?: boolean },
        >({
          startedKey,
          activeTarget,
          initial,
          fetchFresh,
        }: {
          startedKey: string | null;
          activeTarget: string | undefined;
          initial: () => Promise<T>;
          fetchFresh: () => Promise<T>;
        }): Promise<T> {
          const canRetryForCurrent = () =>
            Boolean(options.isCurrentVisit() && activeTarget && latestRef.current.key === startedKey);
          let next = initial;
          for (;;) {
            try {
              const result = await next();
              if (
                canRetryForCurrent() &&
                result.freshNetworkRead !== true &&
                !roomViewHasMessage(result.view, channelId, activeTarget)
              ) {
                next = fetchFresh;
                continue;
              }
              return result;
            } catch (thrown) {
              const { shared, error } = unwrapSharedOpeningReadError(thrown);
              if (shared && canRetryForCurrent() && isRetryableSharedReadError(error)) {
                next = fetchFresh;
                continue;
              }
              throw error;
            }
          }
        },
        finishRead: (startedKey: string | null) => coordinator.finishRead(startedKey, options.isCancelled()),
        consumePending: () => coordinator.consumePending({
          latest: latestRef.current,
          currentView: options.currentView(),
          isCurrentVisit: options.isCurrentVisit,
          cancelled: options.isCancelled(),
          triggerRead: options.triggerRead,
        }),
        dispose: () => { requestRef.current = null; },
      };
    },
    destinationReadSettled: current.key === null ? undefined : settledKey === current.key,
  };
}
