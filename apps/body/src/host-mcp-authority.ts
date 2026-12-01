import type { HostMcpCapability, HostMcpRole } from './grant-runner-server.js';

export class HostMcpAuthError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 403 = 403,
  ) {
    super(message);
    this.name = 'HostMcpAuthError';
  }
}

type RolePolicy = 'all' | 'reviewer' | 'non-reviewer';
type PlaceScope = 'bound-place' | 'workspace-place' | 'commander-target' | 'agent-self' | 'cross-place-read';

interface HostMcpOperationPolicy {
  readonly roles: RolePolicy;
  readonly scope: PlaceScope;
  readonly usesCommand: boolean;
  readonly operatorOnly?: boolean;
  readonly cornerBound?: 'always' | 'corner-role';
  readonly stampInvocation?: boolean;
  readonly stampResetId?: boolean;
}

const p = (
  roles: RolePolicy,
  scope: PlaceScope,
  usesCommand: boolean,
  extra: Partial<Pick<HostMcpOperationPolicy, 'operatorOnly' | 'cornerBound' | 'stampInvocation' | 'stampResetId'>> = {},
): HostMcpOperationPolicy => ({ roles, scope, usesCommand, ...extra });

/**
 * Exhaustive allowlist of daemon operations reachable from a sandboxed agent's
 * host capability endpoint. Daemon-control operations (startAgentTurn,
 * getDaemonBootstrap, issueCornerGitHubToken, etc.) are intentionally absent.
 */
