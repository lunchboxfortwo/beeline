import { AGENT_REACHABLE_HORIZON_MS } from '@beeline/api-contract/agent-access';
import type { RoomViewAgentTurn } from '@beeline/api-contract/phone';

export const AGENT_PRESENCE_STALE_MS = AGENT_REACHABLE_HORIZON_MS;
export const AGENT_PRESENCE_DORMANT_MS = 24 * 60 * 60_000;

export type RoomAgentPresence = {
  agentPubkey: string;
  status: 'online' | 'offline';
  /** Unix seconds on the wire and in RoomView; convert only when comparing with Date.now(). */
  observedAt: number;
  /** A live helper connection holds this presence: online until the server says otherwise. */
  held?: boolean;
};

/** Keep the newest signal; an explicit offline marker wins a same-second tie. */
function newerAgentPresence(
  current: RoomAgentPresence | undefined,
  incoming: RoomAgentPresence,
): RoomAgentPresence {
  if (!current || incoming.observedAt > current.observedAt) return incoming;
  if (incoming.observedAt === current.observedAt && incoming.status === 'offline') {
    return incoming;
  }
  return current;
}

export function nextAgentPresenceTransitionAt(
  presences: Readonly<Record<string, RoomAgentPresence>>,
  now = Date.now(),
): number | undefined {
  let next: number | undefined;
  for (const presence of Object.values(presences)) {
    const observedAt = presence.observedAt * 1_000;
    const deadlines = [
      ...(presence.status === 'online' && !presence.held ? [observedAt + AGENT_PRESENCE_STALE_MS] : []),
      observedAt + AGENT_PRESENCE_DORMANT_MS,
    ];
    for (const deadline of deadlines) {
      if (!Number.isFinite(deadline) || deadline <= now) continue;
      next = next === undefined ? deadline : Math.min(next, deadline);
    }
  }
  return next;
}

/** Working/terminal state comes from committed server lifecycle projections. */
export function isAgentTurnActive(turn: RoomViewAgentTurn): boolean {
  return turn.status === 'working';
}

export function mergeAgentPresence(
  current: Readonly<Record<string, RoomAgentPresence>>,
  incoming: RoomAgentPresence,
): Record<string, RoomAgentPresence> {
  const next = newerAgentPresence(current[incoming.agentPubkey], incoming);
  if (next === current[incoming.agentPubkey]) return current as Record<string, RoomAgentPresence>;
  return { ...current, [incoming.agentPubkey]: next };
}

/** A server refetch may race a newer availability transition; newest time wins. */
export function mergeAgentPresenceBatch(
  current: Readonly<Record<string, RoomAgentPresence>>,
  incoming: readonly RoomAgentPresence[],
): Record<string, RoomAgentPresence> {
  return incoming.reduce(mergeAgentPresence, current as Record<string, RoomAgentPresence>);
}
