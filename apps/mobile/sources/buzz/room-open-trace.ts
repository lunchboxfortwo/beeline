/** Visit-scoped diagnostics for Room navigation and data readiness. */
/** Build-time opt-in. Expo inlines EXPO_PUBLIC_* at bundle time. */
const RELEASE_TRACE_ENABLED =
  typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_ROOM_OPEN_TRACE === '1';

function tracingOff(): boolean {
  if (
    typeof process !== 'undefined' &&
    (process.env.NODE_ENV === 'test' || process.env.VITEST)
  ) {
    return true;
  }
  const isDev = typeof __DEV__ !== 'undefined' && __DEV__;
  return !isDev && !RELEASE_TRACE_ENABLED;
}

export type RoomVisit = { roomId: string; visitId: number };
type TraceMark = RoomVisit & { phase: string; t: number; detail?: string };

/** The current open, oldest mark first. Reset when a Room open begins. */
let currentRun: TraceMark[] = [];
let listeners: Array<(run: readonly TraceMark[]) => void> = [];
let serial = 0;
let active: RoomVisit | undefined;
let startedAt = 0;
let reported = false;
let awaitingMount = false;

export function currentRoomVisit(roomId: string): RoomVisit | undefined {
  return active?.roomId === roomId ? active : undefined;
}

export function beginRoomVisit(roomId: string, phase: 'nav-dispatch' | 'route-mount'): RoomVisit {
  if (phase === 'nav-dispatch' || !awaitingMount || active?.roomId !== roomId) {
    active = { roomId, visitId: ++serial };
    currentRun = [];
    startedAt = performance.now();
    reported = false;
  }
  awaitingMount = phase === 'nav-dispatch';
  markRoomOpen(active, phase, roomId);
  return active;
}
let successfulPagesSinceReport = 0;
const SUCCESS_SAMPLE_RATE = 8;

function observePage(durationMs: number, failed: boolean): void {
  // Preserve the mainline one-in-eight success sample; failures report at once.
  if (!failed && ++successfulPagesSinceReport < SUCCESS_SAMPLE_RATE) return;
  if (!failed) successfulPagesSinceReport = 0;
  const send = () => {
    void import('./room-page-observation').then(({ reportRoomPageObservation }) =>
      reportRoomPageObservation(durationMs, failed),
    () => undefined);
  };
  // A JS ready marker can precede native buffer commitment. Keep the
  // observation itself out of the measured Room's first frame.
  if (!failed && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(send));
  } else send();
}

function publish(): void {
  const snapshot = currentRun.slice();
  for (const listener of listeners) listener(snapshot);
}

/** Subscribe to the running trace. Returns an unsubscribe. */
export function observeRoomOpenTrace(
  listener: (run: readonly TraceMark[]) => void,
): () => void {
  listeners.push(listener);
  listener(currentRun.slice());
  return () => {
    listeners = listeners.filter((entry) => entry !== listener);
  };
}

/** True when this build was asked to report timings on screen. */
export function roomOpenTraceEnabled(): boolean {
  return !tracingOff();
}

export function markRoomOpen(visit: RoomVisit | undefined, phase: string, detail?: string, t = performance.now()): void {
  if (!visit || visit !== active) return;
  if (!reported && (phase === 'newest-js' || phase === 'room-read-error')) {
    reported = true;
    if (typeof process === 'undefined' || (process.env.NODE_ENV !== 'test' && !process.env.VITEST)) {
      observePage(Math.max(0, Math.min(600_000, Math.round(t - startedAt))), phase === 'room-read-error');
    }
  }
  if (tracingOff()) return;
  const mark: TraceMark = { ...visit, phase, t, ...(detail ? { detail } : {}) };
  currentRun.push(mark);
  publish();
  console.warn(`[ROOM_OPEN] ${JSON.stringify(mark)}`);
}

/**
 * The run as elapsed milliseconds from the first mark, which is what a reader
 * needs. Absolute timestamps say nothing without subtraction.
 */
export function roomOpenElapsed(
  run: readonly TraceMark[],
): Array<{ phase: string; ms: number; detail?: string }> {
  const first = run[0];
  if (!first) return [];
  return run.map((mark) => ({
    phase: mark.phase,
    ms: Math.round(mark.t - first.t),
    ...(mark.detail ? { detail: mark.detail } : {}),
  }));
}

/**
 * What the Room read actually carried, beside how long it took.
 *
 * A phase timing says the read was slow; it cannot say whether the weight was
 * messages, tool output, the member roster or the corner family. The message
 * window is already bounded at 30, so when a busy Room opens slower than a
 * quiet one the difference is in one of the other three, and this is the line
 * that names which.
 */
export function markRoomOpenWeight(visit: RoomVisit | undefined, view: {
  messages?: readonly unknown[];
  toolRows?: readonly unknown[];
  members?: readonly unknown[];
  corners?: readonly unknown[];
}): void {
  if (!visit || visit !== active || tracingOff()) return;
  let bytes: number | undefined;
  try {
    bytes = JSON.stringify(view).length;
  } catch {
    bytes = undefined;
  }
  const mark = {
      ...visit,
      phase: 'room-read-weight',
      t: performance.now(),
      messages: view.messages?.length ?? 0,
      toolRows: view.toolRows?.length ?? 0,
      members: view.members?.length ?? 0,
      corners: view.corners?.length ?? 0,
      ...(bytes === undefined ? {} : { bytes }),
  };
  currentRun.push({
    ...visit,
    phase: `read: ${mark.messages}m ${mark.toolRows}t ${mark.members}p ${mark.corners}c${
      bytes === undefined ? '' : ` ${Math.round(bytes / 1024)}kB`
    }`,
    t: mark.t,
  });
  publish();
  console.warn(`[ROOM_OPEN] ${JSON.stringify(mark)}`);
}