export const HOST_MCP_OPERATIONS: Readonly<Record<string, HostMcpOperationPolicy>> = Object.freeze({
  // Conversational & turn delivery
  message: p('all', 'bound-place', false, { stampResetId: true }),
  postRoomMessage: p('all', 'bound-place', true, { stampInvocation: true }),
  postAgentAttachment: p('all', 'bound-place', true),
  closeAgentAsk: p('all', 'bound-place', true),

  // Review approval — strictly reviewer role, strictly bound to its own thread
  approveCornerMerge: p('reviewer', 'bound-place', true, { cornerBound: 'always', stampInvocation: true }),

  // Thread lifecycle & commander actions — never allowed on read-only review turns
  becomeImplementer: p('non-reviewer', 'commander-target', true, { cornerBound: 'corner-role' }),
  createCorner: p('non-reviewer', 'commander-target', true),
  reviseCornerBrief: p('non-reviewer', 'commander-target', true),
  renameCorner: p('non-reviewer', 'commander-target', true),
  archiveCorner: p('non-reviewer', 'commander-target', true),
  setCornerHold: p('non-reviewer', 'commander-target', true),
  stopAgentTurn: p('non-reviewer', 'commander-target', true),
  updateWorkItem: p('non-reviewer', 'commander-target', true),
  dispatchRoomWorkflow: p('non-reviewer', 'bound-place', true),

  // Operator-only System DM tools
  sendOperatorSystemDm: p('non-reviewer', 'bound-place', true, { operatorOnly: true }),
  readOperatorSystemDm: p('non-reviewer', 'bound-place', true, { operatorOnly: true }),

  // Feedback
  reportFeedback: p('all', 'bound-place', true),
  notifyFeedbackFixed: p('non-reviewer', 'bound-place', true),

  // Workspace procedures, skills, workflows & institutional memory
  loadWorkspaceSkill: p('all', 'workspace-place', true),
  saveSkill: p('non-reviewer', 'workspace-place', true),
  deleteSkill: p('non-reviewer', 'workspace-place', true),
  saveWorkflow: p('non-reviewer', 'workspace-place', true),
  archiveWorkflow: p('non-reviewer', 'workspace-place', true),
  startWorkflow: p('non-reviewer', 'bound-place', true),
  getWorkflowRun: p('all', 'bound-place', false),
  cancelWorkflowRun: p('non-reviewer', 'bound-place', true),
  handoff: p('non-reviewer', 'bound-place', true),
  assignWorkflowRole: p('non-reviewer', 'bound-place', true),
  searchInstitutionalHistory: p('all', 'bound-place', false),
  searchInstitutionalMemory: p('all', 'workspace-place', true),
  saveInstitutionalMemory: p('non-reviewer', 'workspace-place', true),
  updateInstitutionalMemory: p('non-reviewer', 'workspace-place', true),
  deleteInstitutionalMemory: p('non-reviewer', 'workspace-place', true),
  reportInstitutionalMemoryUsed: p('all', 'workspace-place', true),

  // Wallet (reads allowed across roles; spends/signing blocked on review turns)
  getWalletToolState: p('all', 'bound-place', true),
  getWalletToolBalance: p('all', 'bound-place', true),
  getWalletToolChains: p('all', 'bound-place', true),
  getWalletToolHistory: p('all', 'bound-place', true),
  getWalletToolQuote: p('all', 'bound-place', true),
  retrieveLinkSpendRequest: p('all', 'bound-place', true),
  walletPay: p('non-reviewer', 'bound-place', true),
  walletSwap: p('non-reviewer', 'bound-place', true),
  walletContractCall: p('non-reviewer', 'bound-place', true),
  walletSignTypedData: p('non-reviewer', 'bound-place', true),
  createLinkSpendRequest: p('non-reviewer', 'bound-place', true),

  // Grants, connectors, apps, Squire & resource facade authorization
  requestAgentGrant: p('non-reviewer', 'bound-place', true),
  listAgentGrantRequests: p('all', 'bound-place', false),
  readAgentWorkbench: p('all', 'bound-place', true),
  offerConnector: p('non-reviewer', 'bound-place', true),
  connect: p('non-reviewer', 'bound-place', true),
  findConnectors: p('all', 'workspace-place', true),
  listAppTools: p('all', 'bound-place', false),
  executeAppTool: p('non-reviewer', 'bound-place', true),
  authorizeResourceCall: p('all', 'bound-place', true),
  authorizeSquireCall: p('all', 'bound-place', true),
  postSquireApproval: p('all', 'bound-place', true),
  postSquireLoginWall: p('all', 'bound-place', true),

  // Schedules, subscriptions & room interactions
  createAgentSchedule: p('non-reviewer', 'bound-place', true),
  updateAgentSchedule: p('non-reviewer', 'bound-place', true),
  deleteAgentSchedule: p('non-reviewer', 'bound-place', true),
  listAgentSchedules: p('all', 'bound-place', false),
  setEventSubscriptions: p('non-reviewer', 'bound-place', true),
  listEventSubscriptions: p('all', 'bound-place', false),
  createAgentSubscription: p('non-reviewer', 'bound-place', true),
  deleteAgentSubscription: p('non-reviewer', 'bound-place', true),
  listAgentSubscriptions: p('all', 'bound-place', false),
  listServiceSubscriptionEvents: p('all', 'bound-place', false),
  setAgentWakePaused: p('non-reviewer', 'bound-place', true),
  openRoomPoll: p('non-reviewer', 'bound-place', true),
  askRoomChoice: p('non-reviewer', 'bound-place', true),
  reactToRoomMessage: p('non-reviewer', 'bound-place', true),
  postRoomEvent: p('non-reviewer', 'bound-place', true),

  // Avatar, vault, browser share & onboarding cards
  getAgentAvatar: p('all', 'bound-place', false),
  postAgentAvatar: p('non-reviewer', 'bound-place', true),
  postVaultSaveCard: p('non-reviewer', 'bound-place', true),
  postComputerSession: p('non-reviewer', 'bound-place', true),
  endComputerSession: p('non-reviewer', 'bound-place', true),
  postStarterGame: p('non-reviewer', 'bound-place', true),
  postStarterWelcome: p('non-reviewer', 'bound-place', true),
  postRoomInvite: p('non-reviewer', 'bound-place', true),
  postRepositoryOnboarding: p('non-reviewer', 'bound-place', true),

  // Self usage & read-only cross-place inspection
  getAgentUsage: p('all', 'agent-self', false),
  listRooms: p('all', 'bound-place', false),
  listReachableCorners: p('all', 'cross-place-read', false),
  listRoomMembers: p('all', 'cross-place-read', false),
  listWorkItems: p('all', 'cross-place-read', false),
  getRoomMessage: p('all', 'cross-place-read', false),
  getRoomConversation: p('all', 'cross-place-read', false),
  getCornerRestoreState: p('all', 'cross-place-read', false),
  getPrChecksStatus: p('all', 'cross-place-read', false),
  readCornerPullRequest: p('all', 'cross-place-read', false),
  listCornerBriefRevisions: p('all', 'cross-place-read', false),
  getRoomAuthority: p('all', 'cross-place-read', false),
  getRoomRepositoryState: p('all', 'cross-place-read', false),
});

export interface ActiveTurnAuthority {
  readonly resetId?: string;
  readonly resolveCommand?: (requestId?: string) => { id: string; roomId: string; turnRequestId: string } | undefined;
}

function roleAllows(policy: RolePolicy, role: HostMcpRole): boolean {
  if (policy === 'all') return true;
  if (policy === 'reviewer') return role === 'reviewer';
  return role !== 'reviewer';
}

function assertPlainObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new HostMcpAuthError('operation input must be an object', 403);
  return value as Record<string, unknown>;
}

/**
 * Enforces host-side operation allowlist, capability role surface, identity
 * binding, and place/turn scope before forwarding any sandbox MCP call with the
 * host daemon credential.
 */
