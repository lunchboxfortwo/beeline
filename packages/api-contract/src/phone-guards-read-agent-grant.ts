import type { AgentGrantView, GrantRequestCardView, WorkspaceMemberGrantView } from './agent-grant-views.js';
import { isAgentGrantKind, isAgentGrantStatus, isCommandGrantScript } from './agent-grants.js';
import { readThreadGrantFields } from './agent-grant-thread.js';
import { record, readIdentity, nonempty, uuid, integer, field, readList, hex64 } from './phone-guards.js';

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
