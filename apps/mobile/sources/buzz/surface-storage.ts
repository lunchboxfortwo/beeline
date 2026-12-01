import { MMKV } from 'react-native-mmkv';
import { webStringStorage } from '@/sync/browser-string-storage';
import {
  isRoomView,
  isWorkspaceView,
  SurfaceResponseCache,
  type SurfaceCacheAddress,
} from '@beeline/buzz-client';
import { selectIdentities } from './identity-records';
import { stripRetiredAgentNotices } from './retired-agent-notices';
import {
  clearMessageOutboxStorage,
  peekRoomOutbox,
  restoreMessageOutboxSync,
} from './message-outbox-storage';
export { configureMessageOutboxDelivery, getMessageOutbox, createRoomOutbox, resetMessageOutboxes } from './message-outbox-storage';
import {
  clearStoredRoomCornerSummaries,
  configureRoomVisitStorage,
  readStoredRoomCornerSummary,
} from './room-corner-storage';
import { getRoomCornerSummary, seedRoomCornerSummary } from './room-corner-store';
import { MAX_WARM_INACTIVE_ROOMS, observeIdleRoomPrewarm } from './room-idle-prewarm';
import { parseStoredSurface, SurfaceRegistry } from './surface-registry';
import { deferRoomWrite } from './room-transition-work';
import { roomSurfaceRecords } from './room-store';
import { webRuntimeStorage } from '@/utils/web-storage';

const web = webRuntimeStorage();
const RESPONSE_NAMESPACE = 'beeline.surface.';
const responses = web ? webStringStorage(web.storage, RESPONSE_NAMESPACE) : new MMKV({ id: 'buzz-surface-responses' });
const RESPONSE_PREFIX = 'surface.';
configureRoomVisitStorage(responses, { peekRoomOutbox, restoreMessageOutboxSync });

function storageKey(key: string): string {
  return `${RESPONSE_PREFIX}${encodeURIComponent(key)}`;
}

function decodedStorageKey(key: string): string | null {
  if (!key.startsWith(RESPONSE_PREFIX)) return null;
  try {
    return decodeURIComponent(key.slice(RESPONSE_PREFIX.length));
  } catch {
    return null;
  }
}

// Tasks now observes the held Work board. Retire the old independent badge cache.
for (const key of responses.getAllKeys()) {
  const decoded = decodedStorageKey(key);
  if (decoded === null) continue;
  try {
    const address = JSON.parse(decoded) as unknown;
    if (Array.isArray(address) && address[3] === '/workspace/:id/needs-you')
      responses.delete(key);
  } catch {
    // An unrelated malformed key is not part of this retirement.
  }
}

const durableSurfaceCache = new SurfaceResponseCache(
  {
    get: async (key) => responses.getString(storageKey(key)) ?? null,
    set: async (key, value) => {
      responses.set(storageKey(key), value);
    },
    remove: async (key) => {
      responses.delete(storageKey(key));
    },
  },
  stripRetiredAgentNotices,
);
export const mobileSurfaceCache = new SurfaceRegistry(
  durableSurfaceCache, stripRetiredAgentNotices, selectIdentities,
  (key, work) => /^\/room\/[^/]+$/.test(String((JSON.parse(key) as unknown[])[3]))
    ? deferRoomWrite(key, work) : work(),
  {
    ...roomSurfaceRecords,
    purge(address) {
      roomSurfaceRecords.purge(address);
      // File bytes and image previews load on demand; starting the store never needs them.
      void Promise.all([import('./artifact-byte-owner'), import('expo-image')])
        .then(([bytes, { Image }]) => { bytes.purgeArtifactBytes(); return Image.clearMemoryCache(); })
        .catch(() => undefined);
    },
  },
  MAX_WARM_INACTIVE_ROOMS,
);

/** MMKV already provides the response synchronously. Used by web cold-URL
 * bootstrap and off-tap idle pre-warming; never called on the tap stack. */
export function restoreStoredSurface<T>(
  address: SurfaceCacheAddress,
  guard: (value: unknown) => value is T,
): T | null {
  return mobileSurfaceCache.restoreStored(address, guard,
    (key) => parseStoredSurface(responses.getString(storageKey(key)) ?? null));
}

observeIdleRoomPrewarm(
  mobileSurfaceCache,
  (address) => restoreStoredSurface(address, isRoomView),
  {
    restoreWorkspace: (address) => restoreStoredSurface(address, isWorkspaceView),
    restoreOutbox: (relayOrigin, viewerPubkey) => restoreMessageOutboxSync(relayOrigin, viewerPubkey),
    restoreCornerSummary: (relayOrigin, viewerPubkey, roomId) => {
      if (getRoomCornerSummary(roomId) !== undefined) return;
      const summary = readStoredRoomCornerSummary(relayOrigin, viewerPubkey, roomId);
      if (summary) seedRoomCornerSummary(roomId, summary);
    },
    openCornersFor: (roomId) => getRoomCornerSummary(roomId)?.openCorners,
  },
);

// Another tab's write or removal of one response reaches this tab's copy of
// that response only. Clearing the whole storage drops every hot copy, so
// this tab neither shows nor writes back what the other tab removed.
if (web?.storage && typeof window.addEventListener === 'function') {
  const shared = web.storage;
  window.addEventListener('storage', (event) => {
    if (event.storageArea !== shared) return;
    if (event.key === null) {
      mobileSurfaceCache.clear();
      return;
    }
    if (!event.key.startsWith(RESPONSE_NAMESPACE)) return;
    const key = decodedStorageKey(event.key.slice(RESPONSE_NAMESPACE.length));
    if (key !== null) mobileSurfaceCache.adoptStored(key, parseStoredSurface(event.newValue));
  });
}

export function surfaceAddress(
  relayOrigin: string,
  viewerPubkey: string,
  endpoint: string,
  params?: SurfaceCacheAddress['params'],
): SurfaceCacheAddress {
  return { relayOrigin, viewerPubkey, endpoint, ...(params ? { params } : {}) };
}

export function clearMobileSurfaceStorage(): void {
  clearMessageOutboxStorage();
  clearStoredRoomCornerSummaries();
  mobileSurfaceCache.clear();
  for (const key of responses.getAllKeys()) {
    if (key.startsWith(RESPONSE_PREFIX)) responses.delete(key);
  }
}
