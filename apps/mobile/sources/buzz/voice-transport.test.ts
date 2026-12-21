const socketRequest = vi.hoisted(() => vi.fn(async () => ({ ended: true })));
vi.mock('@/sync/transport/live-connection', () => ({
  sharedLiveConnection: () => ({ request: socketRequest }),
}));
vi.mock('./runtime-config', () => ({
  getBuzzRuntimeConfig: () => ({ monolithUrl: 'http://proof' }),
}));
import { expect, it, vi } from 'vitest';
type VolumeListener = (event: { id: string; volume: number }) => void;
const native = vi.hoisted(() => ({
  volumeListener: undefined as VolumeListener | undefined,
  addVolumeListener: vi.fn((listener: VolumeListener) => {
    native.volumeListener = listener;
  }),
  removeVolumeListener: vi.fn(() => {
    native.volumeListener = undefined;
  }),
  meter: {
    createVolumeProcessor: vi.fn((_connection: number, mediaId: string) => `meter-${mediaId}`),
    deleteVolumeProcessor: vi.fn(),
  },
  roomFailure: null as Error | null,
  evaluated: [] as string[],
  registerGlobals: vi.fn(() => {
    native.evaluated.push('registerGlobals');
  }),
  roomOptions: undefined as any,
  startAudio: vi.fn(),
  link: undefined as ((event: { url: string }) => void) | undefined,
  response: undefined as ((event: any) => void) | undefined,
  openURL: vi.fn(async () => {}),
  background: {
    configureStop: vi.fn(async () => {}),
    armSilence: vi.fn(async () => {}),
    cancelSilence: vi.fn(async () => {}),
    setActivity: vi.fn(async () => {}),
    endForIdle: vi.fn(async () => {}),
    start: vi.fn(async () => 1),
    stop: vi.fn(async () => {}),
    addListener: vi.fn((_event: string, _listener: (event: { generation: number }) => void) => ({
      remove: vi.fn(),
    })),
  },
  AudioSession: {
    startAudioSession: vi.fn(async () => {}),
    stopAudioSession: vi.fn(async () => {}),
  },
}));
vi.mock('@livekit/react-native', () => native);
vi.mock('expo-notifications', () => ({
  addNotificationResponseReceivedListener: (listener: (event: any) => void) => {
    native.response = listener;
    return { remove: vi.fn() };
  },
  getLastNotificationResponseAsync: async () => null,
}));
vi.mock('react-native', () => ({
  NativeModules: { LivekitReactNativeModule: native.meter },
  NativeEventEmitter: class {
    addListener(_name: string, listener: VolumeListener) {
      native.addVolumeListener(listener);
      return { remove: native.removeVolumeListener };
    }
  },
  Linking: {
    addEventListener: (_type: string, listener: (event: { url: string }) => void) => {
      native.link = listener;
      return { remove: vi.fn() };
    },
    getInitialURL: async () => null,
    openURL: native.openURL,
  },
  Platform: { OS: 'android' },
  PermissionsAndroid: {
    PERMISSIONS: { RECORD_AUDIO: 'microphone' },
    RESULTS: { GRANTED: 'granted' },
    request: vi.fn(async () => 'granted'),
  },
}));
vi.mock('expo-modules-core', () => ({
  EventEmitter: { prototype: { addListener: native.background.addListener } },
  requireNativeModule: () => native.background,
  requireOptionalNativeModule: () => native.background,
}));
const roomEvents = vi.hoisted(() => ({
  LocalTrackPublished: 'published',
  LocalTrackUnpublished: 'unpublished',
  TrackSubscribed: 'subscribed',
  TrackUnsubscribed: 'unsubscribed',
  ParticipantDisconnected: 'disconnected',
  TrackMuted: 'muted',
  TrackUnmuted: 'unmuted',
}));
vi.mock('livekit-client', () => {
  native.evaluated.push('livekit-client');
  return {
    RoomEvent: roomEvents,
    Room: class {
      constructor(options: unknown) {
        native.roomOptions = options;
        if (native.roomFailure) throw native.roomFailure;
      }
      async startAudio() {
        native.startAudio();
      }
    },
  };
});
import * as nativeTransport from './voice-transport.native';
import {
  createVoiceRoom,
  subscribeVoiceResume,
  routeVoiceResumeNotification,
} from './voice-transport.native';

