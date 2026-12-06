import { readMemberDelivery } from './mcp-delivery.js';
import { readAgentUsage } from './agent-usage.js';
import { isAgentSignInHarness, isAgentSignInKeyProvider } from './agent-sign-in.js';
import { type AgentGrantView, type ChoiceCardView, type GrantRequestCardView, type RoomViewActivity, type RoomViewIdentity, type RoomViewMessage, type RoomViewer, type SurfaceWatchFilter, type WorkspaceAgentView, type WorkspaceMemberGrantView } from './phone-types.js';
import { isAgentGrantKind, isAgentGrantStatus, isCommandGrantScript } from './agent-grants.js';
import { isConnectorOfferIntent, isConnectorOfferStatus, type ConnectorOfferCardView } from './connector-offers.js';
import { optional, required, view, type Align } from './phone-view.js';
import { isConnectorKind } from './workbench.js';
import { CHOICE_LETTERS } from './room-choices.js';
export { readRoomViewMessage, isRoomViewMessage, readRoomLiveDelta } from './phone-guards-read-choice-card.js';
export { readRoomView, isRoomView, readRoomHistoryView, readMessageSearchView, readRoomHistoryOutline, readWorkspaceListView, isWorkspaceListView, readWorkspaceView, isWorkspaceView, readWorkspaceMemberListView, isWorkspaceMemberListView, readChatListView, isChatListView, readCornerListView, isCornerListView } from './phone-guards-read-corner-lifecycle.js';
export { readAgentDetailView, isAgentDetailView, readInviteView, isInviteView, readAgentPairingClaimWireView, readAgentPairingClaimView, readAgentPairingAbandonView, readMessageLinkView } from './phone-guards-read-agent-detail-view.js';



/**
 * Phone surface readers project a known-safe view from a wire payload.
 *
 * A Room (and every other view in this file) must survive an unknown field and
 * a missing optional one. Unrecognised or unreadable list entries are dropped.
 * Only load-bearing identity fails the view — for a Room, that is `room.id`
 * and the presence of a `messages` array. `is*` remains `read*(value) !== null`
 * so existing type-predicate call sites still compile; HTTP clients apply
 * `read*` so a dropped row cannot linger as typed junk.
 */
export type SurfaceReader<T> = (value: unknown) => T | null;


export const HEX = /^[0-9a-f]{64}$/;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const SHA1 = /^[0-9a-f]{40}$/i;

export const WATCH_FILTER_LIMIT = 32;

export const WATCH_FILTER_TAG_KEYS: readonly string[] = ['authors', '#h', '#d', '#p', '#t'];

export const CLOSED_VIEWER: RoomViewer = {
  identity: { pubkey: '0'.repeat(64), kind: 'human', name: '' },
  role: 'member',
  permissions: { send: false, manage: false },
};


export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}


export function integer(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}


export function hex64(value: unknown): value is string {
  return typeof value === 'string' && HEX.test(value);
}


export function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}


export function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}


export function httpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}


export function githubUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com';
  } catch {
    return false;
  }
}


export function field<K extends string, V>(
  key: K,
  value: V | undefined | null,
): { [P in K]?: Exclude<V, undefined> } {
  return value === undefined || value === null
    ? {}
    : ({ [key]: value } as { [P in K]: Exclude<V, undefined> });
}


export function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}


export function readList<T>(value: unknown, read: SurfaceReader<T>, limit?: number): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items: T[] = [];
  for (const entry of value) {
    const item = read(entry);
    if (!item) continue;
    items.push(item);
    if (limit !== undefined && items.length >= limit) break;
  }
  return items;
}


export function requireList<T>(value: unknown, read: SurfaceReader<T>, limit?: number): T[] | null {
  return Array.isArray(value) ? (readList(value, read, limit) ?? []) : null;
}


/**
 * The server emits message rows oldest-first and already trims its own tail, so
 * a bundle whose cap is lower than the server's must keep the NEWEST rows.
 */
export function readNewestList<T>(value: unknown, read: SurfaceReader<T>, limit: number): T[] | undefined {
  return Array.isArray(value) ? (readList(value.slice(-limit), read) ?? []) : undefined;
}


