import type { AgentCommand } from '@beeline/api-contract/daemon';
import { cornerReviewerInstruction } from './prompt-assembly.js';

const handle = (value: string) => `@${value.replace(/^@/, '')}`;

/**
 * Which role this agent holds in the thread, said on every thread wake. The
 * server derives the role from the thread's recorded implementer and
 * configured reviewer; an agent that is both gets the implementer role.
 * A reviewer's review wake also names the exact PR, head and brief revision,
 * read when the queue was delivered.
 */
export function threadRolePrompt(threadRole: NonNullable<AgentCommand['threadRole']>): string {
  const line = threadRole.role === 'implementer'
    ? `In this thread you are the implementer${threadRole.reviewerHandle ? `; ${handle(threadRole.reviewerHandle)} is the reviewer` : ''}.`
    : `In this thread you are the reviewer${threadRole.implementerHandle ? `; ${handle(threadRole.implementerHandle)} is the implementer` : ''}.`;
  const review = threadRole.role === 'reviewer' ? threadRole.review : undefined;
  if (!review) return line;
  return `${line}\n${cornerReviewerInstruction({
    isReviewer: true,
    pullRequestNumber: review.pullRequestNumber,
    headSha: review.headSha,
    ...(review.briefRevision ? { briefRevision: review.briefRevision } : {}),
  })}`;
}