it('evaluates livekit-client only after the call screen loads it behind registerGlobals', async () => {
  // The root layout imports this module; livekit-client needs the DOMException polyfill first.
  expect(native.evaluated).toEqual([]);
  await nativeTransport.loadVoiceClient();
  expect(native.evaluated).toEqual(['registerGlobals', 'livekit-client']);
});

it('implements the complete shared voice transport contract on native', () => {
  const contract: typeof import('./voice-transport') = nativeTransport;
  expect(contract.subscribeVoiceMicrophone).toBeTypeOf('function');
});

it('starts native audio only when voice mode opens and exposes cleanup for leave/unmount', async () => {
  expect(native.AudioSession.startAudioSession).not.toHaveBeenCalled();
  const transport = await createVoiceRoom();
  expect(native.registerGlobals).toHaveBeenCalledOnce();
  expect(native.AudioSession.startAudioSession).toHaveBeenCalledOnce();
  await transport.closeAudio();
  await transport.closeAudio();
  expect(native.AudioSession.stopAudioSession).toHaveBeenCalledOnce();
  expect(native.background.stop).toHaveBeenCalledOnce();
  expect(native.background.start.mock.invocationCallOrder[0]).toBeLessThan(
    native.AudioSession.startAudioSession.mock.invocationCallOrder[0],
  );
  expect(native.roomOptions.reconnectPolicy.nextRetryDelayInMs({ retryCount: 0 })).toBeNull();
});

it('releases native audio if creating the Room fails before the join request', async () => {
  native.roomFailure = new Error('Room initialization failed');
  native.AudioSession.stopAudioSession.mockClear();
  try {
    await expect(createVoiceRoom()).rejects.toThrow('Room initialization failed');
    expect(native.AudioSession.stopAudioSession).toHaveBeenCalledOnce();
  } finally {
    native.roomFailure = null;
  }
});

it('retains a cold iOS restart across navigation and consumes it once in the matching Room', async () => {
  native.openURL.mockClear();
  const url = 'beeline:///beeline/chat/room-a?voiceResume=cold-notification-1';
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const routing = routeVoiceResumeNotification(url, () => ready);
  expect(native.openURL).not.toHaveBeenCalled();
  release();
  expect(await routing).toBe(true);
  expect(native.openURL).toHaveBeenCalledWith(url);
  const resume = vi.fn();
  let stop!: () => void;
  await new Promise<void>((resolve) => {
    stop = subscribeVoiceResume('room-a', () => {
      resume();
      resolve();
    });
  });
  expect(resume).toHaveBeenCalledOnce();
  native.link!({ url });
  expect(resume).toHaveBeenCalledOnce();
  await routeVoiceResumeNotification(url);
  expect(native.openURL).toHaveBeenCalledOnce();
  expect(
    await routeVoiceResumeNotification('https://example.com/beeline/chat/room-a?voiceResume=bad'),
  ).toBe(false);
  expect(
    await routeVoiceResumeNotification('beeline://foreign/beeline/chat/room-a?voiceResume=bad'),
  ).toBe(false);
  stop();
});

