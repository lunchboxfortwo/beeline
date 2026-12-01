import { subscribeClientReset } from '@/sync/client-reset';

const MAX_WATERMARK_LENGTH = 512;
const coverageWatermarks = new Map<string, string>();
const purgedKeys = new Set<string>();
const keyOf = (scope: string, roomId: string) => `${scope}\u0000${roomId}`;

let activeScopeReader: (() => string | null) | null = null;

subscribeClientReset(() => {
  coverageWatermarks.clear();
  purgedKeys.clear();
});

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

export function recordRoomCoverageWatermark(
  scope: string | null,
  roomId: string,
  watermark: string | undefined,
): void {
  if (!scope || !roomId || typeof watermark !== 'string' || !watermark || watermark.length > MAX_WATERMARK_LENGTH) {
    return;
  }
  const key = keyOf(scope, roomId);
  if (purgedKeys.has(key)) return;
  coverageWatermarks.set(key, watermark);
}

export function clearRoomCoverageWatermark(scope: string | null, roomId: string): void {
  if (!scope || !roomId) return;
  coverageWatermarks.delete(keyOf(scope, roomId));
}

export function markRoomWatermarkPurged(scope: string | null, roomId: string): void {
  if (!scope || !roomId) return;
  const key = keyOf(scope, roomId);
  purgedKeys.add(key);
  coverageWatermarks.delete(key);
}

export function clearRoomWatermarkPurge(scope: string | null, roomId: string): void {
  if (!scope || !roomId) return;
  purgedKeys.delete(keyOf(scope, roomId));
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
