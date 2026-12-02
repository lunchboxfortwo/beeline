import { nextSurfaceStamp } from './surface-clock';
import { sharedChatLinkStore } from './chat-link-store';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import equal from 'fast-deep-equal';
import type { RoomHistoryView, RoomViewMessage } from '@beeline/api-contract/phone';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import { anchorCornerMarkers } from '@/buzz/corner-markers';
import { foldPrLifecycleRuns } from '@/buzz/pr-lifecycle';
import { foldPillRuns, isHiddenSystemLine } from '@/buzz/transcript-pills';
import {
  advanceRoomHistoryCursor,
  displacedTailRows,
  retainRoomHistoryCursor,
  type RoomHistoryCursor,
  type RoomHistoryCursorState,
} from '@/buzz/room-history-pagination';
import { messageBoundaryIds } from '@/buzz/room-new-message-boundary';
import { foldSettledActivityRuns, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import {
  createTranscriptPositions,
} from '@/buzz/transcript-positions';
import { rendersTranscriptRow } from '@/buzz/transcript-presentation';

function mergeSortedRows(
  current: readonly RoomViewMessage[],
  incoming: readonly RoomViewMessage[],
): readonly RoomViewMessage[] {
  const merged = new Map<string, RoomViewMessage>();
  for (const message of [...current, ...incoming]) merged.set(message.id, message);
  return [...merged.values()].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
  );
}

export type TranscriptHistoryStatus = 'idle' | 'loading' | 'error' | 'complete';

export type RoomJump = {
  readonly roomId: string;
  readonly messageId: string;
  readonly status: 'loading' | 'ready' | 'missing' | 'denied' | 'offline';
  readonly messages?: readonly RoomViewMessage[];
};

const PAGE_SIZE = 30;

function useCurrentState<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const ref = useRef(initial);
  const update = useCallback((next: T) => { ref.current = next; setValue(next); }, []);
  return [value, ref, update] as const;
}

type RoomHistoryClient = {
  history(roomId: string, before?: RoomHistoryCursor): Promise<RoomHistoryView>;
  historyAround?(roomId: string, messageId: string): Promise<RoomHistoryView>;
};

