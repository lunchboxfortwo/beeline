import { useCallback, useMemo, useRef, useState } from 'react';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import type { RoomPages } from '@/buzz/room-query';
import { fetchOlderRoomPage, isRefusal, StaleRoomReadError } from '@/buzz/room-read';

export type TranscriptHistoryStatus = 'idle' | 'loading' | 'error' | 'complete';

/**
 * Older history for the open Room through the query's `fetchNextPage`. The
 * query's merge keeps live frames written during the fetch and drops a page
 * whose cursor the pages no longer end at.
 */
export function useRoomOlderPages(
  scope: string | null,
  roomId: string,
  query: UseInfiniteQueryResult<RoomPages, Error>,
  data: RoomPages | undefined,
  rows: readonly RoomViewMessage[],
  currentVisit: () => number,
  onRefused: (visit: number, error: unknown) => void,
) {
  const { fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError } = query;
  // One older page per request, also while it waits behind a gap read:
  // repeated scroll events in that time join it instead of queueing more.
  const pendingRef = useRef<{ room: string; visit: number } | null>(null);
  const [queued, setQueued] = useState(false);
  const requestOlder = useCallback((retry: boolean) => {
    if (!scope || !data || !hasNextPage || isFetchingNextPage || (isFetchNextPageError && !retry)) return;
    const visit = currentVisit();
    const pending = pendingRef.current;
    if (pending && pending.room === roomId && pending.visit === visit) return;
    const marker = { room: roomId, visit };
    pendingRef.current = marker;
    setQueued(true);
    void fetchOlderRoomPage(scope, roomId, fetchNextPage).finally(() => {
      if (pendingRef.current !== marker) return;
      pendingRef.current = null;
      setQueued(false);
    }).then((result) => {
      // The read already purged a refused Room; only the visit that asked ends.
      if (result.isFetchNextPageError && isRefusal(result.error)) onRefused(visit, result.error);
    }, (error) => {
      if (!(error instanceof StaleRoomReadError)) throw error;
    });
  }, [currentVisit, data, fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError, onRefused, roomId, scope]);
  const loadOlder = useCallback(() => requestOlder(false), [requestOlder]);
  const retryOlder = useCallback(() => requestOlder(true), [requestOlder]);
  const status: TranscriptHistoryStatus = isFetchingNextPage || queued ? 'loading' : isFetchNextPageError ? 'error'
    : data && data.pages.length > 1 && !hasNextPage ? 'complete' : 'idle';
  return useMemo(() => ({ rows, status, loadOlder, retryOlder }), [rows, status, loadOlder, retryOlder]);
}
