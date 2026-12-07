import { withoutStoredAgentProfiles } from './identity-records';
import { MMKV } from 'react-native-mmkv';
import { webStringStorage } from '@/sync/browser-string-storage';
import { selectIdentities } from './identity-records';
import { stripRetiredAgentNotices } from './retired-agent-notices';
import {
  clearMessageOutboxStorage,
  peekRoomOutbox,
  restoreMessageOutboxSync,
} from './message-outbox-storage';
import { clearStoredRoomCornerSummaries, configureRoomVisitStorage } from './room-corner-storage';
import {
  adoptLegacyRoom, clearRoomQueries, configureRoomAccessEnded, configureRoomQueryStorage, storedRoomRemoved,
} from './room-query';
import { identityScope } from './identity-records';
import { CONTRACT_VERSION, parseStoredSurface, SurfaceRegistry, SurfaceResponseCache, type SurfaceCacheAddress } from './surface-registry';
import { deferRoomWrite } from './room-transition-work';
import { roomSurfaceRecords } from './room-store';
import { webRuntimeStorage } from '@/utils/web-storage';

const web = webRuntimeStorage();
const RESPONSE_NAMESPACE = 'beeline.surface.';
const responses = web ? webStringStorage(web.storage, RESPONSE_NAMESPACE) : new MMKV({ id: 'buzz-surface-responses' });
const RESPONSE_PREFIX = 'surface.';
configureRoomVisitStorage(responses, { peekRoomOutbox, restoreMessageOutboxSync });
configureRoomQueryStorage(responses);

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

const avatarCacheVersion = 'agent-profile-cache-version';
const profileCacheUpgrade = responses.getString(avatarCacheVersion) !== '1';

for (const key of responses.getAllKeys()) {
  const decoded = decodedStorageKey(key);
  if (decoded === null && !(profileCacheUpgrade && key.startsWith('room-'))) continue;
  try {
    if (decoded !== null) {
      const address = JSON.parse(decoded) as unknown;
      if (!Array.isArray(address) || address[0] !== CONTRACT_VERSION) continue;
      if (address[3] === '/workspace/:id/needs-you') {
        responses.delete(key);
        continue;
      }
      const roomId = typeof address[3] === 'string' ? /^\/room\/([^/]+)$/.exec(address[3])?.[1] : undefined;
      if (roomId && typeof address[1] === 'string' && typeof address[2] === 'string') {
        adoptLegacyRoom(identityScope(address[1], address[2]), roomId, responses.getString(key));
        responses.delete(key);
        continue;
      }
    }
    if (profileCacheUpgrade) {
      const raw = responses.getString(key);
      if (!raw) continue;
      const stored: unknown = JSON.parse(raw);
      const scrubbed = withoutStoredAgentProfiles(stored);
      if (scrubbed !== stored) responses.set(key, JSON.stringify(scrubbed));
    }
  } catch {
    // Restore already evicts invalid responses under a known address.
  }
}

if (profileCacheUpgrade) {
  void import('expo-image').then(async ({ Image }) => {
    await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);
    responses.set(avatarCacheVersion, '1');
  }).catch(() => undefined);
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
);

// A refused Room read takes the same purge as any other removal of the Room:
// fence, query, saved page, preview, outbox and file bytes.
configureRoomAccessEnded((scope, roomId) => {
  const [relayOrigin, viewerPubkey] = JSON.parse(scope) as [string, string];
  void mobileSurfaceCache.remove(surfaceAddress(relayOrigin, viewerPubkey, `/room/${roomId}`));
});

/** MMKV already provides the response synchronously. Used by web cold-URL
 * bootstrap; never called on the tap stack. */
export function restoreStoredSurface<T>(
  address: SurfaceCacheAddress,
  guard: (value: unknown) => value is T,
): T | null {
  return mobileSurfaceCache.restoreStored(address, guard,
    (key) => parseStoredSurface(responses.getString(storageKey(key)) ?? null));
}

// Another tab's write or removal of one response reaches this tab's copy of
// that response only. Clearing the whole storage drops every hot copy, so
// this tab neither shows nor writes back what the other tab removed.
if (web?.storage && typeof window.addEventListener === 'function') {
  const shared = web.storage;
  window.addEventListener('storage', (event) => {
    if (event.storageArea !== shared) return;
    if (event.key === null) {
      mobileSurfaceCache.clear();
      clearRoomQueries();
      return;
    }
    if (!event.key.startsWith(RESPONSE_NAMESPACE)) return;
    // A Room page this tab must not keep showing or write back.
    if (event.newValue === null) storedRoomRemoved(event.key.slice(RESPONSE_NAMESPACE.length));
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
  clearRoomQueries();
  mobileSurfaceCache.clear();
  for (const key of responses.getAllKeys()) {
    if (key.startsWith(RESPONSE_PREFIX)) responses.delete(key);
  }
}
