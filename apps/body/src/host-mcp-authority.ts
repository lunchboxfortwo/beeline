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

function group(
  policy: HostMcpOperationPolicy,
  names: readonly string[],
): Record<string, HostMcpOperationPolicy> {
  return Object.fromEntries(names.map((name) => [name, policy]));
}

/**
 * Exhaustive allowlist of daemon operations reachable from a sandboxed agent's
 * host capability endpoint. Daemon-control operations (startAgentTurn,
 * getDaemonBootstrap, issueCornerGitHubToken, etc.) are intentionally absent.
 */
export const HOST_MCP_OPERATIONS: Readonly<Record<string, HostMcpOperationPolicy>> = Object.freeze({
  message: p('all', 'bound-place', false, { stampResetId: true }),
  postRoomMessage: p('all', 'bound-place', true, { stampInvocation: true }),
  approveCornerMerge: p('reviewer', 'bound-place', true, { cornerBound: 'always', stampInvocation: true }),
  becomeImplementer: p('non-reviewer', 'commander-target', true, { cornerBound: 'corner-role' }),
  getAgentUsage: p('all', 'agent-self', false),
  ...group(p('non-reviewer', 'bound-place', true, { operatorOnly: true }), [
    'sendOperatorSystemDm', 'readOperatorSystemDm',
  ]),
  ...group(p('non-reviewer', 'commander-target', true), [
    'createCorner', 'reviseCornerBrief', 'renameCorner', 'archiveCorner',
    'setCornerHold', 'stopAgentTurn', 'updateWorkItem',
  ]),
  ...group(p('all', 'bound-place', true), [
    'postAgentAttachment', 'closeAgentAsk', 'reportFeedback',
    'getWalletToolState', 'getWalletToolBalance', 'getWalletToolChains',
    'getWalletToolHistory', 'getWalletToolQuote', 'retrieveLinkSpendRequest',
    'readAgentWorkbench', 'authorizeResourceCall', 'authorizeSquireCall',
    'postSquireApproval', 'postSquireLoginWall',
  ]),
  ...group(p('all', 'bound-place', false), [
    'getWorkflowRun', 'searchInstitutionalHistory', 'listAgentGrantRequests',
    'listAppTools', 'listAgentSchedules', 'listEventSubscriptions',
    'listAgentSubscriptions', 'listServiceSubscriptionEvents',
    'getAgentAvatar', 'listRooms',
  ]),
  ...group(p('all', 'workspace-place', true), [
    'loadWorkspaceSkill', 'searchInstitutionalMemory',
    'reportInstitutionalMemoryUsed', 'findConnectors',
  ]),
  ...group(p('non-reviewer', 'workspace-place', true), [
    'saveSkill', 'deleteSkill', 'saveWorkflow', 'archiveWorkflow',
    'saveInstitutionalMemory', 'updateInstitutionalMemory', 'deleteInstitutionalMemory',
  ]),
  ...group(p('non-reviewer', 'bound-place', true), [
    'dispatchRoomWorkflow', 'notifyFeedbackFixed', 'startWorkflow',
    'cancelWorkflowRun', 'handoff', 'assignWorkflowRole',
    'walletPay', 'walletSwap', 'walletContractCall', 'walletSignTypedData',
    'createLinkSpendRequest', 'requestAgentGrant', 'offerConnector', 'connect',
    'executeAppTool', 'createAgentSchedule', 'updateAgentSchedule',
    'deleteAgentSchedule', 'setEventSubscriptions', 'createAgentSubscription',
    'deleteAgentSubscription', 'setAgentWakePaused', 'openRoomPoll',
    'askRoomChoice', 'reactToRoomMessage', 'postRoomEvent',
    'postAgentAvatar', 'postVaultSaveCard', 'postComputerSession',
    'endComputerSession', 'postStarterGame', 'postStarterWelcome',
    'postRoomInvite', 'postRepositoryOnboarding',
  ]),
  ...group(p('all', 'cross-place-read', false), [
    'listReachableCorners', 'listRoomMembers', 'listWorkItems',
    'getRoomMessage', 'getRoomConversation', 'getCornerRestoreState',
    'getPrChecksStatus', 'readCornerPullRequest', 'listCornerBriefRevisions',
    'getRoomAuthority', 'getRoomRepositoryState',
  ]),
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
