import type { RoomCornerSummary } from './room-corner-store';
import type { createRoomOutbox } from './message-outbox-storage';
import type { MessageOutbox } from './message-outbox';

type SyncStringStore = {
  getString(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  getAllKeys(): string[];
};

type OutboxSyncBridge = {
  peekRoomOutbox(relayOrigin: string, viewerPubkey: string, roomId: string): ReturnType<typeof createRoomOutbox> | null;
  restoreMessageOutboxSync(relayOrigin: string, viewerPubkey: string): MessageOutbox;
};

type ViewerContext = { readonly relayUrl: string; readonly viewerPubkey: string };

const PREFIX = 'corner-summary.';
const memoryStore = new Map<string, string>();
let backingStore: SyncStringStore = {
  getString: (key) => memoryStore.get(key),
  set: (key, value) => { memoryStore.set(key, value); },
  delete: (key) => { memoryStore.delete(key); },
  getAllKeys: () => [...memoryStore.keys()],
};
let outboxBridge: OutboxSyncBridge | null = null;
let activeViewer: (() => ViewerContext | null) | null = null;

/** Wired once by surface-storage.ts so callers never import react-native-mmkv directly. */
export function configureRoomVisitStorage(
  store: SyncStringStore,
  outbox: OutboxSyncBridge,
): void {
  backingStore = store;
  outboxBridge = outbox;
}

/** Wired by server-read-owner.ts so room-corner-store.ts never imports expo-secure-store. */
export function registerCornerSummaryViewer(viewer: () => ViewerContext | null): void {
  activeViewer = viewer;
}

export function persistActiveRoomCornerSummary(roomId: string, summary: RoomCornerSummary): void {
  const viewer = activeViewer?.();
  if (!viewer) return;
  saveStoredRoomCornerSummary(viewer.relayUrl, viewer.viewerPubkey, roomId, summary);
}

export function peekPreparedRoomOutbox(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
): ReturnType<typeof createRoomOutbox> | null {
  return outboxBridge?.peekRoomOutbox(relayOrigin, viewerPubkey, roomId) ?? null;
}

export function restorePreparedMessageOutboxSync(
  relayOrigin: string,
  viewerPubkey: string,
): MessageOutbox | null {
  return outboxBridge?.restoreMessageOutboxSync(relayOrigin, viewerPubkey) ?? null;
}

function summaryKey(relayOrigin: string, viewerPubkey: string, roomId: string): string {
  let origin = relayOrigin;
  try { origin = new URL(relayOrigin).origin; } catch { /* Keep raw origin if unparseable. */ }
  return `${PREFIX}${encodeURIComponent(JSON.stringify([origin, viewerPubkey, roomId]))}`;
}

export function saveStoredRoomCornerSummary(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
  summary: RoomCornerSummary,
): void {
  try {
    backingStore.set(summaryKey(relayOrigin, viewerPubkey, roomId), JSON.stringify({
      cornerCount: summary.cornerCount,
      openCorners: summary.openCorners,
    }));
  } catch {
    // Best-effort persistence for frame-1 thread count hydration.
  }
}

export function readStoredRoomCornerSummary(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
): RoomCornerSummary | null {
  try {
    const raw = backingStore.getString(summaryKey(relayOrigin, viewerPubkey, roomId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const candidate = parsed as { cornerCount?: unknown; openCorners?: unknown };
    if (typeof candidate.cornerCount !== 'number' || !Number.isInteger(candidate.cornerCount) || candidate.cornerCount < 0) {
      return null;
    }
    return {
      cornerCount: candidate.cornerCount,
      openCorners: Array.isArray(candidate.openCorners) ? candidate.openCorners : [],
    };
  } catch {
    return null;
  }
}

export function removeStoredRoomCornerSummary(
  relayOrigin: string,
  viewerPubkey: string,
  roomId: string,
): void {
  backingStore.delete(summaryKey(relayOrigin, viewerPubkey, roomId));
}

export function clearStoredRoomCornerSummaries(): void {
  for (const key of backingStore.getAllKeys()) {
    if (key.startsWith(PREFIX)) backingStore.delete(key);
  }
  memoryStore.clear();
}
