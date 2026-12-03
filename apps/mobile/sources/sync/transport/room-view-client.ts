import {
  readAgentVoiceCatalog,
  readAgentVoicePreview,
  readAgentDetailView,
  readChatListView,
  readCornerListView,
  readInviteView,
  readMessageSearchView,
  readMessageLinkView,
  readChatLinksView,
  readRoomHistoryView,
  readRoomView,
  readWorkspaceListView,
  readWorkspaceMemberListView,
  readWorkspaceView,
  type PhoneOperationMap,
  type SurfaceReader,
  type AgentDetailView,
  type ChatListView,
  type CornerListView,
  type InviteView,
  type MessageSearchView,
  type RoomHistoryView,
  type RoomView,
  type RoomViewMessage,
  type WorkspaceListView,
  type WorkspaceMemberListQuery,
  type WorkspaceMemberListView,
  type WorkspaceView,
} from '@beeline/api-contract/phone';
import type { Identity } from '@/auth/buzz-identity-storage';
import { MONOLITH_REQUEST_TIMEOUT_MS } from '@/auth/monolith-session';
import { currentRoomVisit, markRoomOpen, type RoomVisit } from '@/buzz/room-open-trace';
import type { SocketReceipt } from './phone-socket-request';
import { sharedLiveConnection } from './live-connection';
import { PhoneSocketError, RoomViewHttpError } from './phone-socket-error';
export { RoomViewHttpError };
import { stampRoomMessageRows } from '@/buzz/room-store';
import { currentSurfaceStamp } from '@/buzz/surface-clock';

type RoomViewClientOptions = {
  readonly baseUrl: string;
  readonly identity: Pick<Identity, 'secretKey' | 'publicKey'>;
};

/** A Room or history response keeps its read-start clock for live identity and viewer state. */
function stamped<T>(read: Promise<T>, stamp = currentSurfaceStamp()): Promise<T> {
  return read.then((value) => {
    const { messages, toolRows } = value as {
      messages?: readonly RoomViewMessage[];
      toolRows?: readonly RoomViewMessage[];
    };
    stampRoomMessageRows([...(messages ?? []), ...(toolRows ?? [])], stamp);
    return value;
  });
}

export class RoomViewClient {
  constructor(_options?: RoomViewClientOptions) {}

  resolveMessageLink(messageId: string) {
    return this.checked('resolveMessageLink', { messageId }, readMessageLinkView);
  }
  resolveChatLinks(roomId: string, tokens: readonly string[]) {
    return this.checked('resolveChatLinks', { roomId, tokens: [...tokens] }, readChatLinksView);
  }
  workspaces(): Promise<WorkspaceListView> {
    return this.checked('readWorkspaces', {}, readWorkspaceListView);
  }
  workspace(workspaceId: string): Promise<WorkspaceView> {
    return this.checked('readWorkspace', { workspaceId }, readWorkspaceView);
  }
  workspaceMembers(workspaceId: string, query: WorkspaceMemberListQuery = {}): Promise<WorkspaceMemberListView> {
    return this.checked('readWorkspaceMembers', { workspaceId, ...query }, readWorkspaceMemberListView);
  }
  agent(workspaceId: string, agentId: string, workCursor?: string): Promise<AgentDetailView> {
    return this.checked('readAgent', { workspaceId, agentId, workCursor }, readAgentDetailView);
  }
  agentVoices(workspaceId: string, agentId: string, roomId?: string) {
    return this.checked('readAgentVoices', { workspaceId, agentId, roomId }, readAgentVoiceCatalog);
  }
  setAgentVoice(workspaceId: string, agentId: string, voiceId: string) {
    return this.checked('saveAgentVoice', { workspaceId, agentId, voiceId }, readAgentVoiceCatalog);
  }
  previewAgentVoice(workspaceId: string, agentId: string, voiceId: string) {
    return this.checked('previewAgentVoice', { workspaceId, agentId, voiceId }, readAgentVoicePreview);
  }
  chats(workspaceId: string): Promise<ChatListView> {
    return this.checked('readChats', { workspaceId }, readChatListView);
  }
  private openingContext?: { target: string; page: RoomHistoryView };

  stageOpeningContext(target: string, page: RoomHistoryView) {
    this.openingContext = { target, page };
  }

