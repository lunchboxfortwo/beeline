import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

/** The production native/browser host supplies online events without probes. */
export function subscribeNetworkOnline(online: () => void): () => void {
  if (Platform.OS === 'web') {
    if (typeof window !== 'undefined') window.addEventListener('online', online);
    return () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', online);
    };
  }
  if (!NativeModules.RNCNetInfo) return () => {};
  // Consume the OS event directly. NetInfo's JS reachability fallback
  // starts HTTP probes and timers, which must not own socket recovery.
  const network = new NativeEventEmitter(NativeModules.RNCNetInfo).addListener(
    'netInfo.networkStatusDidChange',
    (state: { isConnected: boolean; isInternetReachable?: boolean }) => {
      if (state.isConnected && state.isInternetReachable !== false) online();
    },
  );
  return () => network.remove();
}
