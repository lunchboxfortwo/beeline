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