export function useRoomMessageStore({
  roomId,
  tailMessages,
  roomClient,
  enabled,
  initialVisibleCount,
}: {
  roomId: string;
  tailMessages: readonly RoomViewMessage[] | undefined;
  roomClient: RoomHistoryClient | null;
  enabled: boolean;
  initialVisibleCount: number;
}) {
  const [olderRows, setOlderRows] = useState<readonly RoomViewMessage[]>([]);
  const olderRowsRef = useRef(olderRows);
  const [jump, setJump] = useState<RoomJump | null>(null);
  const contextRequest = useRef(0);
  const [visibleMessageCount, setVisibleMessageCount] = useState(initialVisibleCount);
  const [status, statusRef, updateStatus] = useCurrentState<TranscriptHistoryStatus>('idle');
  const cursorRef = useRef<RoomHistoryCursorState | null>(null);
  const loadingRef = useRef(false);
  // A screen-fill page added no rows. Fill stops until the window changes or
  // a page adds rows, so a short Room cannot loop on an empty page.
  const fillStalledRef = useRef(false);
  const visibleCountRef = useRef(initialVisibleCount);
  const requestVersionRef = useRef(0);
  const previousRoomIdRef = useRef(roomId);
  const completedTailIdRef = useRef<string | null>(null);
  const previousTailRef = useRef<{ roomId: string; rows: readonly RoomViewMessage[] } | null>(null);
  const tailRef = useRef(tailMessages);
  tailRef.current = tailMessages;
  const clientRef = useRef(roomClient);
  clientRef.current = roomClient;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const initialVisibleCountRef = useRef(initialVisibleCount);
  initialVisibleCountRef.current = initialVisibleCount;
  // The thread header observes reader travel without rendering the room on every scroll.
  const [positions] = useState(createTranscriptPositions);

  const setOlder = useCallback(
    (
      next:
        | readonly RoomViewMessage[]
        | ((current: readonly RoomViewMessage[]) => readonly RoomViewMessage[]),
    ) => {
      olderRowsRef.current = typeof next === 'function' ? next(olderRowsRef.current) : next;
      setOlderRows(olderRowsRef.current);
    },
    [],
  );
  const reveal = useCallback((count: number) => {
    visibleCountRef.current = Math.max(visibleCountRef.current, count);
    setVisibleMessageCount(visibleCountRef.current);
  }, []);
  const compactVisibleCount = useCallback((target: number) => {
    const next = Math.max(0, target);
    if (visibleCountRef.current <= next) return;
    visibleCountRef.current = next;
    setVisibleMessageCount(next);
  }, []);

  const previousTail = previousTailRef.current;
  if (tailMessages) previousTailRef.current = { roomId, rows: tailMessages };
  if (tailMessages && previousTail?.roomId === roomId && previousTail.rows !== tailMessages) {
    // The phone paints a cached tail, then a fresh one (and live reads keep
    // replacing it). The rows a replaced tail held must stay reachable.
    const displaced = displacedTailRows(previousTail.rows, tailMessages);
    if (displaced === null) {
      // Nothing joins the two tails: page from the fresh tail, not the old one.
      requestVersionRef.current += 1;
      loadingRef.current = false;
      cursorRef.current = null;
      completedTailIdRef.current = null;
      statusRef.current = 'idle';
      setOlder([]);
    } else if (displaced.length) {
      setOlder((current) => mergeSortedRows(current, displaced));
      visibleCountRef.current += displaced.length;
      setVisibleMessageCount(visibleCountRef.current);
    }
  }
  cursorRef.current = retainRoomHistoryCursor(cursorRef.current, roomId, tailMessages);
  if (
    statusRef.current === 'complete' &&
    completedTailIdRef.current !== (tailMessages?.[0]?.id ?? null)
  ) {
    cursorRef.current = retainRoomHistoryCursor(null, roomId, tailMessages);
    statusRef.current = 'idle';
  }
  useEffect(() => {
    if (status === 'complete' && statusRef.current === 'idle') updateStatus('idle');
  }, [status, tailMessages, updateStatus]);

  const closeContext = useCallback(() => {
    contextRequest.current++;
    setJump(null);
  }, []);
  useLayoutEffect(() => () => { contextRequest.current++; }, [roomId]);

  const jumpTo = useCallback(async (messageId: string) => {
    const request = ++contextRequest.current;
    const target = { roomId, messageId };
    const client = clientRef.current;
    if (!client?.historyAround) {
      setJump({ ...target, status: 'offline' });
      return;
    }
    setJump({ ...target, status: 'loading' });
    const stamp = nextSurfaceStamp();
    try {
      const page = await client.historyAround(roomId, messageId);
      if (request !== contextRequest.current) return;
      if (page.chatLinks) sharedChatLinkStore().seed(roomId, page.chatLinks, stamp);
      setJump(page.messages.some(row => row.id === messageId)
        ? { ...target, status: 'ready', messages: page.messages }
        : { ...target, status: 'missing' });
    } catch (error) {
      if (request !== contextRequest.current) return;
      const code = error instanceof RoomViewHttpError ? error.status : undefined;
      // An authorized around read returns an empty page for an absent row.
      // The server conceals inaccessible rooms behind a not-found response.
      const status = code === 403 || code === 401 || code === 404 ? 'denied'
        : code === 400 ? 'missing' : 'offline';
      setJump({ ...target, status });
    }
  }, [roomId]);

  const clear = useCallback(
    () => {
      requestVersionRef.current += 1;
      cursorRef.current = null;
      completedTailIdRef.current = null;
      loadingRef.current = false;
      fillStalledRef.current = false;
      visibleCountRef.current = initialVisibleCountRef.current;
      setOlder([]);
      setVisibleMessageCount(initialVisibleCountRef.current);
      updateStatus('idle');
    },
    [setOlder, updateStatus],
  );

  useLayoutEffect(() => {
    if (previousRoomIdRef.current === roomId) return;
    previousRoomIdRef.current = roomId;
    clear();
    closeContext();
    positions.reset();
  }, [roomId, clear, closeContext, positions]);

  useEffect(() => {
    visibleCountRef.current = Math.max(visibleCountRef.current, initialVisibleCount);
    setVisibleMessageCount((count) => Math.max(count, initialVisibleCount));
  }, [initialVisibleCount]);

  const requestOlderAttached = useCallback(
    (residentRowCount: number, retry: boolean, fill = false) => {
      if (
        loadingRef.current ||
        statusRef.current === 'complete' ||
        (statusRef.current === 'error' && !retry)
      )
        return;
      if (visibleCountRef.current < residentRowCount) {
        const next = Math.min(residentRowCount, visibleCountRef.current + PAGE_SIZE);
        visibleCountRef.current = next;
        setVisibleMessageCount(next);
        return;
      }

      if (fill && fillStalledRef.current) return;
      const cursor = cursorRef.current;
      const client = clientRef.current;
      if (!client || !enabledRef.current) return;

      const requestedRoomId = previousRoomIdRef.current;
      const requestVersion = ++requestVersionRef.current;
      loadingRef.current = true;
      updateStatus('loading');
      const readStamp = nextSurfaceStamp();
      void client
        .history(requestedRoomId, cursor?.before ?? undefined)
        .then((page) => {
          if (
            requestVersionRef.current !== requestVersion ||
            previousRoomIdRef.current !== requestedRoomId
          )
            return;
          const tail = tailRef.current;
          if (page.chatLinks) sharedChatLinkStore().seed(requestedRoomId, page.chatLinks, readStamp);
          cursorRef.current = advanceRoomHistoryCursor(requestedRoomId, page);
          const tailIds = new Set(tail?.map((message) => message.id) ?? []);
          const fresh = page.messages.filter((message) => !tailIds.has(message.id));
          fillStalledRef.current = fresh.length === 0;
          if (fresh.length > 0) {
            setOlder((current) => mergeSortedRows(current, fresh));
            visibleCountRef.current += fresh.length;
            setVisibleMessageCount(visibleCountRef.current);
          }
          if (page.nextBefore) {
            completedTailIdRef.current = null;
            updateStatus('idle');
          } else {
            completedTailIdRef.current = tail?.[0]?.id ?? null;
            updateStatus('complete');
          }
        })
        .catch(() => {
          if (
            requestVersionRef.current === requestVersion &&
            previousRoomIdRef.current === requestedRoomId
          )
            updateStatus('error');
        })
        .finally(() => {
          if (requestVersionRef.current === requestVersion) loadingRef.current = false;
        });
    },
    [setOlder, updateStatus],
  );

  const loadOlder = useCallback((count: number) => requestOlderAttached(count, false), [requestOlderAttached]);
  const retryOlder = useCallback((count: number) => requestOlderAttached(count, true), [requestOlderAttached]);
  const fill = useCallback((count: number) => requestOlderAttached(count, false, true), [requestOlderAttached]);

  return {
    rows: olderRows,
    positions,
    jump: jump?.roomId === roomId ? jump : null,
    visibleMessageCount,
    status: statusRef.current,
    fillStatus: statusRef.current,
    loadLatest: closeContext,
    loadOlder,
    retryOlder,
    fill,
    jumpTo,
    endJump: closeContext,
    revealThrough: reveal,
    compactVisibleCount,
    reset: clear,
  };
}