export function authorizeHostMcpOperation(
  operation: string,
  rawInput: unknown,
  capability: HostMcpCapability,
  context: ActiveTurnAuthority,
  commandId?: string,
): { payload: Record<string, unknown>; commandId?: string } {
  const policy = HOST_MCP_OPERATIONS[operation];
  if (!policy) throw new HostMcpAuthError(`operation ${operation} is not permitted on host capability endpoint`, 403);
  if (!roleAllows(policy.roles, capability.role))
    throw new HostMcpAuthError(`operation ${operation} is not permitted for capability role ${capability.role}`, 403);
  if (policy.operatorOnly && capability.operatorAgent !== true)
    throw new HostMcpAuthError(`operation ${operation} requires operator agent capability`, 403);

  const input = assertPlainObject(rawInput);

  // Never allow spoofing another agent or principal identity.
  for (const field of ['agentId', 'principalId'] as const) {
    const supplied = input[field];
    if (supplied !== undefined && supplied !== capability.agentId)
      throw new HostMcpAuthError(`capability ${field} mismatch`, 403);
  }

  // Enforce place/room scope according to the operation's contract.
  const suppliedRoomId = typeof input.roomId === 'string' && input.roomId ? input.roomId : undefined;
  const suppliedCornerId = typeof input.cornerId === 'string' && input.cornerId ? input.cornerId : undefined;

  if (policy.scope === 'bound-place' || policy.scope === 'commander-target') {
    if (suppliedRoomId && suppliedRoomId !== capability.placeId)
      throw new HostMcpAuthError(`operation ${operation} is bound to place ${capability.placeId}`, 403);
  } else if (policy.scope === 'workspace-place') {
    const allowedRooms = new Set([capability.placeId, ...(capability.parentRoomId ? [capability.parentRoomId] : [])]);
    if (suppliedRoomId && !allowedRooms.has(suppliedRoomId))
      throw new HostMcpAuthError(`operation ${operation} is outside capability workspace place`, 403);
  }

  if (policy.cornerBound === 'always') {
    if (suppliedCornerId && suppliedCornerId !== capability.placeId)
      throw new HostMcpAuthError(`operation ${operation} is bound to thread ${capability.placeId}`, 403);
  } else if (policy.cornerBound === 'corner-role' && capability.role === 'corner') {
    if (suppliedCornerId && suppliedCornerId !== capability.placeId)
      throw new HostMcpAuthError(`operation ${operation} is bound to thread ${capability.placeId}`, 403);
  }

  // Resolve and bind active turn authority (requestId + commandId) on the host.
  const requestedRequestId = typeof input.requestId === 'string' && input.requestId ? input.requestId : undefined;
  const resolvedCommand = context.resolveCommand?.(requestedRequestId);
  if (requestedRequestId) {
    const matchesActive = resolvedCommand
      ? resolvedCommand.roomId === capability.placeId && resolvedCommand.turnRequestId === requestedRequestId
      : requestedRequestId === capability.requestId;
    if (!matchesActive) throw new HostMcpAuthError('capability request mismatch', 403);
  }
  if (commandId !== undefined) {
    if (resolvedCommand && resolvedCommand.id !== commandId)
      throw new HostMcpAuthError('capability command mismatch', 403);
  }

  const boundRequestId = resolvedCommand?.turnRequestId ?? capability.requestId;
  const boundCommandId = commandId ?? (policy.usesCommand ? resolvedCommand?.id : undefined);
  const payload: Record<string, unknown> = { ...input };

  // Strip caller-supplied invocation / resetId so only the host stamps them.
  delete payload.invocation;
  delete payload.resetId;

  if (policy.scope === 'bound-place' || policy.scope === 'commander-target') {
    payload.roomId = capability.placeId;
  } else if (policy.scope === 'workspace-place') {
    payload.roomId = policy.usesCommand ? capability.placeId : (suppliedRoomId ?? capability.placeId);
  } else if (policy.scope === 'agent-self') {
    payload.agentId = capability.agentId;
  }

  if (policy.cornerBound === 'always') {
    payload.cornerId = capability.placeId;
  }
  if (payload.agentId !== undefined) {
    payload.agentId = capability.agentId;
  }
  if (policy.usesCommand) {
    payload.requestId = boundRequestId;
  }
  if (policy.stampResetId) {
    payload.resetId = context.resetId ?? null;
  }
  if (policy.stampInvocation) {
    payload.invocation = { id: capability.invocationId, requestId: boundRequestId };
  }

  return { payload, ...(boundCommandId ? { commandId: boundCommandId } : {}) };
}

/** Enforces role and place binding for host-proxied Chromium browser sharing. */
export function authorizeHostBrowserShare(
  input: Record<string, unknown>,
  capability: HostMcpCapability,
): { roomId: string } {
  if (capability.role === 'reviewer')
    throw new HostMcpAuthError('browser share is not permitted for capability role reviewer', 403);
  const suppliedRoomId = typeof input.roomId === 'string' && input.roomId ? input.roomId : undefined;
  if (suppliedRoomId && suppliedRoomId !== capability.placeId)
    throw new HostMcpAuthError(`browser share is bound to place ${capability.placeId}`, 403);
  return { roomId: capability.placeId };
}
