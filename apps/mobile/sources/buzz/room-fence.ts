import { subscribeClientReset } from '@/sync/client-reset';

/**
 * The room store's purge fence and coverage watermarks, keyed by
 * (identity scope, Room id). Kept free of React and UI caches so the live
 * socket client can read and record watermarks; `room-store.ts` re-exports it.
 */
export const roomStoreKey = (scope: string, roomId: string) => `${scope}\u0000${roomId}`;
const keyOf = roomStoreKey;
const coverageWatermarks = new Map<string, string>();
/** Rooms whose access ended, with the surface stamp of the purge. A read
 * that started after it admits the Room again. */
const purgedRooms = new Map<string, number>();
/** Advances when a Room is purged or re-read, so deferred work started before can tell. */
const roomEpochs = new Map<string, number>();
/** The stamp of each Room's latest purge. It outlives readmission: a row read
 * before it never shows or re-enters the store, whenever it arrives. */
const purgeCutoffs = new Map<string, number>();

subscribeClientReset(() => {
  coverageWatermarks.clear();
  purgedRooms.clear();
  roomEpochs.clear();
  purgeCutoffs.clear();
});

export function purgeCutoff(key: string): number {
  return purgeCutoffs.get(key) ?? 0;
}

export function roomEpoch(key: string): number {
  return roomEpochs.get(key) ?? 0;
}

export function isRoomPurged(key: string): boolean {
  return purgedRooms.has(key);
}

export function advanceRoomEpoch(key: string): void {
  roomEpochs.set(key, roomEpoch(key) + 1);
}

/** An authoritative read admitted this Room again after a purge. */
export function readmitRoom(scope: string | null, roomId: string, readStamp: number): void {
  if (!scope) return;
  const key = keyOf(scope, roomId);
  if (readStamp > (purgedRooms.get(key) ?? Infinity)) purgedRooms.delete(key);
}

/** Fence a Room whose access ended: late writes drop until a newer read readmits it. */
export function fenceRoom(key: string, stamp: number): void {
  purgedRooms.set(key, stamp);
  purgeCutoffs.set(key, stamp);
  advanceRoomEpoch(key);
  coverageWatermarks.delete(key);
}

const MAX_WATERMARK_LENGTH = 512;
let activeScopeReader: (() => string | null) | null = null;

export function setActiveWatermarkScopeReader(reader: () => string | null): () => void {
  activeScopeReader = reader;
  return () => {
    if (activeScopeReader === reader) activeScopeReader = null;
  };
}

export function activeWatermarkScope(): string | null {
  return activeScopeReader?.() ?? null;
}

export function readRoomCoverageWatermark(scope: string | null, roomId: string): string | undefined {
  if (!scope || !roomId) return undefined;
  return coverageWatermarks.get(keyOf(scope, roomId));
}

export function recordRoomCoverageWatermark(scope: string | null, roomId: string, watermark: string | undefined): void {
  if (!scope || !roomId || typeof watermark !== 'string' || !watermark || watermark.length > MAX_WATERMARK_LENGTH) return;
  const key = keyOf(scope, roomId);
  if (!purgedRooms.has(key)) coverageWatermarks.set(key, watermark);
}

export function clearRoomCoverageWatermark(scope: string | null, roomId: string): void {
  if (scope && roomId) coverageWatermarks.delete(keyOf(scope, roomId));
}

type SubscribeReplayState = 'awaiting-replay' | 'awaiting-plain' | 'ambiguous';

export class SubscribeReplayTracker {
  private readonly states = new Map<string, SubscribeReplayState>();

  recordSent(roomId: string, sentWatermark: boolean): void {
    if (!roomId) return;
    if (this.states.has(roomId)) {
      // An earlier subscribe on this socket has not been admitted (skipped or still in flight),
      // so admissions for this room can no longer be matched unambiguously on this socket.
      this.states.set(roomId, 'ambiguous');
      return;
    }
    this.states.set(roomId, sentWatermark ? 'awaiting-replay' : 'awaiting-plain');
  }

  markGap(roomId: string): void {
    if (!roomId) return;
    if (this.states.has(roomId)) this.states.set(roomId, 'ambiguous');
  }

  consumeSubscribed(roomId: string, coverageWatermark: string | undefined): boolean {
    const state = this.states.get(roomId);
    if (state === 'awaiting-replay') {
      this.states.delete(roomId);
      return Boolean(coverageWatermark);
    }
    if (state === 'awaiting-plain') {
      this.states.delete(roomId);
      return false;
    }
    return false;
  }

  clear(): void {
    this.states.clear();
  }
}
