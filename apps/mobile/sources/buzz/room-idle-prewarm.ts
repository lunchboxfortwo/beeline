import { isRoomView, isWorkspaceView, type ChatListView, type RoomView } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import type { SurfaceRegistry } from './surface-registry';

/** Bounded warm RAM pool for inactive rooms so visible chats and threads hit RAM on tap. */
export const MAX_WARM_INACTIVE_ROOMS = 24;

type IdleScheduler = (work: () => void) => () => void;

type IdlePrewarmOptions = {
  readonly restoreWorkspace?: (address: SurfaceCacheAddress) => unknown;
  readonly restoreOutbox?: (relayOrigin: string, viewerPubkey: string) => void;
  readonly restoreCornerSummary?: (relayOrigin: string, viewerPubkey: string, roomId: string) => void;
  readonly openCornersFor?: (roomId: string) => readonly { readonly id: string }[] | undefined;
  readonly scheduleIdle?: IdleScheduler;
  readonly maxRooms?: number;
};

type QueuedRoom = {
  readonly relayOrigin: string;
  readonly viewerPubkey: string;
  readonly workspaceId?: string;
  readonly roomId: string;
  readonly generation: number;
};

function defaultScheduleIdle(work: () => void): () => void {
  if (typeof requestIdleCallback === 'function') {
    const idle = requestIdleCallback(work);
    return () => cancelIdleCallback(idle);
  }
  const timer = setTimeout(work, 16);
  return () => clearTimeout(timer);
}

/**
 * Observe ChatListView updates and pre-parse visible sidebar rooms and active
 * threads into RAM incrementally (one room per idle slice, fenced by
 * clientResetGeneration) so tapping a chat or thread hits RAM in sub-millisecond
 * time without synchronous JSON.parse on the tap stack.
 */
export function observeIdleRoomPrewarm(
  registry: SurfaceRegistry,
  restoreRoom: (address: SurfaceCacheAddress) => RoomView | null,
  options?: IdlePrewarmOptions,
): () => void {
  const scheduleIdle = options?.scheduleIdle ?? defaultScheduleIdle;
  const maxRooms = options?.maxRooms ?? 8;
  const queue: QueuedRoom[] = [];
  const queuedKeys = new Set<string>();
  const warmedWorkspaces = new Set<string>();
  let cancelScheduled: (() => void) | null = null;

  const clearQueue = () => {
    cancelScheduled?.();
    cancelScheduled = null;
    queue.length = 0;
    queuedKeys.clear();
    warmedWorkspaces.clear();
  };

  const pump = () => {
    cancelScheduled = null;
    const generation = clientResetGeneration();
    while (queue.length > 0) {
      const next = queue.shift()!;
      const itemKey = `${next.relayOrigin}\u0000${next.viewerPubkey}\u0000${next.roomId}`;
      queuedKeys.delete(itemKey);
      if (next.generation !== generation) {
        clearQueue();
        return;
      }

      if (next.workspaceId) {
        const workspaceKey = `${next.relayOrigin}\u0000${next.viewerPubkey}\u0000${next.workspaceId}`;
        if (!warmedWorkspaces.has(workspaceKey)) {
          warmedWorkspaces.add(workspaceKey);
          options?.restoreOutbox?.(next.relayOrigin, next.viewerPubkey);
          const workspaceAddress: SurfaceCacheAddress = {
            relayOrigin: next.relayOrigin,
            viewerPubkey: next.viewerPubkey,
            endpoint: '/workspace/:id',
            params: { workspaceId: next.workspaceId },
          };
          if (!registry.peek(workspaceAddress, isWorkspaceView)) {
            options?.restoreWorkspace?.(workspaceAddress);
          }
        }
      }

      options?.restoreCornerSummary?.(next.relayOrigin, next.viewerPubkey, next.roomId);

      const roomAddress: SurfaceCacheAddress = {
        relayOrigin: next.relayOrigin,
        viewerPubkey: next.viewerPubkey,
        endpoint: `/room/${next.roomId}`,
      };
      if (registry.peek(roomAddress, isRoomView)) {
        continue;
      }

      restoreRoom(roomAddress);
      break;
    }

    if (queue.length > 0) {
      cancelScheduled = scheduleIdle(pump);
    }
  };

  const enqueue = (item: QueuedRoom) => {
    const itemKey = `${item.relayOrigin}\u0000${item.viewerPubkey}\u0000${item.roomId}`;
    if (queuedKeys.has(itemKey)) return;
    if (queue.length >= maxRooms) return;
    queuedKeys.add(itemKey);
    queue.push(item);
  };

  const stopReset = subscribeClientReset(clearQueue);
  const stopObserve = registry.observe('/workspace/:id/chats', (address, value) => {
    if (!value || typeof value !== 'object' || !('chats' in value)) return;
    const list = value as ChatListView;
    if (!Array.isArray(list.chats) || list.chats.length === 0) return;

    const generation = clientResetGeneration();
    const workspaceId = list.workspace?.id;
    const candidateIds: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (roomId: string | undefined) => {
      if (!roomId || seen.has(roomId) || candidateIds.length >= maxRooms) return;
      seen.add(roomId);
      candidateIds.push(roomId);
    };

    // Prioritize visible sidebar chats first, then their active open threads.
    for (const item of list.chats) {
      if (candidateIds.length >= maxRooms) break;
      addCandidate(item.room?.id);
    }
    for (const item of list.chats) {
      if (candidateIds.length >= maxRooms) break;
      const corners = item.openCorners ?? options?.openCornersFor?.(item.room.id);
      if (!corners) continue;
      for (const corner of corners) {
        addCandidate(corner.id);
      }
    }

    for (const roomId of candidateIds) {
      const roomAddress: SurfaceCacheAddress = {
        relayOrigin: address.relayOrigin,
        viewerPubkey: address.viewerPubkey,
        endpoint: `/room/${roomId}`,
      };
      if (registry.peek(roomAddress, isRoomView)) continue;
      enqueue({
        relayOrigin: address.relayOrigin,
        viewerPubkey: address.viewerPubkey,
        workspaceId,
        roomId,
        generation,
      });
    }

    if (queue.length > 0 && !cancelScheduled) {
      cancelScheduled = scheduleIdle(pump);
    }
  });

  return () => {
    clearQueue();
    stopObserve();
    stopReset();
  };
}