export function readIdentity(value: unknown): RoomViewIdentity | null {
  const item = record(value);
  if (!item || !hex64(item.pubkey)) return null;
  if (item.kind !== 'human' && item.kind !== 'agent') return null;
  if (typeof item.name !== 'string') return null;
  return {
    pubkey: item.pubkey,
    kind: item.kind,
    name: item.name,
    ...field('handle', typeof item.handle === 'string' ? item.handle : undefined),
    ...field('avatar', typeof item.avatar === 'string' ? item.avatar : undefined),
    ...field('face', typeof item.face === 'string' ? item.face : undefined),
  };
}


export const roomHeaderFields = {
  id: required((item) => (uuid(item.id) ? item.id : undefined)),
  name: required((item) => (typeof item.name === 'string' ? item.name : '')),
  archived: optional((item) => (typeof item.archived === 'boolean' ? item.archived : undefined)),
  createdAt: optional((item) => (integer(item.createdAt) ? item.createdAt : undefined)),
  updatedAt: optional((item) => (integer(item.updatedAt) ? item.updatedAt : undefined)),
  workspaceId: optional((item) => (uuid(item.workspaceId) ? item.workspaceId : undefined)),
  parentId: optional((item) => (uuid(item.parentId) ? item.parentId : undefined)),
  about: optional((item) => (typeof item.about === 'string' ? item.about : undefined)),
  homepageIcon: optional((item) => (typeof item.homepageIcon === 'string' ? item.homepageIcon : undefined)),
  visibility: optional((item) => oneOf(item.visibility, ['public', 'invite-only'])),
  reviewerAgentId: optional((item) => (hex64(item.reviewerAgentId) ? item.reviewerAgentId : undefined)),
};
const roomHeader = view(roomHeaderFields);

export function readHeader(value: unknown) {
  return roomHeader.read(value);
}


export function readPresence(value: unknown): {
  readonly status: 'online' | 'offline';
  readonly observedAt: number;
  /** A live helper connection holds this presence; it does not age out. */
  readonly held?: true;
  readonly roomId?: string;
} | undefined {
  const item = record(value);
  if (!item) return undefined;
  if (item.status !== 'online' && item.status !== 'offline') return undefined;
  if (!integer(item.observedAt)) return undefined;
  return {
    status: item.status,
    observedAt: item.observedAt,
    ...field('held', item.held === true ? (true as const) : undefined),
    ...field('roomId', uuid(item.roomId) ? item.roomId : undefined),
  };
}


export const roomMemberFields = {
  identity: required((item) => readIdentity(item.identity) ?? undefined),
  role: required((item): 'owner' | 'admin' | 'member' =>
    (typeof item.role === 'string' && item.role.length > 0 ? item.role : 'member') as
      'owner' | 'admin' | 'member'),
  model: optional((item) =>
    readIdentity(item.identity)?.kind === 'agent' && typeof item.model === 'string' ? item.model : undefined),
  presence: optional((item) => readPresence(item.presence)),
  delivery: optional((item) => readMemberDelivery(item.delivery)),
};
const roomMember = view(roomMemberFields);

export function readMember(value: unknown) {
  return roomMember.read(value);
}


export function readWorkspaceAgent(value: unknown): WorkspaceAgentView | null {
  const member = readMember(value);
  const item = record(value);
  if (!member || !item || member.identity.kind !== 'agent') return null;
  const owner = readIdentity(item.owner);
  return {
    ...member,
    ...field('usage', readAgentUsage(item.usage)),
    ...field('model', typeof item.model === 'string' ? item.model : undefined),
    ...field('owner', owner && owner.kind === 'human' ? owner : undefined),
  };
}


export function readPermissions(value: unknown): RoomViewer['permissions'] | undefined {
  const item = record(value);
  if (!item || typeof item.send !== 'boolean' || typeof item.manage !== 'boolean') return undefined;
  return { send: item.send, manage: item.manage };
}


export function readViewer(value: unknown): RoomViewer {
  const item = record(value);
  const identity = readIdentity(item?.identity);
  const permissions = readPermissions(item?.permissions);
  if (!item || !identity || !permissions) return CLOSED_VIEWER;
  const role = typeof item.role === 'string' && item.role.length > 0 ? item.role : 'member';
  const cursor = record(item.readCursor);
  const readCursor =
    cursor &&
    (cursor.messageId === null || typeof cursor.messageId === 'string') &&
    (cursor.firstUnreadMessageId === null || typeof cursor.firstUnreadMessageId === 'string')
      ? {
          messageId: cursor.messageId as string | null,
          firstUnreadMessageId: cursor.firstUnreadMessageId as string | null,
          ...field(
            'unreadCount',
            integer(cursor.unreadCount) && cursor.unreadCount >= 0 ? cursor.unreadCount : undefined,
          ),

        }
      : undefined;
  return {
    identity,
    role: role as RoomViewer['role'],
    permissions,
    ...field('readCursor', readCursor),
    ...(item.pushMuted === true ? { pushMuted: true as const } : {}),
  };
}


