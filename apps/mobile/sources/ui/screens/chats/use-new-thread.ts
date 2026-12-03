import { useCallback, useRef } from 'react';
import { router } from 'expo-router';
import { pendingCornerHref, intentionalRoomHref } from '@/buzz/corner-navigation';
import { cornerOpenTappedAgain } from '@/buzz/corner-open-status';
import { stageCornerComposerDraft } from '@/buzz/message-corner-forward';
import type { CornerOpenAttempt } from '@/buzz/open-random-corner';
import { openRoomListCorner } from '@/buzz/room-list-new-corner';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import type { MonolithRigTransport } from '@/sync/transport';

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value) && typeof (value as Promise<T>).then === 'function';
}

/**
 * New thread action: transitions immediately into an interactive pending thread
 * shell keyed by `attemptId` while `createHumanCorner` completes in flight,
 * binds the authoritative `cornerId` in place on resolution, and rolls back
 * with route ownership guarding and draft preservation on terminal failure.
 */
export function useNewThread(
  transport: () => MonolithRigTransport | null | undefined | Promise<MonolithRigTransport | null | undefined>,
) {
  const resolve = useRef(transport);
  resolve.current = transport;
  const opening = useRef(false);
  const open = useCallback(async (roomId: string, attempt?: CornerOpenAttempt): Promise<void> => {
    if (opening.current) return cornerOpenTappedAgain();
    opening.current = true;
    try {
      const maybeClient = resolve.current();
      const client = isPromiseLike(maybeClient) ? await maybeClient : maybeClient;
      await openRoomListCorner({
        roomId,
        attempt,
        createCorner: client
          ? (id, title, cornerId) => client.createHumanCorner(id, title, undefined, true, cornerId)
          : null,
        openPendingCorner: (attemptId, title) =>
          router.push(pendingCornerHref(attemptId, roomId, title)),
        bindCorner: (_attemptId, cornerId) => {
          prefetchRoomOpen(cornerId);
        },
        restoreDraft: (draft) => {
          if (draft) stageCornerComposerDraft(roomId, draft);
        },
        rollbackCorner: () => {
          if (router.canGoBack()) router.back();
          else router.replace(intentionalRoomHref(roomId));
        },
        retry: (failed) => void open(roomId, failed),
      });
    } finally {
      opening.current = false;
    }
  }, []);
  return open;
}
