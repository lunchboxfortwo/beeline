import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

type NativeNetworkDetails = {
  ssid?: string | null;
  bssid?: string | null;
  ipAddress?: string | null;
  subnet?: string | null;
  cellularGeneration?: string | null;
};

type NativeNetworkState = {
  isConnected?: boolean | null;
  isInternetReachable?: boolean | null;
  type?: string | null;
  details?: NativeNetworkDetails | null;
};

function isReachableOnline(state: NativeNetworkState): boolean {
  return Boolean(state.isConnected) && state.isInternetReachable !== false;
}

/**
 * Link identity for Android NetInfo deduplication. Ignores repeated same-link
 * capability fields (signal strength, link speed, frequency) on the same
 * unchanged network while distinguishing interface switches and IP/AP changes.
 */
function networkIdentity(state: NativeNetworkState): string | undefined {
  const type = typeof state.type === 'string' && state.type ? state.type : undefined;
  const details = state.details && typeof state.details === 'object' ? state.details : undefined;
  const parts = [
    type ?? '',
    typeof details?.ssid === 'string' ? details.ssid : '',
    typeof details?.bssid === 'string' ? details.bssid : '',
    typeof details?.ipAddress === 'string' ? details.ipAddress : '',
    typeof details?.subnet === 'string' ? details.subnet : '',
    typeof details?.cellularGeneration === 'string' ? details.cellularGeneration : '',
  ];
  return parts.some(Boolean) ? JSON.stringify(parts) : undefined;
}

/** The production native/browser host supplies online events without probes. */
export function subscribeNetworkOnline(online: () => void): () => void {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') window.addEventListener('online', online);
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', online);
    };
  }
  const netInfo = NativeModules.RNCNetInfo as
    | { getCurrentState?: (requestedInterface: string | null) => Promise<NativeNetworkState> }
    | undefined;
  if (!netInfo) return () => {};
  const deduplicateSameLink = Platform.OS === 'android';
  let disposed = false;
  let observedEvent = false;
  let wasOnline = false;
  let lastIdentity: string | undefined;

  if (deduplicateSameLink && typeof netInfo.getCurrentState === 'function') {
    void Promise.resolve(netInfo.getCurrentState(null))
      .then((initial) => {
        if (disposed || observedEvent || !initial) return;
        wasOnline = isReachableOnline(initial);
        lastIdentity = wasOnline ? networkIdentity(initial) : undefined;
      })
      .catch(() => undefined);
  }

  // Consume the OS event directly. NetInfo's JS reachability fallback
  // starts HTTP probes and timers, which must not own socket recovery.
  const network = new NativeEventEmitter(NativeModules.RNCNetInfo).addListener(
    'netInfo.networkStatusDidChange',
    (state: NativeNetworkState) => {
      observedEvent = true;
      if (!isReachableOnline(state)) {
        wasOnline = false;
        lastIdentity = undefined;
        return;
      }
      if (!deduplicateSameLink) {
        online();
        return;
      }
      const identity = networkIdentity(state);
      const sameLink = wasOnline && identity !== undefined && identity === lastIdentity;
      wasOnline = true;
      lastIdentity = identity;
      if (sameLink) return;
      online();
    },
  );
  return () => {
    disposed = true;
    network.remove();
  };
}
