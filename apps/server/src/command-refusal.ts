/** An expected caller refusal; capture boundaries must leave its response intact. */
export class ExpectedRefusalError extends Error {}

export class ClientAbortError extends ExpectedRefusalError {
  readonly status = 499;
  constructor(message = 'client closed request') {
    super(message);
    this.name = 'ClientAbortError';
  }
}

export class CommandRefusalError extends ExpectedRefusalError {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 410 | 429,
  ) {
    super(message);
  }
}

export class PhoneOperationError extends ExpectedRefusalError {
  constructor(readonly status: number, readonly payload: Record<string, unknown>) {
    super(String(payload.error ?? payload.status ?? 'request failed'));
  }
}

/** Refusals for a cancelled turn keep this prefix; status mapping and helpers match on it. */
export const CANCELLED_TURN_PREFIX = 'command turn cancelled';

const CANCELLED_TURN_CAUSES: Readonly<Record<string, string>> = {
  stop: 'a person or agent stopped this turn',
  person_stop: 'a person or agent stopped this turn',
  stale_review_head: 'the pull request has a newer commit; a new review turn has your work',
  corner_close: 'this thread was closed',
};

/** Tell the agent why its turn was cancelled, so it stops instead of retrying or reporting a bug. */
export function cancelledTurnMessage(reason?: string | null): string {
  const cause = (reason && CANCELLED_TURN_CAUSES[reason]) ?? 'the server ended this turn';
  return `${CANCELLED_TURN_PREFIX}: ${cause}. End this turn now; do not retry.`;
}