it('keeps audio live without a per-person idle event or deadline', async () => {
  vi.useFakeTimers();
  native.background.addListener.mockClear();
  try {
    const transport = await createVoiceRoom(() => {}, 'room');
    expect(native.background.addListener.mock.calls.map(([event]) => event)).toEqual([
      'stopRequested',
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await transport.closeAudio();
  } finally {
    vi.useRealTimers();
  }
});

it('configures native Stop for the current session and drops late configuration after close', async () => {
  native.background.configureStop.mockClear();
  const transport = await createVoiceRoom();
  await transport.configureStop('call', 'session-capability');
  expect(native.background.configureStop).toHaveBeenCalledWith(
    'http://proof/v1/phone/voice/call/native-stop',
    'session-capability',
    1,
  );
  await transport.closeAudio();
  await transport.configureStop('successor', 'stale-capability');
  expect(native.background.configureStop).toHaveBeenCalledOnce();
});

it('disables timed SDK reconnects in the browser adapter too', async () => {
  const { createVoiceRoom: createBrowserVoiceRoom } = await import('./voice-transport');
  await createBrowserVoiceRoom();
  for (const retryCount of [0, 1, 1000])
    expect(native.roomOptions.reconnectPolicy.nextRetryDelayInMs({ retryCount })).toBeNull();
});

it('starts browser playback inside the tap once the call screen has loaded LiveKit', async () => {
  const browser = await import('./voice-transport');
  await browser.loadVoiceClient();
  native.startAudio.mockClear();
  const joining = browser.createVoiceRoom();
  // No await ran before startAudio, so Safari still counts the tap as user activation.
  expect(native.startAudio).toHaveBeenCalledOnce();
  await joining;
});

function microphoneRoom() {
  const microphone = { isMuted: false, mediaStreamTrack: { id: 'mic', _peerConnectionId: 3 } };
  const second = { isMuted: true, mediaStreamTrack: { id: 'second', _peerConnectionId: 4 } };
  const publications = new Map([['mic', { track: microphone }], ['second', { track: second }]]);
  const listeners = new Map<string, () => void>();
  const on = vi.fn((event: string, update: () => void) => {
    listeners.set(event, update);
  });
  const off = vi.fn((event: string, update: () => void) => {
    if (listeners.get(event) === update) listeners.delete(event);
  });
  const remote = {
    audioTrackPublications: new Map([['remote-mic', {
      track: { isMuted: false, mediaStreamTrack: { id: 'remote-mic' } },
    }]]),
  };
  const room = {
    localParticipant: { audioTrackPublications: publications },
    remoteParticipants: new Map([['remote', remote]]),
    on,
    off,
  } as unknown as nativeTransport.Room;
  const emit = (event: string) => listeners.get(event)?.();
  return { room, on, off, microphone, second, publications, emit };
}

it('publishes native microphone changes immediately and removes the listener before the last processor', async () => {
  await nativeTransport.loadVoiceClient();
  const { room, on, off, microphone, second, publications, emit } = microphoneRoom();
  const level = vi.fn();
  const { createVolumeProcessor, deleteVolumeProcessor } = native.meter;
  const stop = nativeTransport.subscribeVoiceMicrophone(room, level);
  expect(on.mock.calls.map(([event]) => event)).toEqual(Object.values(roomEvents));
  expect(native.addVolumeListener).toHaveBeenCalledBefore(on);
  expect(createVolumeProcessor.mock.calls).toEqual([[3, 'mic']]);
  expect(level.mock.calls).toEqual([[0]]);

  native.volumeListener!({ id: 'meter-mic', volume: 0.7 });
  second.isMuted = false;
  emit(roomEvents.TrackUnmuted);
  native.volumeListener!({ id: 'meter-second', volume: 0.9 });
  microphone.isMuted = true;
  emit(roomEvents.TrackMuted);
  microphone.isMuted = false;
  emit(roomEvents.TrackUnmuted);
  publications.delete('second');
  emit(roomEvents.LocalTrackUnpublished);
  emit(roomEvents.ParticipantDisconnected);
  expect(level.mock.calls.map(([value]) => value)).toEqual([0, 0.7, 0.7, 0.9, 0.9, 0.9, 0, 0]);
  expect(createVolumeProcessor.mock.calls).toEqual([[3, 'mic'], [4, 'second'], [3, 'mic']]);
  expect(deleteVolumeProcessor.mock.calls).toEqual([
    ['meter-mic', 3, 'mic'],
    ['meter-second', 4, 'second'],
  ]);

  stop();
  expect(off.mock.calls).toEqual(on.mock.calls);
  const stoppedListening = native.removeVolumeListener.mock.invocationCallOrder[0];
  expect(off.mock.invocationCallOrder.at(-1)!).toBeLessThan(stoppedListening);
  expect(stoppedListening).toBeLessThan(deleteVolumeProcessor.mock.invocationCallOrder.at(-1)!);
  expect(deleteVolumeProcessor).toHaveBeenCalledTimes(3);
  expect(deleteVolumeProcessor).toHaveBeenLastCalledWith('meter-mic', 3, 'mic');
  emit(roomEvents.LocalTrackPublished);
  expect(level).toHaveBeenCalledTimes(8);
});

it('samples the browser microphone on frames and cancels the pending frame before disconnecting', async () => {
  const browser = await import('./voice-transport');
  await browser.loadVoiceClient();
  const { room, on, off, second, emit } = microphoneRoom();
  const level = vi.fn();
  const readMic = vi.fn((samples: Float32Array) => samples.fill(0.25));
  const readSecond = vi.fn((samples: Float32Array) => samples.fill(0.75));
  const disconnectMic = vi.fn();
  const disconnectSecond = vi.fn();
  const createAnalyser = vi.fn()
    .mockReturnValueOnce({ getFloatTimeDomainData: readMic })
    .mockReturnValueOnce({ getFloatTimeDomainData: readSecond });
  const createMediaStreamSource = vi.fn()
    .mockReturnValueOnce({ connect: vi.fn(), disconnect: disconnectMic })
    .mockReturnValueOnce({ connect: vi.fn(), disconnect: disconnectSecond });
  const close = vi.fn();
  const requestFrame = vi.fn((_callback: FrameRequestCallback): number => requestFrame.mock.calls.length);
  const cancelFrame = vi.fn();
  vi.stubGlobal('AudioContext', class {
    createAnalyser = createAnalyser;
    createMediaStreamSource = createMediaStreamSource;
    close = close;
  });
  vi.stubGlobal('MediaStream', class {});
  vi.stubGlobal('requestAnimationFrame', requestFrame);
  vi.stubGlobal('cancelAnimationFrame', cancelFrame);

  try {
    const stop = browser.subscribeVoiceMicrophone(room, level);
    expect(on.mock.calls.map(([event]) => event)).toEqual(Object.values(roomEvents));
    expect(createMediaStreamSource).toHaveBeenCalledOnce();
    expect(level.mock.calls).toEqual([[0.25]]);

    second.isMuted = false;
    emit(roomEvents.TrackUnmuted);
    emit(roomEvents.TrackSubscribed);
    expect(createMediaStreamSource).toHaveBeenCalledTimes(2);
    expect(requestFrame).toHaveBeenCalledOnce();
    expect(level).toHaveBeenCalledOnce();
    requestFrame.mock.calls[0][0](16);
    expect(level).toHaveBeenLastCalledWith(0.75);
    expect(readMic.mock.invocationCallOrder.at(-1)!).toBeLessThan(readSecond.mock.invocationCallOrder[0]);

    second.isMuted = true;
    emit(roomEvents.TrackMuted);
    expect(disconnectSecond).toHaveBeenCalledOnce();
    requestFrame.mock.calls[1][0](32);
    expect(level.mock.calls).toEqual([[0.25], [0.75], [0.25]]);
    stop();
    expect(off.mock.calls).toEqual(on.mock.calls);
    expect(off.mock.invocationCallOrder.at(-1)!).toBeLessThan(cancelFrame.mock.invocationCallOrder[0]);
    expect(cancelFrame).toHaveBeenCalledExactlyOnceWith(3);
    expect(cancelFrame).toHaveBeenCalledBefore(disconnectMic);
    expect(disconnectMic).toHaveBeenCalledBefore(close);
    expect(disconnectSecond).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
