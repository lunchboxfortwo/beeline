import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { isHiddenSystemLine } from '@/buzz/transcript-pills';

/**
 * Whether a projected transcript record owns a visible FlatList row.
 *
 * Some legacy control receipts remain in the normalized transcript so their
 * state can drive the header or a parent Room, but deliberately have no
 * presentation in this ledger. Filter them before pagination and before they
 * reach FlatList: returning `null` from renderItem can leave a recycled row's
 * measurement behind and, more importantly, lets invisible records consume a
 * bounded history window.
 */
export function rendersTranscriptRow(message: ChatDisplayMessage): boolean {
  if (message.corner || isHiddenSystemLine(message)) return false;
  return !(
    message.writePermission?.status === 'allowed' &&
    message.writePermission.subchannelId !== undefined
  );
}

export const TRANSCRIPT_WINDOW_HIGH_WATER = 200;
export const TRANSCRIPT_WINDOW_COMPACT_TARGET = 60;
export const TRANSCRIPT_COMPACT_IDLE_MS = 2_000;

export type MonotonicTranscriptWindowState = {
  roomId: string | null;
  windowId: number;
  requestedCount: number;
  compactionEpoch: number;
  anchorId: string | null;
  lastLength: number;
};

export const EMPTY_MONOTONIC_WINDOW_STATE: MonotonicTranscriptWindowState = {
  roomId: null,
  windowId: -1,
  requestedCount: 0,
  compactionEpoch: 0,
  anchorId: null,
  lastLength: 0,
};

/**
 * Resolve the visible transcript slice monotonically across live arrivals so a
 * live append never pops index `0` and pushes at the tail in the same render
 * (`30 -> 30` constant-length shift). Explicit history paging widens upward,
 * high-water idle compaction (`compactionEpoch`) trims back to
 * `TRANSCRIPT_WINDOW_COMPACT_TARGET`, and room/window changes start fresh.
 */
export function advanceMonotonicTranscriptWindow(
  previous: MonotonicTranscriptWindowState,
  {
    roomId,
    windowId,
    rows,
    requestedCount,
    compactionEpoch = 0,
    compactTarget = TRANSCRIPT_WINDOW_COMPACT_TARGET,
  }: {
    roomId: string;
    windowId: number;
    rows: readonly ChatDisplayMessage[];
    requestedCount: number;
    compactionEpoch?: number;
    compactTarget?: number;
  },
): { rows: ChatDisplayMessage[]; state: MonotonicTranscriptWindowState } {
  const renderable = rows.filter(rendersTranscriptRow);
  const limit = Math.max(0, requestedCount);

  if (previous.roomId !== roomId || previous.windowId !== windowId) {
    const slice = renderable.slice(-limit);
    return {
      rows: slice,
      state: {
        roomId,
        windowId,
        requestedCount: limit,
        compactionEpoch,
        anchorId: slice[0]?.id ?? null,
        lastLength: slice.length,
      },
    };
  }

  if (previous.compactionEpoch !== compactionEpoch) {
    const target = Math.min(renderable.length, Math.max(0, compactTarget));
    const slice = renderable.slice(-target);
    return {
      rows: slice,
      state: {
        roomId,
        windowId,
        requestedCount: limit,
        compactionEpoch,
        anchorId: slice[0]?.id ?? null,
        lastLength: slice.length,
      },
    };
  }

  if (renderable.length === 0) {
    return {
      rows: [],
      state: {
        roomId,
        windowId,
        requestedCount: limit,
        compactionEpoch,
        anchorId: null,
        lastLength: 0,
      },
    };
  }

  const targetFromRequested = Math.max(0, renderable.length - limit);
  const anchorIndex = previous.anchorId
    ? renderable.findIndex((row) => row.id === previous.anchorId)
    : -1;
  let startIndex: number;
  if (anchorIndex >= 0) {
    startIndex = Math.min(anchorIndex, targetFromRequested);
  } else {
    const keep = Math.max(limit, previous.lastLength);
    startIndex = Math.max(0, renderable.length - keep);
  }

  const slice = renderable.slice(startIndex);
  return {
    rows: slice,
    state: {
      roomId,
      windowId,
      requestedCount: limit,
      compactionEpoch,
      anchorId: slice[0]?.id ?? null,
      lastLength: slice.length,
    },
  };
}

/**
 * Apply the ledger's no-row policy before selecting a bounded tail. This keeps
 * the first corner page full of actual prose rather than machine receipts.
 */
export function visibleTranscriptWindow(
  messages: readonly ChatDisplayMessage[],
  limit: number,
): ChatDisplayMessage[] {
  return messages.filter(rendersTranscriptRow).slice(-Math.max(0, limit));
}

function transcriptMessageMatches(message: ChatDisplayMessage, messageId: string): boolean {
  return message.id === messageId || message.relayId === messageId;
}

export type TranscriptAnchorRestore = 'scrolled' | 'revealed' | 'missing';

/** Restore an anchor from the visible slice, widening through resident rows first when needed. */
export function restoreTranscriptAnchor({
  messageId,
  transcriptMessages,
  residentMessages,
  onReveal,
  onScroll,
}: {
  messageId: string;
  transcriptMessages: readonly ChatDisplayMessage[];
  residentMessages: readonly ChatDisplayMessage[];
  onReveal(rowsFromNewest: number): void;
  onScroll(index: number, viewPosition: number): void;
}): TranscriptAnchorRestore {
  const visibleIndex = transcriptMessages.findIndex((message) =>
    transcriptMessageMatches(message, messageId),
  );
  if (visibleIndex >= 0) {
    onScroll(visibleIndex, 0.5);
    return 'scrolled';
  }
  const residentIndex = residentMessages.findIndex((message) =>
    transcriptMessageMatches(message, messageId),
  );
  if (residentIndex < 0) return 'missing';
  onReveal(residentMessages.length - residentIndex);
  return 'revealed';
}
