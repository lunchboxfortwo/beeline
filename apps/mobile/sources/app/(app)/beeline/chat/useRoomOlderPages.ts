import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { appendOlderPage, olderRoomCursor, roomQueryClient, roomQueryKey, type RoomPages } from '@/buzz/room-query';
import { StaleRoomReadError, readOlderRoomPage } from '@/buzz/room-read';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';

export type TranscriptHistoryStatus = 'idle' | 'loading' | 'error' | 'complete';

/**
 * Older history for the open Room. A page is appended with `setQueryData` when
 * it arrives, so a live message written meanwhile is kept (`fetchNextPage`
 * would write back the pages it started with).
 */
export function useRoomOlderPages(scope: string | null, channelId: string, data: RoomPages | undefined,
  rows: readonly RoomViewMessage[], onRefused: (error: unknown) => void) {
  const [request, setRequest] = useState<'idle' | 'loading' | 'error'>('idle');
  const loadingRef = useRef(false);
  useEffect(() => { setRequest('idle'); }, [channelId, scope]);
  const requestOlder = useCallback((retry: boolean) => {
    if (!scope || loadingRef.current || (request === 'error' && !retry)) return;
    const key = roomQueryKey(scope, channelId);
    const before = olderRoomCursor(roomQueryClient.getQueryData<RoomPages>(key));
    if (!before) return;
    loadingRef.current = true;
    setRequest('loading');
    void readOlderRoomPage(scope, channelId, before).then((page) => {
      // Dropped when a fresh tail replaced the pages this cursor continued.
      roomQueryClient.setQueryData<RoomPages>(key, (held) => appendOlderPage(held, page, before));
      setRequest('idle');
    }, (error) => {
      // The read already purged a refused Room; the visit ends with it.
      if (error instanceof RoomViewHttpError && [401, 403, 404].includes(error.status)) onRefused(error);
      setRequest(error instanceof StaleRoomReadError ? 'idle' : 'error');
    }).finally(() => { loadingRef.current = false; });
  }, [channelId, onRefused, request, scope]);
  const loadOlder = useCallback(() => requestOlder(false), [requestOlder]);
  const retryOlder = useCallback(() => requestOlder(true), [requestOlder]);
  const status: TranscriptHistoryStatus = request !== 'idle' ? request
    : data && data.pages.length > 1 && !olderRoomCursor(data) ? 'complete' : 'idle';
  return useMemo(() => ({ rows, status, loadOlder, retryOlder }), [rows, status, loadOlder, retryOlder]);
}
