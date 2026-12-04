import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { appendOlderPage, roomQueryClient, roomQueryKey, type RoomPages } from '@/buzz/room-query';
import { StaleRoomReadError, nextRoomCursor, readOlderRoomPage } from '@/buzz/room-read';

export type TranscriptHistoryStatus = 'idle' | 'loading' | 'error' | 'complete';

function olderCursor(data: RoomPages | undefined) {
  const last = data ? data.pages.length - 1 : -1;
  return data && last >= 0 ? nextRoomCursor(data.pages[last]!, data.pageParams[last] ?? null) : undefined;
}

/**
 * Older history for the open Room. A page is appended with `setQueryData` when
 * it arrives, so a live message written meanwhile is kept (`fetchNextPage`
 * would write back the pages it started with).
 */
export function useRoomOlderPages(scope: string | null, channelId: string, data: RoomPages | undefined,
  rows: readonly RoomViewMessage[]) {
  const [request, setRequest] = useState<'idle' | 'loading' | 'error'>('idle');
  const loadingRef = useRef(false);
  useEffect(() => { setRequest('idle'); }, [channelId, scope]);
  const requestOlder = useCallback((retry: boolean) => {
    if (!scope || loadingRef.current || (request === 'error' && !retry)) return;
    const key = roomQueryKey(scope, channelId);
    const before = olderCursor(roomQueryClient.getQueryData<RoomPages>(key));
    if (!before) return;
    loadingRef.current = true;
    setRequest('loading');
    void readOlderRoomPage(scope, channelId, before).then((page) => {
      roomQueryClient.setQueryData<RoomPages>(key, (held) => appendOlderPage(held, page, before));
      setRequest('idle');
    }, (error) => {
      setRequest(error instanceof StaleRoomReadError ? 'idle' : 'error');
    }).finally(() => { loadingRef.current = false; });
  }, [channelId, request, scope]);
  const loadOlder = useCallback(() => requestOlder(false), [requestOlder]);
  const retryOlder = useCallback(() => requestOlder(true), [requestOlder]);
  const status: TranscriptHistoryStatus = request !== 'idle' ? request
    : data && data.pages.length > 1 && !olderCursor(data) ? 'complete' : 'idle';
  return useMemo(() => ({ rows, status, loadOlder, retryOlder }), [rows, status, loadOlder, retryOlder]);
}
