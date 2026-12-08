type ReviewerWakeStatus = 'unconfigured' | 'waiting' | 'dispatched';

/** Whether the configured reviewer can be / was woken for this corner's current check state. */
export function reviewerWakeFromFacts(input: {
  configuredReviewerId: string | null;
  reviewerHandle: string | null;
  /** The live GitHub check verdict for this head, never the stored lifecycle. */
  checks: string | undefined;
  /** The live CI gate verdict for this head (equals `checks` when no base-branch rule exists). */
  gateChecks?: string | undefined;
  /** The live GitHub mergeability verdict for this head, when known. */
  mergeability?: string | undefined;
  /** A review request was dispatched to the configured reviewer for this head. */
  reviewWoken: boolean;
  /** The stored cause recorded on the review wake command, when known. */
  wakeCause?: string | null;
}): { status: ReviewerWakeStatus; detail: string } {
  const label = input.reviewerHandle ? `@${input.reviewerHandle}` : 'the configured reviewer';
  if (!input.configuredReviewerId) {
    return {
      status: 'unconfigured',
      detail: 'No reviewer is configured for this corner, so no agent is woken for review.',
    };
  }
  if (input.reviewWoken) {
    const cause = input.wakeCause ?? undefined;
    const causeClause =
      cause === 'checks-passed'
        ? `The checks-passed transition woke ${label}`
        : cause === 'required-checks-passed'
          ? `Required checks passing woke ${label}`
          : cause === 'no-required-checks'
            ? `Review started for ${label} without waiting on checks (no required checks)`
            : cause === 'brief-revised'
              ? `A brief revision woke ${label}`
              : `A review turn was dispatched to ${label}`;
    if (cause === 'checks-passed' && input.checks === 'passed') {
      return { status: 'dispatched', detail: `${causeClause}.` };
    }
    const currentChecks =
      input.checks === 'passed'
        ? 'checks are currently passing'
        : input.checks === 'pending'
          ? 'checks are currently pending'
          : input.checks === 'failed'
            ? 'checks are currently failing'
            : 'current check state is unknown';
    return { status: 'dispatched', detail: `${causeClause}; ${currentChecks}.` };
  }
  if (input.mergeability === 'dirty') {
    return {
      status: 'waiting',
      detail: `The pull request has merge conflicts, so ${label} has not been woken yet.`,
    };
  }
  const waitingChecks = input.gateChecks ?? input.checks;
  if (waitingChecks === 'pending' || input.checks === 'pending') {
    return {
      status: 'waiting',
      detail: `Checks are still pending, so ${label} has not been woken yet.`,
    };
  }
  if (waitingChecks === 'failed' || input.checks === 'failed') {
    return {
      status: 'waiting',
      detail: `Checks are failing, so ${label} has not been woken yet.`,
    };
  }
  return {
    status: 'waiting',
    detail: `A review turn has not been dispatched to ${label} yet.`,
  };
}
