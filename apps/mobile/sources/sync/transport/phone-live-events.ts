import type {
  ChatListCorner,
  ChatListItem,
  CornerListItem,
  MessageBookmarkView,
  NeedsYouItemView,
  PhoneOperationMap,
  PushLevel,
  RoomChatLinks,
  RoomView,
  RoomViewAgentTurn,
  RoomViewIdentity,
  RoomViewMessage,
  SidebarPreview,
  StarPrompt,
  WorkflowRunSummaryView,
} from '@beeline/api-contract/phone';

export type LiveWireTrace = {
  id: string;
  databaseAt: number;
  emittedAt: number;
  startedAt?: number;
  paintAck?: 'database-clock';
};

export type LiveWireEvent = (
  | SidebarPreview
  | { type: 'resource-change'; roomId: ''; resource: 'install' | 'workbench' | 'agent'; resourceId?: string; version?: string }
  | {
      type: 'invalidate';
      roomId: string;
      reason: string;
      messageId?: string;
      agentId?: string;
      requestId?: string;
      trace?: LiveWireTrace;
      deliveryId?: string;
      reconcilesDelivery?: string;
    }
  | { type: 'subscribed'; roomId: string; coverageWatermark?: string }
  | { type: 'bookmark-delta'; roomId: ''; workspaceId: string; messageId: string; bookmark: MessageBookmarkView | null }
  | { type: 'workspace-changed'; roomId: ''; workspace: { id: string; name: string; avatar?: string } }
  | { type: 'person-changed'; roomId: ''; person: RoomViewIdentity; pushLevel?: PushLevel }
  | { type: 'read-state'; roomId: string; readCursor: NonNullable<RoomView['viewer']['readCursor']> }
  | { type: 'room-commands'; roomId: string; commands: NonNullable<RoomView['pendingAgentCommands']> }
  | { type: 'needs-you-delta'; roomId: ''; workspaceId: string; sourceRoomId: string; count: number; items: readonly NeedsYouItemView[] }
  | {
      type: 'corner-status';
      roomId: string;
      cornerCount: number;
      waitingCornerCount: number;
      mineCornerCount?: number;
      openCorners: readonly ChatListCorner[];
      agentState: 'needs-you' | 'working' | null;
      attentionReason?: ChatListItem['attentionReason'];
      corners?: readonly CornerListItem[];
      nextOpen?: string;
    }
  | {
      type: 'message-delta';
      roomId: string;
      message: RoomViewMessage;
      version?: number;
      deckPreview?: ChatListItem['latestMessage'] | null;
      chatLinks?: RoomChatLinks;
      workflowRuns?: readonly WorkflowRunSummaryView[];
      starPrompt?: StarPrompt | null;
      trace?: LiveWireTrace;
      reconcilesDelivery?: string;
    }
  | {
      type: 'turn-delta';
      roomId: string;
      turn: RoomViewAgentTurn;
      agentState?: 'needs-you' | 'working' | null;
      attentionReason?: ChatListItem['attentionReason'];
      trace?: LiveWireTrace;
      reconcilesDelivery?: string;
    }
  | {
      type: 'trace-painted';
      id: string;
      databaseAt: number;
      startedAt?: number;
      serverReceivedAt?: number;
      databaseClockAt?: number;
      upperBoundMs: number;
    }
  | { type: 'draft' | 'thought'; roomId: string; agentId: string; turnId: string; text: string; revision?: number; latestChunk?: string; overlayV1?: { activeTool?: unknown } }
  | { type: 'retract'; roomId: string; agentId: string; turnId: string; kind: 'draft' | 'thought' }
  | {
      type: 'presence';
      roomId: string;
      agentId: string;
      status: 'online' | 'offline';
      observedAt: number;
      held?: boolean;
    }
) & { workspaceId?: string };

export type MonolithSurfaceEvent = {
  readonly monolithLive: LiveWireEvent;
  readonly acknowledgePaint?: () => void;
  /** True only when the matching subscribe sent a watermark token and admitted without a gap. */
  readonly watermarkReplayed?: boolean;
  /** True only when emitted from a server `missed-updates` frame on an open socket. */
  readonly missedUpdates?: true;
};

type PhoneLiveEvent = LiveWireEvent | { type: 'operation-completed'; operation: keyof PhoneOperationMap } | { type: 'socket-dropped' } | { type: 'room-released'; roomId: string };
const listeners = new Set<(event: PhoneLiveEvent) => void>();

/** Domain owners observe committed frames and connection lifetime directly. */
export function subscribePhoneLiveEvents(listener: (event: PhoneLiveEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishPhoneLiveEvent(event: PhoneLiveEvent): void {
  for (const listener of listeners) {
    try { listener(event); }
    catch (reason) { console.warn('[phone-live] Observer failed', reason instanceof Error ? reason.name : 'unknown'); }
  }
}
