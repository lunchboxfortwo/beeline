import { subscribeLocalMicrophoneMeters } from './local-microphone-meters';

type VoiceClient = Awaited<ReturnType<typeof loadVoiceClient>>;
export type Room = InstanceType<VoiceClient['Room']>;
type Track = VoiceClient['Track']['prototype'];
let voiceClient: VoiceClient | undefined;

/** LiveKit is voice-only, so the entry bundle leaves it out; a call-capable chat loads it on mount. */
export function loadVoiceClient() {
  return import('livekit-client').then((client) => {
    voiceClient = client;
    return client;
  });
}

export async function createVoiceRoom(
  _onStop: () => void = () => {},
  _roomId?: string,
): Promise<{
  room: Room;
  closeAudio(): Promise<void>;
  configureStop(callId: string, token: string): Promise<void>;
}> {
  // Preloaded on mount: no await before startAudio, so the mic tap's user activation still applies.
  const { Room } = voiceClient ?? (await loadVoiceClient());
  const room = new Room({
    adaptiveStream: false,
    dynacast: false,
    publishDefaults: { stopMicTrackOnMute: true },
    reconnectPolicy: { nextRetryDelayInMs: () => null },
  });
  // Called from the original mic gesture, so browser playback has user activation.
  void room.startAudio();
  return { room, configureStop: async () => {}, closeAudio: async () => {} };
}

export function subscribeVoiceResume(_roomId: string, _resume: () => void): () => void {
  return () => {};
}

export async function routeVoiceResumeNotification(
  _url: unknown,
  _ready?: () => Promise<void>,
): Promise<boolean> {
  return false;
}

/** Sample the local microphone each frame; only the caller drives the waveform. */
export function subscribeVoiceMicrophone(room: Room, onLevel: (level: number) => void): () => void {
  const { RoomEvent } = voiceClient!;
  const context = new AudioContext();
  const meters = new Map<
    Track,
    {
      source: MediaStreamAudioSourceNode;
      analyser: AnalyserNode;
      samples: Float32Array<ArrayBuffer>;
    }
  >();
  let frame = 0;
  const sample = () => {
    let loudest = 0;
    for (const meter of meters.values()) {
      meter.analyser.getFloatTimeDomainData(meter.samples);
      loudest = Math.max(
        loudest,
        Math.sqrt(
          meter.samples.reduce((sum, value) => sum + value * value, 0) / meter.samples.length,
        ),
      );
    }
    onLevel(loudest);
    frame = requestAnimationFrame(sample);
  };
  const stop = subscribeLocalMicrophoneMeters(room, RoomEvent, meters, {
    createMeter(track) {
      const source = context.createMediaStreamSource(new MediaStream([track.mediaStreamTrack]));
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0;
      source.connect(analyser);
      return { source, analyser, samples: new Float32Array(analyser.fftSize) };
    },
    disposeMeter: (meter) => meter.source.disconnect(),
    stopSampling: () => cancelAnimationFrame(frame),
  });
  sample();
  return () => {
    stop();
    void context.close();
  };
}
