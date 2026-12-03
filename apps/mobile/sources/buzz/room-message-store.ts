import { nextSurfaceStamp } from './surface-clock';
import { sharedChatLinkStore } from './chat-link-store';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RoomHistoryView, RoomViewMessage } from '@beeline/api-contract/phone';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import { anchorCornerMarkers } from '@/buzz/corner-markers';
import { foldPrLifecycleRuns } from '@/buzz/pr-lifecycle';
import { foldPillRuns, isHiddenSystemLine, isPillMessage } from '@/buzz/transcript-pills';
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

function useCurrentState<T>(initial: T) {
  const [value, setValue] = useState(initial);
  const ref = useRef(initial);
  const update = useCallback((next: T) => {
    ref.current = next;
    setValue(next);
  }, []);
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
}: {
  roomId: string;
  tailMessages: readonly RoomViewMessage[] | undefined;
  roomClient: RoomHistoryClient | null;
  enabled: boolean;
}) {
  const [olderRows, setOlderRows] = useState<readonly RoomViewMessage[]>([]);
  const olderRowsRef = useRef(olderRows);
  const [jump, setJump] = useState<RoomJump | null>(null);
  const contextRequest = useRef(0);
  const [pageRevision, setPageRevision] = useState(0);
  const [status, statusRef, updateStatus] = useCurrentState<TranscriptHistoryStatus>('idle');
  const cursorRef = useRef<RoomHistoryCursorState | null>(null);
  const loadingRef = useRef(false);
  const requestVersionRef = useRef(0);
  const previousRoomIdRef = useRef(roomId);
  const completedTailIdRef = useRef<string | null>(null);
  const previousTailRef = useRef<{ roomId: string; rows: readonly RoomViewMessage[] } | null>(null);
  const tailRef = useRef(tailMessages);
  const clientRef = useRef(roomClient);
  const enabledRef = useRef(enabled);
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
  const closeContext = useCallback(() => {
    contextRequest.current++;
    setJump(null);
  }, []);
  useLayoutEffect(() => () => {
    contextRequest.current++;
    requestVersionRef.current++;
  }, [roomId]);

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
      setOlder([]);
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

  useLayoutEffect(() => {
    tailRef.current = tailMessages;
    clientRef.current = roomClient;
    enabledRef.current = enabled;
  }, [tailMessages, roomClient, enabled]);

  const previousTail = previousTailRef.current;
  const displaced = useMemo(() => tailMessages && previousTail?.roomId === roomId && previousTail.rows !== tailMessages
    ? displacedTailRows(previousTail.rows, tailMessages) : undefined, [previousTail, roomId, tailMessages]);
  // Publish a sliding tail and its displaced history together so anchors never see a missing row.
  const historyRows = useMemo(() => displaced === null ? [] :
    displaced?.length ? mergeSortedRows(olderRows, displaced) : olderRows, [olderRows, displaced]);

  useLayoutEffect(() => {
    if (previousTailRef.current?.rows !== tailMessages || previousTailRef.current?.roomId !== roomId) {
      if (tailMessages) previousTailRef.current = { roomId, rows: tailMessages };
      if (displaced === null) {
        requestVersionRef.current++;
        loadingRef.current = false;
        cursorRef.current = null;
        completedTailIdRef.current = null;
        updateStatus('idle');
      }
      if (historyRows !== olderRows) setOlder(historyRows);
    }
    cursorRef.current = retainRoomHistoryCursor(cursorRef.current, roomId, tailMessages);
    if (
      statusRef.current === 'complete' &&
      completedTailIdRef.current !== (tailMessages?.[0]?.id ?? null)
    ) {
      cursorRef.current = retainRoomHistoryCursor(null, roomId, tailMessages);
      updateStatus('idle');
    }
  }, [roomId, tailMessages, displaced, historyRows, olderRows, setOlder, updateStatus, statusRef]);

  const requestOlderAttached = useCallback(
    (retry: boolean) => {
      if (
        loadingRef.current ||
        statusRef.current === 'complete' ||
        (statusRef.current === 'error' && !retry)
      )
        return;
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
          loadingRef.current = false;
          const tail = tailRef.current;
          if (page.chatLinks) sharedChatLinkStore().seed(requestedRoomId, page.chatLinks, readStamp);
          cursorRef.current = advanceRoomHistoryCursor(requestedRoomId, page);
          const tailIds = new Set(tail?.map((message) => message.id) ?? []);
          const fresh = page.messages.filter((message) => !tailIds.has(message.id));
          if (fresh.length > 0) {
            setOlder((current) => mergeSortedRows(current, fresh));
          }
          setPageRevision(version => version + 1);
          const next = page.nextBefore;
          const advanced = next && (next.id !== cursor?.before?.id || next.createdAt !== cursor?.before?.createdAt);
          if (advanced) {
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
          ) {
            loadingRef.current = false;
            updateStatus('error');
          }
        });
    },
    [setOlder, updateStatus],
  );

  const loadOlder = useCallback(() => requestOlderAttached(false), [requestOlderAttached]);
  const retryOlder = useCallback(() => requestOlderAttached(true), [requestOlderAttached]);
  const fill = loadOlder;

  return {
    rows: historyRows,
    positions,
    jump: jump?.roomId === roomId ? jump : null,
    status,
    fillStatus: status,
    pageRevision,
    loadLatest: closeContext,
    loadOlder,
    retryOlder,
    fill,
    jumpTo,
    endJump: closeContext,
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

// These records can affect a distant row even when plain messages separate them.
function hasDistantFold(row: ChatDisplayMessage) {
  return Boolean(row.daemonFact || row.githubEvent || row.systemEvent ||
    (row.isAgentActivity && row.requestId && !row.isAgentLiveTurn));
}

function separatesRuns(row: ChatDisplayMessage) {
  return rendersTranscriptRow(row) && !isPillMessage(row) && !row.isAgentActivity &&
    !row.isAgentDraft && !hasDistantFold(row) && !row.walletTx && !row.walletDelegation;
}

type Fold = ReturnType<typeof foldTranscriptRows>;
type FoldedPage = { result: Fold; markerTargets: ReadonlySet<string> };
const foldedPages = new WeakMap<readonly ChatDisplayMessage[], FoldedPage>();

function localFold(
  previous: readonly ChatDisplayMessage[], messages: readonly ChatDisplayMessage[],
  { result, markerTargets }: FoldedPage,
): Fold | undefined {
  let start = 0;
  while (start < previous.length && previous[start] === messages[start]) start++;
  if (start === previous.length && start === messages.length) return result;
  let oldEnd = previous.length, end = messages.length;
  while (oldEnd > start && end > start && previous[oldEnd - 1] === messages[end - 1]) {
    oldEnd--;
    end--;
  }
  // Include a separating host on the left for hidden-row jump destinations.
  while (start > 0) {
    start--;
    if (separatesRuns(previous[start]!)) break;
  }
  while (end < messages.length && !separatesRuns(messages[end]!)) {
    end++;
    oldEnd++;
  }
  const before = previous.slice(start, oldEnd);
  const after = messages.slice(start, end);
  const distant = (row: ChatDisplayMessage) => hasDistantFold(row) || markerTargets.has(row.id) ||
    (row.relayId !== undefined && markerTargets.has(row.relayId));
  if (before.some(distant) || after.some(distant)) return;
  const left = start === 0 ? 0 : result.rows.indexOf(previous[start]!);
  const right = oldEnd === previous.length ? result.rows.length : result.rows.indexOf(previous[oldEnd]!);
  if (left < 0 || right < left) return;

  const part = foldTranscriptRows(after);
  const rows = [...result.rows.slice(0, left), ...part.rows, ...result.rows.slice(right)];
  const oldKeys = before.flatMap(row => [row.id, ...(row.foldedIds ?? []), ...(row.relayId ? [row.relayId] : [])]);
  if (oldKeys.every(id => result.hostIds.get(id) === part.hostIds.get(id)) &&
      [...part.hostIds].every(([id, host]) => result.hostIds.get(id) === host)) {
    return { rows, hostIds: result.hostIds };
  }
  const hostIds = new Map(result.hostIds);
  for (const id of oldKeys) hostIds.delete(id);
  for (const [id, host] of part.hostIds) hostIds.set(id, host);
  return { rows, hostIds };
}

/** A changed run includes its neighbours up to a visible separator. */
export function createTranscriptRowFolder() {
  let previous: readonly ChatDisplayMessage[] = [];
  let page: FoldedPage | undefined;
  return (messages: readonly ChatDisplayMessage[]): Fold => {
    if (messages === previous && page) return page.result;
    const cached = foldedPages.get(messages);
    if (cached) page = cached;
    else {
      const local = page && localFold(previous, messages, page);
      page = local && page ? { ...page, result: local } : {
        result: foldTranscriptRows(messages),
        markerTargets: new Set(messages.flatMap(row => row.daemonFact?.sourceMessageId ? [row.daemonFact.sourceMessageId] : [])),
      };
      foldedPages.set(messages, page);
    }
    previous = messages;
    return page.result;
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
