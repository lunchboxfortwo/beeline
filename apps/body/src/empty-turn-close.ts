import type { Answer } from './place-session.js';

/** Older servers close an empty turn only through this reason and show it as a
 * failure card; current servers recognize it and close the turn quietly. */
export const LEGACY_EMPTY_TURN_REASON = 'Agent harness ended without a public answer';

/** Stops that mean the harness did not finish its turn successfully. */
const UNSUCCESSFUL_STOPS = new Set(['cancelled', 'refusal', 'error']);

/**
 * How a finished turn closes its request. A successful turn without text
 * closes quietly; refusals and errors stay failures; a cancel closes as is.
 */
export function turnClosing(answer: Pick<Answer, 'text' | 'stopReason' | 'providerError'>): {
  failureReason?: string;
  silentCompletion: boolean;
} {
  const { providerError } = answer;
  const empty = !providerError && !answer.text;
  const silentCompletion = empty && !UNSUCCESSFUL_STOPS.has(answer.stopReason);
  const failureReason = providerError?.message ?? (
    silentCompletion ? LEGACY_EMPTY_TURN_REASON
      : empty && answer.stopReason !== 'cancelled' ? `Agent harness stopped (${answer.stopReason})` : undefined);
  return { ...(failureReason ? { failureReason } : {}), silentCompletion };
}