  room(roomId: string, visit: RoomVisit | null = currentRoomVisit(roomId) ?? null, messageId?: string, afterSend?: () => void, opening = false): Promise<RoomView & { openingContext?: RoomHistoryView }> {
    const args = { roomId, ...(opening ? { opening: true } : {}) };
    if (!messageId) return stamped(this.checked('readRoom', args, readRoomView, undefined, visit, afterSend));
    return stamped(this.checked('readRoom', { ...args, messageId }, value => {
      const view = readRoomView(value);
      if (!view) return null;
      const page = readRoomHistoryView((value as { openingContext?: unknown }).openingContext);
      return page?.roomId === roomId ? { ...view, openingContext: page } : view;
    }, undefined, visit, afterSend));
  }
  /** `before` is an archived page's `nextArchived` cursor. */
  corners(
    roomId: string,
    options: { readonly archived?: boolean; readonly before?: string; readonly openBefore?: string } = {},
  ): Promise<CornerListView> {
    return this.checked('readCorners', { roomId, ...options }, readCornerListView);
  }
  history(roomId: string, before?: { createdAt: number; id: string }): Promise<RoomHistoryView> {
    return stamped(this.checked('readHistory', { roomId, before }, readRoomHistoryView));
  }
  historyAround(roomId: string, messageId: string): Promise<RoomHistoryView> {
    const context = this.openingContext;
    if (context?.target === messageId && context.page.roomId === roomId) {
      this.openingContext = undefined;
      return Promise.resolve(context.page);
    }
    return stamped(this.checked('readHistoryAround', { roomId, messageId }, readRoomHistoryView));
  }
  searchMessages(
    workspaceId: string,
    query: string,
    before?: string,
    signal?: AbortSignal,
  ): Promise<MessageSearchView | null> {
    return this.checked('searchMessages', { workspaceId, query, before }, readMessageSearchView, signal);
  }
  invite(token: string): Promise<InviteView> {
    return this.checked('resolveInvite', { token }, readInviteView);
  }
  markRead(roomId: string, messageId: string): Promise<void> {
    return this.request('markRead', { roomId, messageId }).then(() => undefined);
  }
  markUnread(roomId: string, messageId: string): Promise<void> {
    return this.request('markUnread', { roomId, messageId }).then(() => undefined);
  }

  private async checked<Name extends keyof PhoneOperationMap, T>(
    name: Name,
    input: PhoneOperationMap[Name]['input'],
    guard: SurfaceReader<T>,
    signal?: AbortSignal,
    visit?: RoomVisit | null,
    afterSend?: () => void,
  ): Promise<T> {
    const received: SocketReceipt | undefined = visit ? (at, firstByteAt) => {
      if (firstByteAt !== undefined) markRoomOpen(visit, 'socket-first-byte', undefined, firstByteAt);
      markRoomOpen(visit, 'socket-message-received', undefined, at);
    } : undefined;
    const value = await this.request(name, input, signal, received, afterSend);
    const projected = guard(value);
    if (projected === null) throw new RoomViewHttpError(502, 'invalid_surface_response');
    if (visit) markRoomOpen(visit, 'reply-handled');
    return projected;
  }

  private async request<Name extends keyof PhoneOperationMap>(
    name: Name,
    input: PhoneOperationMap[Name]['input'],
    signal?: AbortSignal,
    onReceived?: SocketReceipt,
    afterSend?: () => void,
  ): Promise<PhoneOperationMap[Name]['output']> {
    try {
      const result = await sharedLiveConnection().request(name, input, {
        signal, onReceived, ...(afterSend ? { afterSend } : {}),
        timeoutMs: MONOLITH_REQUEST_TIMEOUT_MS,
      });
      return result;
    } catch (error) {
      if (error instanceof PhoneSocketError) throw new RoomViewHttpError(error.status, error.code);
      throw error;
    }
  }
}

/** A push can begin this read before the Room identity/relay setup completes. */
export function readPushedMonolithRoom(roomId: string, visit?: RoomVisit | null, messageId?: string, afterSend?: () => void): Promise<RoomView & { openingContext?: RoomHistoryView }> {
  return new RoomViewClient().room(roomId, visit, messageId, afterSend, true);
}
