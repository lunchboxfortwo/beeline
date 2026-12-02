

/** One spinner step, ~8 steps per second. */
export const SPINNER_STEP_MS = 125;

/**
 * The gerund shown while working, and its past tense on the settled line.
 * Picked once per turn (seeded by the turn's identity), never per tick.
 */
export const TURN_VERBS = [
  { gerund: 'Thinking', past: 'Thought' },
  { gerund: 'Working', past: 'Worked' },
  { gerund: 'Pondering', past: 'Pondered' },
  { gerund: 'Brewing', past: 'Brewed' },
  { gerund: 'Mulling', past: 'Mulled' },
] as const;

export type TurnVerb = (typeof TURN_VERBS)[number];

/** Small deterministic string hash (FNV-1a) — enough to spread verbs across turns. */
function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * One verb per turn: the same turn always renders the same verb on every
 * tick and on its settled line, and different turns differ.
 */
export function pickTurnVerb(turnKey: string): TurnVerb {
  return TURN_VERBS[hashString(turnKey) % TURN_VERBS.length]!;
}

/** Whole seconds elapsed since the receipt's server time, floored at zero. */
export function elapsedSeconds(startedAtMs: number, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000));
}

/** The live counter phase; only the exceptional stopping state needs a label. */
export type WorkingPhase = 'thinking' | 'stopping';

function formatElapsedDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** `Ns` below a minute, then `Nm Ns`; append stopping when requested. */
export function formatWorkingCounter(
  startedAtMs: number,
  nowMs: number,
  phase: WorkingPhase = 'thinking',
): string {
  const elapsed = elapsedSeconds(startedAtMs, nowMs);
  const duration = formatElapsedDuration(elapsed);
  return phase === 'stopping' ? `${duration} \u00b7 stopping` : duration;
}
