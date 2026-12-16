import type { ChatListItem, RoomLiveDelta, RoomViewMessage } from './phone-types.js';
import { readIdentity } from './phone-guards.js';

/** A list projection. It is never a complete Room message or transcript row. */
export type SidebarPreview = {
  readonly type: 'sidebar-preview';
  readonly roomId: string;
  readonly preview: Pick<RoomViewMessage, 'id' | 'text' | 'createdAt' | 'createdAtMs' | 'author' | 'presentation' | 'deleted'> & {
    readonly mentionsViewer?: true;
    /** Excluded from chat previews and unread counts by server `visiblePageStatusSql`. */
    readonly hidden?: true;
    /** Explicit unread eligibility carried from the full message (`false` for agent commands, hidden rows, etc.). */
    readonly countsAsUnread?: boolean;
  };
  readonly deckPreview?: ChatListItem['latestMessage'] | null;
};
const TEXT_LIMIT = 240;
const ID_LIMIT = 128;

const HIDDEN_STATUS_EVENT_KINDS: ReadonlySet<string> = new Set([
  'computer-session-activity', 'connector-offer-decided', 'squire-approval-decided', 'grant-decided',
]);

type UnreadCheckMessage = Pick<RoomViewMessage, 'author'> & Partial<RoomViewMessage> & {
  readonly hidden?: boolean;
  readonly countsAsUnread?: boolean;
};

/** Hidden status and decision rows excluded by server `visiblePageStatusSql`. */
export function isHiddenStatusMessage(message: Partial<RoomViewMessage> & { readonly hidden?: boolean }): boolean {
  if (message.hidden || message.systemTranscript?.visibility === 'hidden') return true;
  const kind = message.systemEvent?.kind;
  return Boolean(kind && (HIDDEN_STATUS_EVENT_KINDS.has(kind) ||
    (kind === 'workflow-handoff' && message.workflowRunEnd !== 'failed' && message.workflowRunEnd !== 'abandoned')));
}

/** Whether a live chat message counts as unread for `viewerId` (server `unreadMessageSql`). */
export function messageCountsAsUnread(message: UnreadCheckMessage, viewerId: string): boolean {
  return message.countsAsUnread !== false && !message.deleted && message.presentation !== 'activity' &&
    message.author.pubkey !== viewerId && !message.agentCommand && !isHiddenStatusMessage(message);
}

function authorPreview(author: RoomViewMessage['author']): RoomViewMessage['author'] {
  return { pubkey: author.pubkey, kind: author.kind, name: author.name.slice(0, 120),
    ...(author.handle ? { handle: author.handle.slice(0, 120) } : {}),
    ...(author.face && author.face.length <= 512 ? { face: author.face } : {}),
    ...(author.avatar && author.avatar.length <= 512 ? { avatar: author.avatar } : {}) };
}
function latestPreview(message: NonNullable<ChatListItem['latestMessage']>): NonNullable<ChatListItem['latestMessage']> {
  return { id: message.id, text: (message.text || (message.attachments?.length ? 'Attachment' : '')).slice(0, TEXT_LIMIT),
    createdAt: message.createdAt,
    ...(message.createdAtMs !== undefined ? { createdAtMs: message.createdAtMs } : {}),
    author: authorPreview(message.author),
    ...(message.mentionsViewer ? { mentionsViewer: true } : {}) };
}

export function projectSidebarPreview(delta: Extract<RoomLiveDelta, { type: 'message-delta' }>, viewerId: string): SidebarPreview {
  const message = delta.message;
  const hidden = isHiddenStatusMessage(message);
  const countsAsUnread = messageCountsAsUnread(message, viewerId);
  return { type: 'sidebar-preview', roomId: delta.roomId,
    preview: { ...latestPreview({ ...message,
      ...(message.mentionPubkeys?.includes(viewerId) ? { mentionsViewer: true } : {}) }),
      presentation: message.presentation,
      ...(message.deleted ? { deleted: true } : {}),
      ...(hidden ? { hidden: true as const } : {}),
      ...(!countsAsUnread ? { countsAsUnread: false } : {}) },
    ...('deckPreview' in delta ? { deckPreview: delta.deckPreview ? latestPreview(delta.deckPreview) : null } : {}) };
}

/** Reject oversized or malformed wire projections before list state sees them. */
export function readSidebarPreview(value: unknown): SidebarPreview | null {
  if (!value || typeof value !== 'object' || JSON.stringify(value).length > 8192) return null;
  const item = value as SidebarPreview;
  if (item.type !== 'sidebar-preview' || typeof item.roomId !== 'string' || item.roomId.length > ID_LIMIT) return null;
  const validLatest = (row: unknown): boolean => {
    if (!row || typeof row !== 'object') return false;
    const message = row as NonNullable<ChatListItem['latestMessage']>;
    return typeof message.id === 'string' && message.id.length <= ID_LIMIT &&
      typeof message.text === 'string' && message.text.length <= TEXT_LIMIT &&
      Number.isFinite(message.createdAt) &&
      (message.createdAtMs === undefined || Number.isFinite(message.createdAtMs)) &&
      !!readIdentity(message.author) &&
      (message.mentionsViewer === undefined || message.mentionsViewer === true);
  };
  if (!validLatest(item.preview) || !['message', 'system', 'activity', 'card'].includes(item.preview.presentation) ||
      (item.preview.deleted !== undefined && typeof item.preview.deleted !== 'boolean') ||
      (item.preview.hidden !== undefined && item.preview.hidden !== true) ||
      (item.preview.countsAsUnread !== undefined && typeof item.preview.countsAsUnread !== 'boolean') ||
      (item.deckPreview !== undefined && item.deckPreview !== null && !validLatest(item.deckPreview))) return null;
  return item;
}

/** At 1.6 Mbps, 2 KiB adds at most about 10 ms of serialization per frame.
 * NET-HOL-1's 128 KiB stress payload must remain a bounded preview.
 */
export function offscreenMessageFits(delta: Extract<RoomLiveDelta, { type: 'message-delta' }>): boolean {
  return new TextEncoder().encode(JSON.stringify(delta)).byteLength <= 2048;
}
