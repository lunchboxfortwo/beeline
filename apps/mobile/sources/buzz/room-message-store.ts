import type { RoomHistoryView, RoomViewMessage } from '@beeline/api-contract/phone';
import { anchorCornerMarkers } from '@/buzz/corner-markers';
import { foldPrLifecycleRuns } from '@/buzz/pr-lifecycle';
import { foldPillRuns, isHiddenSystemLine, isPillMessage } from '@/buzz/transcript-pills';
import type { RoomHistoryCursor } from '@/buzz/room-history-pagination';
import { messageBoundaryIds } from '@/buzz/room-new-message-boundary';
import { foldSettledActivityRuns, type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { rendersTranscriptRow } from '@/buzz/transcript-presentation';

/** A hidden failed or abandoned workflow handoff still starts a fresh speaker group after it. */
function breaksSpeakerRunWhenHidden(message: ChatDisplayMessage): boolean {
  return !message.deleted &&
    message.systemEvent?.kind === 'workflow-handoff' &&
    (message.workflowRunEnd === 'failed' || message.workflowRunEnd === 'abandoned');
}

/**
 * The transcript's folds, applied once: corner markers and relay reports move
 * under their anchors, settled activity runs, lifecycle runs and pill runs
 * collapse into one row. `hostIds` maps every message id to the id of the row that shows
 * it, including ids a fold removed, so a lookup never misses a folded target.
 */
export function foldTranscriptRows(
  messages: readonly ChatDisplayMessage[],
): { rows: ChatDisplayMessage[]; hostIds: ReadonlyMap<string, string>; speakerBreakIds: ReadonlySet<string> } {
  const breakIndices: number[] = [];
  const orderIndex = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    orderIndex.set(message.id, i);
    if (breaksSpeakerRunWhenHidden(message)) breakIndices.push(i);
  }
  const anchored = anchorCornerMarkers(messages.filter(message => !isHiddenSystemLine(message)));
  const rows = foldPillRuns(foldPrLifecycleRuns(foldSettledActivityRuns(anchored)));
  const speakerBreakIds = new Set<string>();
  if (breakIndices.length) {
    let prevIndex = -1;
    let cursor = 0;
    for (const row of rows) {
      if (!rendersTranscriptRow(row)) continue;
      const idx = orderIndex.get(row.id) ?? -1;
      if (idx < 0 || row.foldedReadBoundaries?.[0]?.anchored) continue;
      while (cursor < breakIndices.length && breakIndices[cursor]! <= prevIndex) cursor++;
      if (prevIndex >= 0 && cursor < breakIndices.length && breakIndices[cursor]! < idx) {
        speakerBreakIds.add(row.id);
      }
      prevIndex = idx;
    }
  }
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
  return { rows, hostIds, speakerBreakIds };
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
  const leftBoundaryId = start > 0 ? previous[start]!.id : undefined;
  const partBreakIds = leftBoundaryId && result.speakerBreakIds.has(leftBoundaryId)
    ? new Set([leftBoundaryId, ...part.speakerBreakIds])
    : part.speakerBreakIds;
  const breaksSame = oldKeys.every(id => result.speakerBreakIds.has(id) === partBreakIds.has(id)) &&
    [...partBreakIds].every(id => result.speakerBreakIds.has(id));
  const speakerBreakIds = breaksSame ? result.speakerBreakIds : (() => {
    const next = new Set(result.speakerBreakIds);
    for (const id of oldKeys) next.delete(id);
    for (const id of partBreakIds) next.add(id);
    return next;
  })();
  if (oldKeys.every(id => result.hostIds.get(id) === part.hostIds.get(id)) &&
      [...part.hostIds].every(([id, host]) => result.hostIds.get(id) === host)) {
    return { rows, hostIds: result.hostIds, speakerBreakIds };
  }
  const hostIds = new Map(result.hostIds);
  for (const id of oldKeys) hostIds.delete(id);
  for (const [id, host] of part.hostIds) hostIds.set(id, host);
  return { rows, hostIds, speakerBreakIds };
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
  client: { history(roomId: string, before?: RoomHistoryCursor): Promise<RoomHistoryView> },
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
