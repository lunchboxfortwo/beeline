import { commandGrantEscalations, commandGrantMatches, parseCommandGrantTarget, type CommandGrantRule } from '@beeline/api-contract/agent-grants';
import type { DaemonOperationMap } from '@beeline/api-contract/daemon';

type LiveGrant = DaemonOperationMap['listAgentGrants']['output']['grants'][number];

/** Pick the rule that matches: the approved argv equals the request, word for word. */
export function matchCommandGrant(
  grants: readonly LiveGrant[],
  workspaceId: string,
  argv: readonly string[],
): { grant: LiveGrant; rule: CommandGrantRule } | undefined {
  for (const grant of grants) {
    if (grant.kind !== 'command' || grant.workspaceId !== workspaceId) continue;
    let rule: CommandGrantRule;
    try {
      rule = parseCommandGrantTarget(grant.target);
    } catch {
      continue;
    }
    if (commandGrantMatches(rule, argv)) return { grant, rule };
  }
  return undefined;
}

/**
 * A broad approval: any argv and any script. A machine row (Always on the
 * paired machine) covers every room of its workspace; an older "This thread"
 * row covers its own thread. The server lists either only for a turn it
 * covers (same requester, that person's own request for a machine row, and a
 * live connection on the approved machine); the runner re-checks the room or
 * workspace. Neither names a secret, and a credential file still needs its
 * own approval. A run that asks for named secrets never rides a machine row.
 */
export function matchBroadCommandGrant(
  grants: readonly LiveGrant[],
  workspaceId: string,
  roomId: string,
  argv: readonly string[],
  stdin?: string,
  withSecrets = false,
): { grant: LiveGrant; rule: CommandGrantRule } | undefined {
  if (commandGrantEscalations(argv).includes('credential')) return undefined;
  const grant = grants.find(
    (candidate) =>
      candidate.kind === 'command' &&
      candidate.status === 'approved' &&
      candidate.workspaceId === workspaceId &&
      ((candidate.scope === 'machine' && !withSecrets) || (candidate.scope === 'thread' && candidate.roomId === roomId)),
  );
  return grant ? { grant, rule: { argv, ...(stdin !== undefined ? { stdin } : {}), secrets: [] } } : undefined;
}
