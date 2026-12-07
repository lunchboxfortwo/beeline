import { isAgentGrantKind, isAgentGrantStatus, isCommandGrantScript, type AgentGrantKind, type AgentGrantStatus, type CommandGrantScript } from './agent-grants.js';
import type { RoomViewIdentity } from './phone-types.js';
import { record, readIdentity, nonempty, uuid, integer, field, readList, hex64 } from './phone-guards.js';

/**
 * The broad offers and outcome on a command card. `thread` names the open
 * thread the request came from, on a machine with a known ID. `allowOnMachine`
 * is the server's verdict that the request came from the agent owner's own
 * turn over a live connection that proved the paired machine; the card offers
 * "Allow on <machine>" only then. `scope` records what the owner approved.
 */
export type ThreadGrantFields = {
  readonly thread?: string;
  readonly allowOnMachine?: true;
  readonly scope?: 'thread' | 'machine';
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
     * 'machine': listed only to the owner's own turn in this workspace, over a
     * live connection that proves the paired machine ID and key it was approved for.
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

/** The one "This thread" eligibility rule for the card, the offer and the decision: both names nonblank by `.trim()`. */
export function namesThreadAndMachine(thread: unknown, machine: unknown): boolean {
  return typeof thread === 'string' && thread.trim() !== '' && typeof machine === 'string' && machine.trim() !== '';
}

/** The settled line on a card approved for one thread. */
export const THREAD_GRANT_SETTLED_LABEL = 'Allowed for this thread';

/** The one line beside the "This thread" choice. */
export function threadGrantChoiceLine(grant: { agentName: string; machine: string; thread: string }): string {
  const agent = grant.agentName.replace(/^@/, '');
  return `Allow @${agent} to run other commands, including new scripts, on ${grant.machine.trim()} in ${grant.thread} until it closes.`;
}

/** The settled line on a card approved for one machine. */
export function machineGrantSettledLabel(machine: string | undefined): string {
  return machine?.trim() ? `Allowed on ${machine.trim()}` : 'Allowed on this machine';
}

/** The primary button on a command card the owner may approve for one machine. */
export function machineGrantChoiceLabel(machine: string): string {
  return `Allow on ${machine.trim()}`;
}

/**
 * The one line beside "Allow on <machine>". It states the real reach: any code
 * the agent runs there has that machine user's access, so it never promises
 * that a script cannot read a credential file.
 */
export function machineGrantChoiceLine(grant: { agentName: string; machine: string }): string {
  const agent = grant.agentName.replace(/^@/, '');
  return `@${agent} can run any command or script on ${grant.machine.trim()} for you, as its user there, until you revoke it.`;
}

/** The thread and machine offers and scope a command card carries, read from untrusted card JSON. */
export function readThreadGrantFields(item: Record<string, unknown>): ThreadGrantFields {
  return {
    ...(typeof item.thread === 'string' && item.thread.trim() ? { thread: item.thread } : {}),
    ...(item.allowOnMachine === true ? { allowOnMachine: true as const } : {}),
    ...(item.scope === 'thread' || item.scope === 'machine' ? { scope: item.scope } : {}),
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
