import type { AgentGrantKind, AgentGrantStatus, CommandGrantScript } from './agent-grants.js';
import type { RoomViewIdentity } from './phone-types.js';

/**
 * A "This thread" offer and outcome on a command card. `thread` names the
 * open thread the request came from, on a machine with a known ID; `scope`
 * is 'thread' once the owner approved the row for that thread only.
 */
export type ThreadGrantFields = {
  readonly thread?: string;
  readonly scope?: 'thread';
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
    /** 'thread': listed only to a turn in its own open thread, same requester and machine. */
    readonly scope?: 'thread';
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
