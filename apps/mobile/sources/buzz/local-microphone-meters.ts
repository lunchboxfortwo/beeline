import type { Room, RoomEvent, Track } from 'livekit-client';

export function subscribeLocalMicrophoneMeters<Meter>(
  room: Room,
  roomEvent: typeof RoomEvent,
  meters: Map<Track, Meter>,
  { createMeter, disposeMeter, stopSampling, onUpdate }: {
    createMeter(track: Track): Meter;
    disposeMeter(meter: Meter): void;
    stopSampling(): void;
    onUpdate?(): void;
  },
): () => void {
  const update = () => {
    const active = new Set<Track>();
    for (const { track } of room.localParticipant.audioTrackPublications.values())
      if (track && !track.isMuted) active.add(track);
    for (const [track, meter] of meters)
      if (!active.has(track)) {
        disposeMeter(meter);
        meters.delete(track);
      }
    for (const track of active)
      if (!meters.has(track)) meters.set(track, createMeter(track));
    onUpdate?.();
  };
  const events = [
    roomEvent.LocalTrackPublished,
    roomEvent.LocalTrackUnpublished,
    roomEvent.TrackSubscribed,
    roomEvent.TrackUnsubscribed,
    roomEvent.ParticipantDisconnected,
    roomEvent.TrackMuted,
    roomEvent.TrackUnmuted,
  ];
  for (const event of events) room.on(event, update);
  update();
  return () => {
    for (const event of events) room.off(event, update);
    stopSampling();
    for (const meter of meters.values()) disposeMeter(meter);
    meters.clear();
  };
}
