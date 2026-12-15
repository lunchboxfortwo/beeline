import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  platform: 'android',
  listeners: new Set<(state: Record<string, unknown>) => void>(),
  getCurrentState: undefined as ((requestedInterface: string | null) => Promise<Record<string, unknown>>) | undefined,
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return native.platform;
    },
  },
  NativeModules: {
    RNCNetInfo: {
      get getCurrentState() {
        return native.getCurrentState;
      },
    },
  },
  NativeEventEmitter: class {
    addListener(_name: string, listener: (state: Record<string, unknown>) => void) {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    }
  },
}));

import { subscribeNetworkOnline } from './subscribe-network-online';

const emit = (state: Record<string, unknown>) => {
  for (const listener of native.listeners) listener(state);
};

describe('subscribeNetworkOnline', () => {
  beforeEach(() => {
    native.platform = 'android';
    native.listeners.clear();
    native.getCurrentState = undefined;
  });

  // Defensive Android test: @react-native-community/netinfo 11.4.1 ConnectivityReceiver.java
  // populates strength/linkSpeed/frequency in details, but only emits when connectionType,
  // cellularGeneration, or isInternetReachable changes; this guards against repeated same-link events.
  it('defensively ignores repeated Android same-Wi-Fi capability payloads seeded by getCurrentState, while firing on interface, IP, or offline-to-online transitions', async () => {
    const wifi = (overrides: Record<string, unknown> = {}) => ({
      type: 'wifi',
      isConnected: true,
      isInternetReachable: true,
      details: {
        ssid: 'Home',
        bssid: 'aa:bb:cc:dd:ee:ff',
        ipAddress: '192.168.1.40',
        subnet: '255.255.255.0',
        strength: 85,
        linkSpeed: 433,
        rxLinkSpeed: 433,
        txLinkSpeed: 433,
        frequency: 5180,
        isConnectionExpensive: false,
        ...overrides,
      },
    });
    native.getCurrentState = vi.fn(async () => wifi());
    const online = vi.fn();
    const stop = subscribeNetworkOnline(online);
    await Promise.resolve();

    // Even the first capability-only event on the already-active Wi-Fi is ignored.
    emit(wifi({ strength: 70, linkSpeed: 260, rxLinkSpeed: 260, txLinkSpeed: 180, frequency: 2412 }));
    expect(online).not.toHaveBeenCalled();

    // Switching to another IP/network on Wi-Fi fires once.
    emit(wifi({ ssid: 'Office', bssid: '11:22:33:44:55:66', ipAddress: '10.0.0.15' }));
    expect(online).toHaveBeenCalledTimes(1);

    // Further capability updates on the new Wi-Fi are ignored.
    emit(wifi({ ssid: 'Office', bssid: '11:22:33:44:55:66', ipAddress: '10.0.0.15', strength: 60 }));
    expect(online).toHaveBeenCalledTimes(1);

    // Interface switch wifi -> cellular fires.
    emit({ type: 'cellular', isConnected: true, isInternetReachable: true, details: { cellularGeneration: '5g' } });
    expect(online).toHaveBeenCalledTimes(2);

    // Repeated same-cellular capability event is ignored.
    emit({ type: 'cellular', isConnected: true, isInternetReachable: true, details: { cellularGeneration: '5g', isConnectionExpensive: true } });
    expect(online).toHaveBeenCalledTimes(2);

    // Offline -> online on the same cellular link fires.
    emit({ type: 'none', isConnected: false, isInternetReachable: false, details: null });
    emit({ type: 'cellular', isConnected: true, isInternetReachable: true, details: { cellularGeneration: '5g' } });
    expect(online).toHaveBeenCalledTimes(3);

    // Reachability false -> true on the same link fires.
    emit({ type: 'cellular', isConnected: true, isInternetReachable: false, details: { cellularGeneration: '5g' } });
    emit({ type: 'cellular', isConnected: true, isInternetReachable: true, details: { cellularGeneration: '5g' } });
    expect(online).toHaveBeenCalledTimes(4);

    stop();
    expect(native.listeners.size).toBe(0);
  });

  it('always fires for minimal payloads lacking type and details', () => {
    const online = vi.fn();
    const stop = subscribeNetworkOnline(online);
    emit({ isConnected: true, isInternetReachable: true });
    emit({ isConnected: true, isInternetReachable: true });
    expect(online).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps iOS unfiltered so same-link isConnectionExpensive transitions still fire and skips getCurrentState', async () => {
    native.platform = 'ios';
    const wifi = (isConnectionExpensive: boolean) => ({
      type: 'wifi',
      isConnected: true,
      details: {
        ipAddress: '192.168.1.40',
        subnet: '255.255.255.0',
        isConnectionExpensive,
      },
    });
    native.getCurrentState = vi.fn(async () => wifi(false));
    const online = vi.fn();
    const stop = subscribeNetworkOnline(online);
    await Promise.resolve();

    expect(native.getCurrentState).not.toHaveBeenCalled();
    emit(wifi(true));
    expect(online).toHaveBeenCalledTimes(1);
    emit(wifi(false));
    expect(online).toHaveBeenCalledTimes(2);
    stop();
  });
});
