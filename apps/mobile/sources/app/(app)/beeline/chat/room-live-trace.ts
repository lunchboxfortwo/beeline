import AsyncStorage from '@react-native-async-storage/async-storage';
import type { LiveWireTrace } from '@/sync/transport/phone-live-events';
import { scheduleAnimationFrame } from '@/buzz/host-scheduler';
import { markRoomOpen } from '@/buzz/room-open-trace';

export type ReceivedLiveTrace = LiveWireTrace & {
  reason: string;
  receivedAt: number;
  acknowledgePaint?: () => void;
};
let remainingLiveTraceLogs = 32;
let liveTraceRows: unknown[] = [];
let liveTraceWrite = Promise.resolve();
export const LIVE_TRACE_STORAGE_KEY = '@beeline/live-event-trace-v1';

export function logLiveTrace(phase: string, traces: readonly ReceivedLiveTrace[], at = Date.now()): void {
  if (traces.length === 0 || remainingLiveTraceLogs <= 0) return;
  remainingLiveTraceLogs -= 1;
  const row = {
    phase,
    at,
    events: traces.map(({ id, reason, databaseAt, emittedAt, startedAt, receivedAt }) => ({
      id,
      reason,
      databaseAt,
      emittedAt,
      ...(typeof startedAt === 'number' ? { startedAt } : {}),
      receivedAt,
    })),
  };
  if (__DEV__) console.info(`[live-trace] ${JSON.stringify(row)}`);
  liveTraceRows = [...liveTraceRows.slice(-127), row];
  if (phase !== 'paint' && phase !== 'room-read-error') return;
  const snapshot = JSON.stringify(liveTraceRows);
  liveTraceWrite = liveTraceWrite
    .then(() => AsyncStorage.setItem(LIVE_TRACE_STORAGE_KEY, snapshot))
    .catch(() => undefined);
}

export function queueNewestFrameMark(detail?: string, roomId?: string): void {
  if (
    !scheduleAnimationFrame(() => {
      scheduleAnimationFrame(() => markRoomOpen('newest-frame', detail, roomId));
    })
  ) {
    markRoomOpen('newest-js', detail);
  }
}

export function logLivePaintAck(event: {
  id: string;
  databaseAt: number;
  startedAt?: number;
  serverReceivedAt?: number;
  databaseClockAt?: number;
  upperBoundMs: number;
}): void {
  if (remainingLiveTraceLogs <= 0) return;
  remainingLiveTraceLogs -= 1;
  const row = {
    phase: 'server-paint-ack',
    at: Date.now(),
    event,
  };
  if (__DEV__) console.info(`[live-trace] ${JSON.stringify(row)}`);
  liveTraceRows = [...liveTraceRows.slice(-127), row];
  const snapshot = JSON.stringify(liveTraceRows);
  liveTraceWrite = liveTraceWrite
    .then(() => AsyncStorage.setItem(LIVE_TRACE_STORAGE_KEY, snapshot))
    .catch(() => undefined);
}