export function readIdentityOnly(value: unknown): RoomViewIdentity | undefined {
  return readIdentity(value) ?? undefined;
}


export function readWatchFilter(value: unknown): SurfaceWatchFilter | null {
  const item = record(value);
  if (!item) return null;
  const filter: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(item)) {
    if (key === 'kinds') {
      if (!Array.isArray(entry) || !entry.every(integer)) return null;
    } else if (WATCH_FILTER_TAG_KEYS.includes(key)) {
      if (!Array.isArray(entry) || !entry.every((tag) => typeof tag === 'string')) return null;
    } else {
      return null;
    }
    filter[key] = entry;
  }
  return Object.keys(filter).length > 0 ? (filter as SurfaceWatchFilter) : null;
}


export function readWatchFilters(value: unknown): SurfaceWatchFilter[] {
  return readList(value, readWatchFilter, WATCH_FILTER_LIMIT) ?? [];
}


const THUMBHASH_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function readThumbhash(value: unknown): string | undefined {
  if (typeof value !== 'string' || !THUMBHASH_BASE64.test(value)) return undefined;
  const eq = value.indexOf('=');
  if (eq !== -1 && value.length % 4 !== 0) return undefined;
  const rem = value.length % 4;
  if (rem === 1) return undefined;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const byteLength =
    eq !== -1
      ? (value.length / 4) * 3 - padding
      : Math.floor(value.length / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  return byteLength >= 5 && byteLength <= 64 ? value : undefined;
}

export function readCoverageWatermark(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : undefined;
}

export function readAttachment(
  value: unknown,
): NonNullable<RoomViewMessage['attachments']>[number] | null {
  const item = record(value);
  if (
    !item ||
    !httpUrl(item.url) ||
    !nonempty(item.name) ||
    typeof item.mimeType !== 'string' ||
    !/^[^/\s]+\/[^/\s]+$/.test(item.mimeType) ||
    !integer(item.size)
  ) {
    return null;
  }
  return {
    url: item.url,
    name: item.name,
    mimeType: item.mimeType,
    size: item.size,
    ...field('expired', typeof item.expired === 'boolean' ? item.expired : undefined),
    ...field('previewUrl', httpUrl(item.previewUrl) ? item.previewUrl : undefined),
    ...field('thumbnailUrl', httpUrl(item.thumbnailUrl) ? item.thumbnailUrl : undefined),
    ...field('thumbhash', readThumbhash(item.thumbhash)),
    ...field('sha256', hex64(item.sha256) ? item.sha256 : undefined),
    ...field('width', integer(item.width) && item.width > 0 ? item.width : undefined),
    ...field('height', integer(item.height) && item.height > 0 ? item.height : undefined),
    ...field('kind', oneOf(item.kind, ['artifact'])),
    ...field('title', typeof item.title === 'string' ? item.title : undefined),
    ...field('author', typeof item.author === 'string' ? item.author : undefined),
  };
}


export function readActivityRequester(
  value: unknown,
): NonNullable<RoomViewActivity['requestedBy']> | undefined {
  const item = record(value);
  if (!item || !hex64(item.pubkey)) return undefined;
  return {
    pubkey: item.pubkey,
    ...field('name', typeof item.name === 'string' ? item.name : undefined),
  };
}


export function readToolReference(value:unknown): import('./phone-types.js').RoomToolReference|undefined {
  const item=record(value);
  return item&&typeof item.roomId==='string'&&/^[0-9a-f-]{36}$/.test(item.roomId)&&
    typeof item.anchor==='string'&&item.anchor.length>0&&item.anchor.length<=128?{roomId:item.roomId,anchor:item.anchor}:undefined;
}

export function readActivityOrigin(
  value: unknown,
): import('./activity-item.js').ActivityOrigin | undefined {
  const item = record(value);
  if (!item || item.kind !== 'subagent') return undefined;
  return {
    kind: 'subagent',
    ...field('label', typeof item.label === 'string' && item.label.length > 0 ? item.label : undefined),
    ...field('sessionId', typeof item.sessionId === 'string' && item.sessionId.length > 0 ? item.sessionId : undefined),
  };
}

export function readActivityBlock(
  value: unknown,
): import('./activity-item.js').ActivityResultBlock | null {
  const item = record(value);
  if (!item || typeof item.kind !== 'string') return null;
  if (item.kind === 'text') {
    if (typeof item.text !== 'string') return null;
    return {
      kind: 'text',
      text: item.text,
      ...field('truncated', item.truncated === true ? true : undefined),
    };
  }
  if (item.kind === 'json') {
    if (typeof item.text !== 'string') return null;
    return {
      kind: 'json',
      text: item.text,
      ...field('truncated', item.truncated === true ? true : undefined),
      ...field('omittedCount', integer(item.omittedCount) && item.omittedCount > 0 ? item.omittedCount : undefined),
    };
  }
  if (item.kind === 'diff') {
    if (typeof item.path !== 'string' || typeof item.diff !== 'string') return null;
    return {
      kind: 'diff',
      path: item.path,
      diff: item.diff,
      ...field('status', typeof item.status === 'string' ? item.status : undefined),
      ...field('truncated', item.truncated === true ? true : undefined),
    };
  }
  if (item.kind === 'media') {
    if (item.mediaKind !== 'image' && item.mediaKind !== 'audio') return null;
    return {
      kind: 'media',
      mediaKind: item.mediaKind,
      ...field('mimeType', typeof item.mimeType === 'string' ? item.mimeType : undefined),
      ...field('label', typeof item.label === 'string' ? item.label : undefined),
      ...field('sizeBytes', integer(item.sizeBytes) ? item.sizeBytes : undefined),
      ...field('available', typeof item.available === 'boolean' ? item.available : undefined),
    };
  }
  if (item.kind === 'resource') {
    if (item.mode !== 'link' && item.mode !== 'text' && item.mode !== 'blob') return null;
    return {
      kind: 'resource',
      mode: item.mode,
      ...field('uri', typeof item.uri === 'string' ? item.uri : undefined),
      ...field('name', typeof item.name === 'string' ? item.name : undefined),
      ...field('mimeType', typeof item.mimeType === 'string' ? item.mimeType : undefined),
      ...field('text', typeof item.text === 'string' ? item.text : undefined),
      ...field('sizeBytes', integer(item.sizeBytes) ? item.sizeBytes : undefined),
      ...field('truncated', item.truncated === true ? true : undefined),
    };
  }
  if (item.kind === 'unknown') {
    return {
      kind: 'unknown',
      ...field('rawType', typeof item.rawType === 'string' ? item.rawType : undefined),
      ...field('text', typeof item.text === 'string' ? item.text : undefined),
    };
  }
  return null;
}

export function readActivity(value: unknown): RoomViewActivity | null {
  const item = record(value);
  if (
    !item ||
    (item.kind !== 'thinking' &&
      item.kind !== 'tool' &&
      item.kind !== 'output' &&
      item.kind !== 'summary' &&
      item.kind !== 'note') ||
    typeof item.title !== 'string'
  ) {
    return null;
  }
  const rollup = record(item.rollup);
  const plan = readPlan(item.plan);
  const toolOutputRef = readToolReference(item.toolOutput);
  const toolOutputRecord = record(item.toolOutput);
  return {
    kind: item.kind,
    title: item.title,
    ...field('toolGroup',readToolReference(item.toolGroup)&&integer(record(item.toolGroup)?.count)&&Number(record(item.toolGroup)?.count)>0
      ?{...readToolReference(item.toolGroup)!,count:Number(record(item.toolGroup)!.count)}:undefined),
    ...field('toolOutput', toolOutputRef && typeof toolOutputRecord?.messageId === 'string'
      ? {
          ...toolOutputRef,
          messageId: String(toolOutputRecord.messageId),
          ...field('itemIndex', integer(toolOutputRecord.itemIndex) ? toolOutputRecord.itemIndex : undefined),
          ...field('hasDetail', typeof toolOutputRecord.hasDetail === 'boolean' ? toolOutputRecord.hasDetail : undefined),
        }
      : undefined),
    ...field('hasDetail', typeof item.hasDetail === 'boolean' ? item.hasDetail : undefined),
    ...field('text', typeof item.text === 'string' ? item.text : undefined),
    ...field('continues', item.continues === true ? true : undefined),
    ...field('operation', typeof item.operation === 'string' ? item.operation : undefined),
    ...field('status', typeof item.status === 'string' ? item.status : undefined),
    ...field('summary', typeof item.summary === 'string' ? item.summary : undefined),
    ...field('exitCode', typeof item.exitCode === 'number' && Number.isSafeInteger(item.exitCode) ? item.exitCode : undefined),
    ...field('signal', typeof item.signal === 'string' && item.signal.length > 0 ? item.signal : undefined),
    ...field('outputTruncated', item.outputTruncated === true ? true : undefined),
    ...field('omittedCount', integer(item.omittedCount) && item.omittedCount > 0 ? item.omittedCount : undefined),
    ...field('terminalOnly', item.terminalOnly === true ? true : undefined),
    ...field('outputHidden', item.outputHidden === true ? true : undefined),
    ...field('sanitized', item.sanitized === true ? true : undefined),
    ...field('origin', readActivityOrigin(item.origin)),
    ...field('command', typeof item.command === 'string' ? item.command : undefined),
    ...field('input', typeof item.input === 'string' ? item.input : undefined),
    ...field('output', typeof item.output === 'string' ? item.output : undefined),
    ...field('blocks', readList(item.blocks, readActivityBlock, 24)),
    ...field('requestedBy', readActivityRequester(item.requestedBy)),
    ...field('thoughtMs', integer(item.thoughtMs) ? item.thoughtMs : undefined),
    ...field(
      'rollup',
      rollup && Object.values(rollup).every(integer)
        ? (rollup as Record<string, number>)
        : undefined,
    ),
    ...field(
      'observed',
      readList(item.observed, (candidate) => {
        const observed = record(candidate);
        if (!observed || typeof observed.verb !== 'string') return null;
        return {
          verb: observed.verb,
          ...field('target', typeof observed.target === 'string' ? observed.target : undefined),
          ...field('result', typeof observed.result === 'string' ? observed.result : undefined),
        };
      }),
    ),
    ...field(
      'files',
      readList(item.files, (candidate) => {
        const file = record(candidate);
        if (!file || typeof file.path !== 'string') return null;
        const line = integer(file.line) && file.line > 0 ? file.line : undefined;
        const endLine =
          line !== undefined && integer(file.endLine) && file.endLine >= line
            ? file.endLine
            : undefined;
        return {
          path: file.path,
          ...field('status', typeof file.status === 'string' ? file.status : undefined),
          ...field('diff', typeof file.diff === 'string' ? file.diff : undefined),
          ...field('diffTruncated', file.diffTruncated === true ? true : undefined),
          ...field('addedLines', integer(file.addedLines) ? file.addedLines : undefined),
          ...field('removedLines', integer(file.removedLines) ? file.removedLines : undefined),
          ...field('line', line),
          ...field('endLine', endLine),
        };
      }),
    ),
    ...field('plan', plan),
  };
}


export function readPlan(value: unknown): RoomViewActivity['plan'] | undefined {
  const item = record(value);
  if (!item) return undefined;
  const items = readList(item.items, (candidate) => {
    const planItem = record(candidate);
    if (
      !planItem ||
      typeof planItem.step !== 'string' ||
      (planItem.status !== 'pending' &&
        planItem.status !== 'in_progress' &&
        planItem.status !== 'completed')
    ) {
      return null;
    }
    return {
      step: planItem.step,
      status: planItem.status as 'pending' | 'in_progress' | 'completed',
    };
  });
  if (!items) return undefined;
  return {
    items,
    ...field('objective', typeof item.objective === 'string' ? item.objective : undefined),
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
    ...field('thread', item.kind === 'command' && nonempty(item.thread) ? item.thread : undefined),
    ...field('scope', item.kind === 'command' && item.scope === 'thread' ? 'thread' as const : undefined),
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


export function readAppSignInCard(value: unknown): NonNullable<RoomViewMessage['appSignIn']> | null {
  const item = record(value);
  if (!item || !uuid(item.appId) || typeof item.appKey !== 'string' ||
    !item.appKey || typeof item.name !== 'string' || !item.name ||
    !hex64(item.ownerId) || !hex64(item.agentId) ||
    (item.status !== 'pending' && item.status !== 'connected' && item.status !== 'failed')) return null;
  return { ...field('action', nonempty(item.action) ? item.action : undefined), ...field('purpose', nonempty(item.purpose) ? item.purpose : undefined), appId: item.appId, appKey: item.appKey, name: item.name,
    ownerId: item.ownerId, agentId: item.agentId, status: item.status,
    ...field('logo', httpUrl(item.logo) ? item.logo : undefined),
    ...field('domain', nonempty(item.domain) ? item.domain : undefined),
    ...field('errorMessage', typeof item.errorMessage === 'string' && item.errorMessage.length <= 500
      ? item.errorMessage : undefined),
    ...field('continuation', typeof item.continuation === 'string' && item.continuation.length <= 160
      ? item.continuation : undefined) };
}


export const AGENT_SIGN_IN_STATUSES = ['starting', 'pending', 'signing-in', 'signed-in', 'failed'] as const;

const AGENT_SIGN_IN_KINDS = ['paste-code', 'device-code', 'approve-wait', 'api-key'] as const;


export function readAgentSignInCard(value: unknown): NonNullable<RoomViewMessage['agentSignIn']> | null {
  const item = record(value);
  const status = oneOf(item?.status, AGENT_SIGN_IN_STATUSES);
  if (!item || !hex64(item.agentId) || !hex64(item.ownerId) || !status ||
    !isAgentSignInHarness(item.harness)) return null;
  return {
    agentId: item.agentId,
    ownerId: item.ownerId,
    harness: item.harness,
    status,
    ...field('kind', oneOf(item.kind, AGENT_SIGN_IN_KINDS)),
    ...field('authorizeUrl', httpUrl(item.authorizeUrl) && item.authorizeUrl.startsWith('https://')
      ? item.authorizeUrl : undefined),
    ...field('userCode', typeof item.userCode === 'string' && /^[A-Z0-9-]{4,16}$/.test(item.userCode)
      ? item.userCode : undefined),
    ...field('expiresAt', typeof item.expiresAt === 'number' && Number.isFinite(item.expiresAt)
      ? item.expiresAt : undefined),
    ...field('provider', isAgentSignInKeyProvider(item.provider) ? item.provider : undefined),
    ...field('errorMessage', typeof item.errorMessage === 'string' && item.errorMessage.length <= 500
      ? item.errorMessage : undefined),
  };
}


export function readHumanApprovalIdentity(value: unknown): RoomViewIdentity | undefined {
  const identity = readIdentity(value);
  return identity?.kind === 'human' ? identity : undefined;
}


export function readApprovalFact(value: unknown): { label: string; value: string } | null {
  const item = record(value);
  return item && nonempty(item.label) && nonempty(item.value)
    ? { label: item.label, value: item.value } : null;
}


export function readSquireApproval(value: unknown): NonNullable<RoomViewMessage['squireApproval']> | null {
  const item = record(value);
  const agent = readIdentity(item?.agent);
  const linkKind = oneOf(item?.linkKind, ['approval', 'passkey', 'vouch']);
  if (
    !item ||
    !agent ||
    agent.kind !== 'agent' ||
    !nonempty(item.tool) ||
    !nonempty(item.title) ||
    !nonempty(item.detail) ||
    // Only the card's owner receives Squire's page; other Room members read the ask.
    (item.approvalUrl !== undefined && !httpUrl(item.approvalUrl)) ||
    !linkKind
  ) {
    return null;
  }
  return {
    agent,
    tool: item.tool,
    title: item.title,
    detail: item.detail,
    ...field('approvalUrl', httpUrl(item.approvalUrl) ? item.approvalUrl : undefined),
    linkKind,
    ...field('owner', readHumanApprovalIdentity(item.owner)),
    ...field('status', oneOf(item.status, ['approved', 'denied', 'expired'])),
    ...field('decidedBy', readHumanApprovalIdentity(item.decidedBy)),
    ...field('decidedAt', integer(item.decidedAt) ? item.decidedAt : undefined),
    ...field('purpose', nonempty(item.purpose) ? item.purpose : undefined),
    ...field('reason', nonempty(item.reason) ? item.reason : undefined),
    ...field('action', nonempty(item.action) ? item.action : undefined),
    ...field('reference', nonempty(item.reference) ? item.reference : undefined),
    ...field('facts', readList(item.facts, readApprovalFact)),
    ...field('approvalId', nonempty(item.approvalId) ? item.approvalId : undefined),
    ...(uuid(item.sourceRoomId) && hex64(item.sourceMessageId)
      ? { sourceRoomId: item.sourceRoomId, sourceMessageId: item.sourceMessageId }
      : {}),
  };
}


export function readComputerSession(value: unknown): NonNullable<RoomViewMessage['computerSession']> | null {
  const item = record(value);
  if (!item || typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(item.id) ||
    !httpUrl(item.url) || !nonempty(item.title) ||
    (item.status !== 'live' && item.status !== 'ended')) return null;
  const url = new URL(item.url);
  if (url.username || url.password || url.search || url.hash || url.pathname !== `/s/${item.id}/`)
    return null;
  return { id: item.id, url: item.url, title: item.title, status: item.status };
}


export const connectorOfferFields = {
  action: optional(item => nonempty(item.action) ? item.action : undefined),
  purpose: optional(item => nonempty(item.purpose) ? item.purpose : undefined),
  offerId: required((item) => (uuid(item.offerId) ? item.offerId : undefined)),
  agent: required((item): RoomViewIdentity | undefined => {
    const agent = readIdentity(item.agent);
    return agent?.kind === 'agent' ? agent : undefined;
  }),
  addressee: required((item): RoomViewIdentity | undefined => {
    const addressee = readIdentity(item.addressee);
    return addressee?.kind === 'human' ? addressee : undefined;
  }),
  connectorType: required((item) => (isConnectorKind(item.connectorType) ? item.connectorType : undefined)),
  connectorName: required((item) => (nonempty(item.connectorName) ? item.connectorName : undefined)),
  reason: required((item) => (typeof item.reason === 'string' ? item.reason : undefined)),
  consequence: required((item) => (nonempty(item.consequence) ? item.consequence : undefined)),
  helper: required((item): { readonly machineId: string; readonly name: string } | undefined => {
    const helper = record(item.helper);
    return helper && typeof helper.machineId === 'string' && typeof helper.name === 'string'
      ? { machineId: helper.machineId, name: helper.name }
      : undefined;
  }),
  status: required((item) => (isConnectorOfferStatus(item.status) ? item.status : undefined)),
  createdAt: required((item) => (integer(item.createdAt) ? item.createdAt : undefined)),
  acceptedBy: optional((item) => readIdentityOnly(item.acceptedBy)),
  acceptedAt: optional((item) => (integer(item.acceptedAt) ? item.acceptedAt : undefined)),
  connectorId: optional((item) => (typeof item.connectorId === 'string' ? item.connectorId : undefined)),
  replacementMessageId: optional((item) =>
    nonempty(item.replacementMessageId) ? item.replacementMessageId : undefined),
  intent: optional((item) => (isConnectorOfferIntent(item.intent) ? item.intent : undefined)),
  provider: optional((item) => (typeof item.provider === 'string' ? item.provider : undefined)),
};
const connectorOffer = view(connectorOfferFields);

export function readConnectorOfferCardView(value: unknown) {
  return connectorOffer.read(value);
}

const _fieldsMatch: [Align<NonNullable<ReturnType<typeof readHeader>>, typeof roomHeaderFields>, Align<NonNullable<ReturnType<typeof readMember>>, typeof roomMemberFields>, Align<NonNullable<ReturnType<typeof readConnectorOfferCardView>>, typeof connectorOfferFields>] extends [typeof roomHeaderFields, typeof roomMemberFields, typeof connectorOfferFields] ? true : never = true;

function isConnectorOfferCardView(value: unknown): value is ConnectorOfferCardView {
  return readConnectorOfferCardView(value) !== null;
}


export function choiceLetter(value: unknown): value is (typeof CHOICE_LETTERS)[number] {
  return typeof value === 'string' && (CHOICE_LETTERS as readonly string[]).includes(value);
}


export function readChoiceOption(value: unknown): ChoiceCardView['options'][number] | null {
  const item = record(value);
  if (!item || !choiceLetter(item.optionId) || item.letter !== item.optionId) return null;
  // An older stored card may still carry `consequence`; it is dropped here, never shown.
  if (typeof item.label !== 'string') return null;
  return {
    optionId: item.optionId,
    letter: item.optionId,
    label: item.label,
    ...field('costly', item.costly === true ? true : undefined),
    ...field('votes', integer(item.votes) ? item.votes : undefined),
    ...field(
      'share',
      typeof item.share === 'number' &&
        Number.isFinite(item.share) &&
        item.share >= 0 &&
        item.share <= 1
        ? item.share
        : undefined,
    ),
    ...field('leader', item.leader === true ? true : undefined),
  };
}
