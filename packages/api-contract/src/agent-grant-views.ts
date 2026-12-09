import { isAgentGrantKind, isAgentGrantStatus, isCommandGrantScript, type AgentGrantDecision, type AgentGrantKind, type AgentGrantStatus, type CommandGrantScript } from './agent-grants.js';
import type { RoomViewIdentity } from './phone-types.js';
import { record, readIdentity, nonempty, uuid, integer, field, readList, hex64 } from './phone-guards.js';

/**
 * The reach of an approved command row: 'machine' covers any command from the
 * agent on one paired machine for one requester; 'thread' is a row from the
 * retired "This thread" choice, valid until its thread closes. Absent means
 * one exact command.
 */
export type ThreadGrantFields = {
  readonly scope?: 'thread' | 'machine';
  /** The server's verdict that Always on this pending ask covers any command on `machine`. */
  readonly alwaysCoversMachine?: true;
};

/** One line of a grant card and one row of the agent profile's grant list. */
export type AgentGrantView = ThreadGrantFields & {
  readonly grantId: string;
  readonly kind: AgentGrantKind;
  readonly target: string;
  /** Product name for a connection-install permission; never an authority target. */
  readonly appName?: string;
  readonly purpose?: string;
  readonly action?: string;
  readonly touches?: string;
  readonly capabilities?: string;
  readonly machine?: string;
  readonly reason: string;
  readonly status: AgentGrantStatus;
  readonly requestedBy: RoomViewIdentity;
  readonly decidedBy?: RoomViewIdentity;
  readonly roomId: string;
  /** Absolute Unix timestamps in seconds. */
  readonly createdAt: number;
  readonly decidedAt?: number;
  readonly expiresAt?: number;
  /** True when approved under yolo without a card. */
  readonly auto: boolean;
  /**
   * For an interpreter command, the script the approval is bound to: the card
   * shows these bytes and the runner refuses if the file no longer hashes to
   * them (C94).
   */
  readonly script?: CommandGrantScript;
};


/** A settled grant attributed to one agent owned by a Workspace member. */
export type WorkspaceMemberGrantView = AgentGrantView & {
  readonly roomName?: string;
  readonly agent: RoomViewIdentity;
};


export type GrantRequestCardView = {
  readonly agent: RoomViewIdentity;
  readonly owner: RoomViewIdentity;
  readonly requester: RoomViewIdentity;
  readonly grants: readonly AgentGrantView[];
  /** The message that caused a Squire route ask, when this card is in the owner's @System DM. */
  readonly sourceRoomId?: string;
  readonly sourceMessageId?: string;
};

/** Every live (approved or once, unexpired) grant of this agent, for the rule runner. */
export type AgentGrantListResult = {
  readonly grants: readonly {
    readonly grantId: string;
    readonly workspaceId: string;
    readonly roomId: string;
    readonly kind: AgentGrantKind;
    readonly target: string;
    readonly capabilities?: string;
    readonly status: AgentGrantStatus;
    readonly requestedBy: string;
    readonly requestedByName?: string;
    readonly expiresAt?: number;
    /**
     * 'thread': listed only to a turn in its own open thread, same requester and machine.
     * 'machine': listed only to its requester's own turn, in any workspace (reported
     * as the turn's workspace), over a live connection that proves the paired
     * machine ID and key it was approved for.
     */
    readonly scope?: 'thread' | 'machine';
    /** The script bytes this approval was bound to, for the runner's re-check. */
    readonly script?: CommandGrantScript;
  }[];
};

/** One grant row for the agent's own inspection (`list_grants`), never authority. */
export type AgentGrantRequestView = {
  readonly grantId: string;
  /** Present when inspecting the implementer's grant as a corner reviewer. */
  readonly agentId?: string;
  readonly workspaceId: string;
  readonly roomId: string;
  readonly kind: AgentGrantKind;
  readonly target: string;
  readonly reason: string;
  readonly status: AgentGrantStatus;
  /** True when yolo approved it on the spot with no card. */
  readonly auto: boolean;
  readonly requestedBy: string;
  readonly requestedByName?: string;
  /** Absolute Unix seconds when the request was raised. */
  readonly createdAt: number;
  readonly expiresAt?: number;
};

/** Every grant this agent raised, pending and live, for inspection. */
export type AgentGrantRequestListResult = {
  readonly grants: readonly AgentGrantRequestView[];
};

/**
 * Always on a command from the paired machine covers any command from that
 * agent, for that requester, on that machine, until revoked; a secret or
 * credential file keeps its own ask. Phones from the previous release may
 * still send the retired "This thread" or "Allow on <machine>" choices; they
 * mean Always. Remove after one release. Returns undefined for an unknown value.
 */
