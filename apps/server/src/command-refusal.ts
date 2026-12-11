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

export class CornerReviewerAuthorError extends CommandRefusalError {
  constructor() {
    super('reviewer must be independent: a PR commit author cannot review its own work', 409);
  }
}

/** Refusals for a cancelled turn keep this prefix; status mapping and helpers match on it. */
export const CANCELLED_TURN_PREFIX = 'command turn cancelled';

const CANCELLED_TURN_CAUSES = new Map([
  ['stop', 'a person or agent stopped this turn'],
  ['person_stop', 'a person or agent stopped this turn'],
  ['stale_review_head', 'the pull request has a newer commit; a new review turn has your work'],
  ['corner_close', 'this thread was closed'],
]);

/** Tell the agent why its turn was cancelled, so it stops instead of retrying or reporting a bug. */
export function cancelledTurnMessage(reason?: string | null): string {
  const cause = CANCELLED_TURN_CAUSES.get(reason ?? '') ?? 'the server ended this turn';
  return `${CANCELLED_TURN_PREFIX}: ${cause}. End this turn now; do not retry.`;
}

// A report concerns the cancellation only when it ties the failure to this turn ending, or to its stored reason.
const TURN_ENDED_REPORT = /turn (?:was )?cancell?ed|\b(?:my|this|the current) turn (?:was |has |had |got )?(?:ended|cancell?ed|stopped)/i;
const CANCEL_REPORTS = new Map([
  ['corner_close', /\b(?:this|my|the|current) (?:thread|corner) (?:was |got |is |has been |had )?closed\b/i],
  ['stale_review_head', /newer commit.*\breview\b|\breview\b.*(?:newer commit|superseded)/i],
  ['stop', /\bstopped (?:this|my|the current) turn\b/i],
  ['person_stop', /\bstopped (?:this|my|the current) turn\b/i],
]);

/** Whether a feedback report from a cancelled turn is about that cancellation, not an unrelated fault. */
export function reportsCancellation(reason: string | null, text: string): boolean {
  return TURN_ENDED_REPORT.test(text) || CANCEL_REPORTS.get(reason ?? '')?.test(text) === true;
}
