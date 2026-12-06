import type { ThreadGrantFields } from './agent-grant-views.js';

/** The settled line on a card approved for one thread. */
export const THREAD_GRANT_SETTLED_LABEL = 'Allowed for this thread';

/** The one line beside the "This thread" choice. */
export function threadGrantChoiceLine(grant: { agentName: string; machine?: string; thread: string }): string {
  const agent = grant.agentName.replace(/^@/, '');
  const machine = grant.machine?.trim();
  return `Allow @${agent} to run other commands, including new scripts, ${machine ? `on ${machine} ` : ''}in ${grant.thread} until it closes.`;
}

/** The thread offer and scope a command card carries, read from untrusted card JSON. */
export function readThreadGrantFields(item: Record<string, unknown>): ThreadGrantFields {
  return {
    ...(typeof item.thread === 'string' && item.thread.trim() ? { thread: item.thread } : {}),
    ...(item.scope === 'thread' ? { scope: 'thread' as const } : {}),
  };
}