export function readAgentGrantDecision(value: unknown): AgentGrantDecision | undefined {
  if (value === 'always' || value === 'once' || value === 'deny') return value;
  return value === 'thread' || value === 'machine' ? 'always' : undefined;
}

/**
 * The line beside Always on an ask it extends to the machine. It states the
 * real reach: code the agent runs there has that machine user's access.
 */
export function alwaysMachineLine(grant: { agentName: string; machine?: string; requesterName?: string }): string {
  const forWhom = grant.requesterName ? `@${grant.requesterName.replace(/^@/, '')}` : 'you';
  return `Always lets @${grant.agentName.replace(/^@/, '')} run any command or script on ${grant.machine?.trim() || 'this machine'} for ${forWhom}, in every workspace, as its user there, until you revoke it.`;
}

/** The settled line on a card approved for one thread (cards from before the three-button card). */
export const THREAD_GRANT_SETTLED_LABEL = 'Allowed for this thread';

/** The settled line on a card approved for one machine (cards from before the three-button card). */
export function machineGrantSettledLabel(machine: string | undefined): string {
  return machine?.trim() ? `Allowed on ${machine.trim()}` : 'Allowed on this machine';
}

/** The scope a command card or grant row records, read from untrusted card JSON. */
export function readThreadGrantFields(item: Record<string, unknown>): ThreadGrantFields {
  return {
    ...(item.scope === 'thread' || item.scope === 'machine' ? { scope: item.scope } : {}),
    // A card from before the three-button card carries the old server's verdict as allowOnMachine.
    ...(item.alwaysCoversMachine === true || item.allowOnMachine === true ? { alwaysCoversMachine: true as const } : {}),
  };
}

export function readAgentGrantView(value: unknown): AgentGrantView | null {
  const item = record(value);
  const requestedBy = readIdentity(item?.requestedBy);
  if (
    !item ||
    !nonempty(item.grantId) ||
    !isAgentGrantKind(item.kind) ||
    typeof item.target !== 'string' ||
    typeof item.reason !== 'string' ||
    !isAgentGrantStatus(item.status) ||
    !requestedBy ||
    !uuid(item.roomId) ||
    !integer(item.createdAt) ||
    typeof item.auto !== 'boolean'
  ) {
    return null;
  }
  const decidedBy = readIdentity(item.decidedBy);
  return {
    grantId: item.grantId,
    kind: item.kind,
    target: item.target,
    ...field('appName', nonempty(item.appName) ? item.appName : undefined),
    ...field('action', nonempty(item.action) ? item.action : undefined),
    ...field('purpose', nonempty(item.purpose) && item.purpose.length <= 240 ? item.purpose : undefined),
    ...field('touches', nonempty(item.touches) && item.touches.length <= 240 ? item.touches : undefined),
    ...field('capabilities', nonempty(item.capabilities) && item.capabilities.length <= 240 ? item.capabilities : undefined),
    ...field('machine', nonempty(item.machine) ? item.machine : undefined),
    ...(item.kind === 'command' ? readThreadGrantFields(item) : {}),
    reason: item.reason,
    status: item.status,
    requestedBy,
    roomId: item.roomId,
    createdAt: item.createdAt,
    auto: item.auto,
    ...field('decidedBy', decidedBy ?? undefined),
    ...field('decidedAt', integer(item.decidedAt) ? item.decidedAt : undefined),
    ...field('expiresAt', integer(item.expiresAt) ? item.expiresAt : undefined),
    ...field('script', isCommandGrantScript(item.script) ? item.script : undefined),
  };
}


export function readWorkspaceMemberGrantView(value: unknown): WorkspaceMemberGrantView | null {
  const item = record(value);
  const grant = readAgentGrantView(value);
  const agent = readIdentity(item?.agent);
  if (!grant || !agent || agent.kind !== 'agent') return null;
  return { ...grant, agent, ...field('roomName', typeof item?.roomName === 'string' ? item.roomName : undefined) };
}


export function readGrantRequest(value: unknown): GrantRequestCardView | null {
  const item = record(value);
  const agent = readIdentity(item?.agent);
  const owner = readIdentity(item?.owner);
  const requester = readIdentity(item?.requester);
  const grants = readList(item?.grants, readAgentGrantView);
  if (
    !item ||
    !agent ||
    agent.kind !== 'agent' ||
    !owner ||
    owner.kind !== 'human' ||
    !requester ||
    !grants ||
    grants.length === 0
  ) {
    return null;
  }
  return {
    agent,
    owner,
    requester,
    grants,
    ...(uuid(item.sourceRoomId) && hex64(item.sourceMessageId)
      ? { sourceRoomId: item.sourceRoomId, sourceMessageId: item.sourceMessageId }
      : {}),
  };
}