/**
 * The transcript's folds, applied once: corner markers and relay reports move
 * under their anchors, settled activity runs, lifecycle runs and pill runs
 * collapse into one row. `hostIds` maps every message id to the id of the row that shows
 * it, including ids a fold removed, so a lookup never misses a folded target.
 */
export function foldTranscriptRows(
  messages: readonly ChatDisplayMessage[],
): { rows: ChatDisplayMessage[]; hostIds: ReadonlyMap<string, string> } {
  const anchored = anchorCornerMarkers(messages.filter(message => !isHiddenSystemLine(message)));
  const rows = foldPillRuns(foldPrLifecycleRuns(foldSettledActivityRuns(anchored)));
  const hostIds = new Map<string, string>();
  for (const row of rows) {
    if (!rendersTranscriptRow(row)) continue;
    for (const id of messageBoundaryIds(row)) hostIds.set(id, row.id);
    hostIds.set(row.id, row.id);
    if (row.relayId) hostIds.set(row.relayId, row.id);
  }
  // A fold that merges rows without recording their ids (a settled activity
  // run) moves them into an earlier row. Each such id belongs to the nearest
  // shown row before it.
  let previousHost: string | undefined;
  for (const message of messages) {
    if (isHiddenSystemLine(message)) continue;
    const host = hostIds.get(message.id);
    if (host) previousHost = host;
    else if (previousHost) hostIds.set(message.id, previousHost);
    if (previousHost && message.relayId) hostIds.set(message.relayId, previousHost);
  }
  return { rows, hostIds };
}

/** Reuse folded rows across changes to the live tail and older pages. */
export function createTranscriptRowFolder() {
  let previous: ChatDisplayMessage[] = [];
  const byId = new Map<string, ChatDisplayMessage>();
  return (messages: readonly ChatDisplayMessage[]) => {
    const folded = foldTranscriptRows(messages);
    const rows = folded.rows.map(row => {
      const held = byId.get(row.id);
      return held && equal(held, row) ? held : row;
    });
    for (const row of rows) {
      byId.delete(row.id);
      byId.set(row.id, row);
    }
    while (byId.size > Math.max(rows.length * 2, 1)) {
      byId.delete(byId.keys().next().value!);
    }
    if (rows.length !== previous.length || rows.some((row, index) => row !== previous[index]))
      previous = rows;
    return { rows: previous, hostIds: folded.hostIds };
  };
}

/** Index of the row that shows `messageId`, or -1. */
export function hostRowIndex(
  rows: readonly Pick<ChatDisplayMessage, 'id' | 'relayId'>[],
  hostIds: ReadonlyMap<string, string>,
  messageId: string,
): number {
  const hostId = hostIds.get(messageId) ?? messageId;
  return rows.findIndex(
    (row) => row.id === hostId || row.id === messageId || row.relayId === messageId,
  );
}

/**
 * Page older history from `before` until `find` returns a value or history
 * ends. For screens that need one row outside the window, such as the code
 * viewer looking up the message that holds a block.
 */
export async function findInRoomHistory<T>(
  client: Pick<RoomHistoryClient, 'history'>,
  roomId: string,
  before: RoomHistoryCursor | undefined,
  find: (rows: readonly RoomViewMessage[]) => T | null,
): Promise<T | null> {
  let cursor = before;
  for (;;) {
    const page = await client.history(roomId, cursor);
    const found = find(page.messages);
    if (found || !page.nextBefore) return found;
    cursor = page.nextBefore;
  }
}
