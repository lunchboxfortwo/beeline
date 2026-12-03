import { AppState } from 'react-native';
import { isRoomView, type RoomView } from '@beeline/api-contract/phone';
import { selectRoomViewRecords } from '@/buzz/room-store';
import { mobileSurfaceCache, surfaceAddress } from '@/buzz/surface-storage';

const LIVE_CACHE_WRITE_DELAY_MS = 1_000;

/**
 * Debounces live Room delta writes to disk and flushes pending writes before
 * the app suspends or the visit unmounts.
 */
export function createRoomLiveCacheWriter({
  channelId,
  getView,
  getScope,
  isCancelled,
}: {
  channelId: string;
  getView(): RoomView | null;
  getScope(): string | null;
  isCancelled(): boolean;
}) {
  let cacheAddress: ReturnType<typeof surfaceAddress> | undefined;
  let cacheWriteTimer: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    if (!cacheWriteTimer) return;
    clearTimeout(cacheWriteTimer);
    cacheWriteTimer = undefined;
    const view = getView();
    if (isCancelled() || !view || !cacheAddress) return;
    const persistable = selectRoomViewRecords(getScope(), view);
    void mobileSurfaceCache.persist(cacheAddress, persistable, isRoomView);
  };

  const schedule = () => {
    if (!cacheAddress) return;
    const view = getView();
    if (view) mobileSurfaceCache.publish(cacheAddress, view, isRoomView, undefined, { metadataOnly: true });
    if (cacheWriteTimer) return;
    cacheWriteTimer = setTimeout(flush, LIVE_CACHE_WRITE_DELAY_MS);
  };

  const appStateSubscription = AppState.addEventListener('change', (state) => {
    if (state === 'background' || state === 'inactive') flush();
  });

  return {
    setAddress(relayUrl: string, identityPubkey: string) {
      cacheAddress = surfaceAddress(relayUrl, identityPubkey, `/room/${channelId}`);
    },
    schedule,
    dispose() {
      appStateSubscription.remove();
      flush();
    },
  };
}
