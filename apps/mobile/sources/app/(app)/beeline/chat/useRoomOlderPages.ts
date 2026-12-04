import { useCallback, useMemo } from 'react';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import type { RoomPages } from '@/buzz/room-query';
import { isRefusal } from '@/buzz/room-read';

export type TranscriptHistoryStatus = 'idle' | 'loading' | 'error' | 'complete';

/**
 * Older history for the open Room through the query's `fetchNextPage`. The
 * query's merge keeps live frames written during the fetch and drops a page
 * whose cursor the pages no longer end at.
 */
export function useRoomOlderPages(
  query: UseInfiniteQueryResult<RoomPages, Error>,
  data: RoomPages | undefined,
  rows: readonly RoomViewMessage[],
  currentVisit: () => number,
  onRefused: (visit: number, error: unknown) => void,
) {
  const { fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError } = query;
  const requestOlder = useCallback((retry: boolean) => {
    if (!data || !hasNextPage || isFetchingNextPage || (isFetchNextPageError && !retry)) return;
    const visit = currentVisit();
    void fetchNextPage().then((result) => {
      // The read already purged a refused Room; only the visit that asked ends.
      if (result.isFetchNextPageError && isRefusal(result.error)) onRefused(visit, result.error);
    });
  }, [currentVisit, data, fetchNextPage, hasNextPage, isFetchingNextPage, isFetchNextPageError, onRefused]);
  const loadOlder = useCallback(() => requestOlder(false), [requestOlder]);
  const retryOlder = useCallback(() => requestOlder(true), [requestOlder]);
  const status: TranscriptHistoryStatus = isFetchingNextPage ? 'loading' : isFetchNextPageError ? 'error'
    : data && data.pages.length > 1 && !hasNextPage ? 'complete' : 'idle';
  return useMemo(() => ({ rows, status, loadOlder, retryOlder }), [rows, status, loadOlder, retryOlder]);
}
