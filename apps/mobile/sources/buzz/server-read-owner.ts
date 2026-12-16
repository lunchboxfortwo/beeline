import { AppState } from 'react-native';
import { isChatListView, type ChatListView, type RoomView } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import {
  loadBuzzIdentity,
  peekBuzzViewerContext,
} from '@/auth/buzz-identity-storage';
import { subscribeClientReset } from '@/sync/client-reset';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { RoomViewClient } from '@/sync/transport/room-view-client';
import { mobileSurfaceCache, surfaceAddress } from './surface-storage';
import {
  chatWatchFiltersKey,
  withoutCornerFacts,
  withCornerFacts,
  applyChatListDelta,
  chatListDeltaNeedsRead,
  keepUnavailableChatFacts,
  reconcileChatListReadCursor,
} from './chat-list-delta';
import { identityScope } from './identity-records';
import { applyChatListCorners, cornerStoreClock, getRoomCornerSummary } from './room-corner-store';
import { registerCornerSummaryViewer } from './room-corner-storage';
import { currentSurfaceStamp, nextSurfaceStamp } from './surface-clock';
import { observeRoomLiveState } from './room-live-state';
import { flushPersistedRooms } from './room-query';

registerCornerSummaryViewer(() => peekBuzzViewerContext());
observeRoomLiveState(() => peekBuzzViewerContext(), reconcileRoomReadCursorInStores);
// A Room page written before the app suspends is saved there.
AppState.addEventListener?.('change', (state) => {
  if (state === 'background' || state === 'inactive') flushPersistedRooms();
});

export type ChatListKey = {
  readonly relayUrl: string;
  readonly viewerPubkey: string;
  readonly workspaceId: string;
};
export type ChatListConsumer = {
  readonly visible: () => boolean;
  readonly onRead?: (stamp: number) => void;
  readonly onError?: (reason: unknown) => void;
};
export interface ChatListHandle {
  current(): ChatListView | null;
  confirmed(): boolean;
  subscribe(listener: () => void): () => void;
  force(): void;
  catchUp(): void;
  release(): void;
  remove(): Promise<void>;
}

// Existing plain read stores keep the last server answer while the next read runs.
type Filters = ChatListView['watchFilters'];
type SurfaceEvent = Parameters<
  Parameters<ReturnType<typeof sharedLiveConnection>['register']>[1]
>[0];
const stores = new Map<string, ChatListStore>();
const idOf = (key: ChatListKey) =>
  JSON.stringify([key.relayUrl, key.viewerPubkey, key.workspaceId]);
const addressOf = (key: ChatListKey): SurfaceCacheAddress =>
  surfaceAddress(key.relayUrl, key.viewerPubkey, '/workspace/:id/chats', {
    workspaceId: key.workspaceId,
  });
const deltaContext = {
  viewing: (id: string) => sharedLiveConnection().isViewing(id),
  openCorners: (id: string) => getRoomCornerSummary(id)?.openCorners,
};

/** One live watch and one registry value for every viewer's Workspace list. */
class ChatListStore {
  private readonly address: SurfaceCacheAddress;
  private readonly consumers = new Set<ChatListConsumer>();
  private readonly subscriptions = new Set<() => void>();
  private stopWatch?: () => void;
  private watchKey = '';
  private watchGeneration = 0;
  private reading = false;
  private deltasDuringRead: Array<
    Parameters<typeof applyChatListDelta>[1] | { readonly type: 'room-tail-read'; readonly roomView: RoomView }
  > = [];
  private missed = false;
  private confirmedRead = false;
  private closed = false;
  private durableTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly key: ChatListKey,
    private readonly onClosed: () => void,
  ) {
    this.address = addressOf(key);
    this.restore(this.current());

    void this.open();
  }

  private async read(): Promise<void> {
    if (this.closed) return;

    this.missed = false;
    this.reading = true;
    const readStamp = nextSurfaceStamp();
    this.deltasDuringRead = [];
    const cornerClock = cornerStoreClock();

    try {
      const identity = await loadBuzzIdentity();
      if (!identity || identity.publicKey !== this.key.viewerPubkey)
        throw new Error('The signed-in identity changed before the Room list was read.');
      const read = await new RoomViewClient({ baseUrl: this.key.relayUrl, identity }).chats(
        this.key.workspaceId,
      );
      if (!read.unavailable?.includes('corners')) applyChatListCorners(read.chats, cornerClock);

      if (this.closed) return;
      const held = this.current();
      const value = this.deltasDuringRead.reduce(
        (view, delta) => delta.type === 'room-tail-read'
          ? reconcileChatListReadCursor(view, delta.roomView)
          : applyChatListDelta(view, delta, deltaContext),
        withoutCornerFacts(keepUnavailableChatFacts(held, read)),
      );
      this.confirmedRead = true;
      mobileSurfaceCache.publish(this.address, value, isChatListView, readStamp);
      void mobileSurfaceCache.persist(this.address, this.saved(value), isChatListView);
      for (const consumer of this.consumers) consumer.onRead?.(readStamp);
      if (chatWatchFiltersKey(value.watchFilters) !== this.watchKey)
        void this.watch(value.watchFilters);
    } catch (reason) {
      if (!this.closed) for (const consumer of this.consumers) consumer.onError?.(reason);
    } finally {
      this.reading = false;
    }
  }

  current(): ChatListView | null {
    return this.closed ? null : mobileSurfaceCache.peek(this.address, isChatListView);
  }
  confirmed(): boolean {
    return this.confirmedRead;
  }
  attach(consumer: ChatListConsumer): void {
    this.consumers.add(consumer);
  }
  detach(consumer: ChatListConsumer): void {
    this.consumers.delete(consumer);
    if (!this.consumers.size) this.close();
  }
  subscribe(listener: () => void): () => void {
    const stop = mobileSurfaceCache.subscribe(this.address, listener);
    this.subscriptions.add(stop);
    return () => {
      stop();
      this.subscriptions.delete(stop);
    };
  }
  force(): void {
    this.missed = false;
    void this.read();
  }
  catchUp(): void {
    if (this.missed) this.force();
  }
  async remove(): Promise<void> {
    const removal = mobileSurfaceCache.remove(this.address);
    this.close(false);
    await removal;
  }
  reset(): void {
    this.close(false);
  }
  reconcileRoomReadCursor(roomView: RoomView): void {
    if (this.closed) return;
    if (this.reading) this.deltasDuringRead.push({ type: 'room-tail-read', roomView });
    const held = this.current();
    if (!held) return;
    const next = reconcileChatListReadCursor(held, roomView);
    if (next !== held) {
      mobileSurfaceCache.publish(this.address, next, isChatListView);
      this.persistSoon();
    }
  }

  private saved(value: ChatListView): ChatListView {
    return savedChatList(value);
  }
  private restore(value: ChatListView | null): void {
    if (!value || !value.chats.some((row) => 'cornerCount' in row || 'openCorners' in row))
      return;
    applyChatListCorners(value.chats, -1);
    mobileSurfaceCache.publish(this.address, withoutCornerFacts(value), isChatListView, 0);
  }
  private persistSoon(): void {
    if (this.durableTimer) return;
    this.durableTimer = setTimeout(() => {
      this.durableTimer = undefined;
      const value = this.current();
      if (value) void mobileSurfaceCache.persist(this.address, this.saved(value), isChatListView);
    }, 1_000);
  }
  private requestRead(): void {
    if (
      AppState.currentState !== 'background' &&
      [...this.consumers].some((consumer) => consumer.visible())
    )
      void this.read();
    else this.missed = true;
  }
  private async open(): Promise<void> {
    this.restore(await mobileSurfaceCache.read(this.address, isChatListView));
    if (this.closed) return;
    const filters = this.current()?.watchFilters ?? [];
    await this.watch(filters);
    if (!this.closed) await this.read();
  }
  private async watch(filters: Filters): Promise<void> {
    const generation = ++this.watchGeneration;
    this.watchKey = chatWatchFiltersKey(filters);
    const previous = this.stopWatch;
    if (!filters.length) {
      previous?.();
      this.stopWatch = undefined;
      return;
    }
    const stop = await sharedLiveConnection().register(filters, (event) => this.onFrame(event));
    previous?.();
    if (this.closed || generation !== this.watchGeneration) {
      stop();
      return;
    }
    this.stopWatch = stop;
  }
  private onFrame(event: SurfaceEvent): void {
    if (this.closed) return;
    const live = event.monolithLive;
    if (live.type === 'room-commands') return;
    if (
      live.type === 'read-state' ||
      live.type === 'sidebar-preview' ||
      live.type === 'message-delta' ||
      live.type === 'turn-delta' ||
      live.type === 'corner-status'
    ) {
      if (this.reading) this.deltasDuringRead.push(live);
      const held = this.current();
      if (!held) {
        this.requestRead();
        return;
      }
      const needsRead = chatListDeltaNeedsRead(held, live);
      const next = applyChatListDelta(held, live, deltaContext);
      if (next !== held) {
        mobileSurfaceCache.publish(this.address, next, isChatListView);
        this.persistSoon();
      }
      if (needsRead) this.requestRead();
      return;
    }
    if (
      live.type === 'presence' ||
      live.type === 'draft' ||
      live.type === 'thought' ||
      live.type === 'retract' ||
      (live.type === 'invalidate' && live.deliveryId)
    )
      return;
    if (live.type === 'subscribed' || live.type === 'trace-painted') return;
    if (live.type === 'invalidate' && ['postgres:live_outputs', 'postgres:agent_schedules'].includes(live.reason)) return;
    this.requestRead();
  }
  private close(persist = true): void {
    if (this.closed) return;
    if (this.durableTimer) {
      clearTimeout(this.durableTimer);
      this.durableTimer = undefined;
      const value = this.current();
      if (persist && value)
        void mobileSurfaceCache.persist(this.address, this.saved(value), isChatListView);
    }
    this.closed = true;
    this.stopWatch?.();
    for (const stop of this.subscriptions) stop();
    this.subscriptions.clear();
    this.onClosed();
  }
}

function savedChatList(value: ChatListView): ChatListView {
  return withCornerFacts(value, (roomId) => {
    const summary = getRoomCornerSummary(roomId);
    return summary && { cornerCount: summary.cornerCount, openCorners: summary.openCorners };
  });
}

function reconcileRoomReadCursorInStores(scope: string, roomView: RoomView): void {
  const workspaceId = roomView.room.workspaceId;
  if (roomView.parent || roomView.room.parentId || !workspaceId) return;
  let matched = false;
  for (const store of stores.values()) {
    if (
      store.key.workspaceId === workspaceId &&
      identityScope(store.key.relayUrl, store.key.viewerPubkey) === scope
    ) {
      matched = true;
      store.reconcileRoomReadCursor(roomView);
    }
  }
  if (matched) return;
  try {
    const [relayOrigin, viewerPubkey] = JSON.parse(scope) as [string, string];
    const address = addressOf({
      relayUrl: relayOrigin,
      viewerPubkey,
      workspaceId,
    });
    const held = mobileSurfaceCache.peek(address, isChatListView);
    if (!held) return;
    const next = reconcileChatListReadCursor(held, roomView);
    if (next !== held) {
      mobileSurfaceCache.publish(address, next, isChatListView);
      void mobileSurfaceCache.persist(address, savedChatList(next), isChatListView);
    }
  } catch {
    // Ignore scopes that do not match an origin + viewer pair.
  }
}

function resetStores(): void {
  mobileSurfaceCache.clear();
  for (const store of [...stores.values()]) store.reset();
  stores.clear();
}
subscribeClientReset(resetStores);

export function liveChatList(key: ChatListKey): ChatListView | null {
  const store = stores.get(idOf(key));
  return store?.confirmed() ? store.current() : null;
}
export function chatListSnapshot(key: ChatListKey): ChatListView | null {
  return mobileSurfaceCache.peek(addressOf(key), isChatListView);
}
export function refreshChatList(key: ChatListKey): void {
  stores.get(idOf(key))?.force();
}

export function acquireChatList(key: ChatListKey, consumer: ChatListConsumer): ChatListHandle {
  const id = idOf(key);
  let store = stores.get(id);
  if (!store) {
    const created = new ChatListStore(key, () => {
      if (stores.get(id) === created) stores.delete(id);
    });
    store = created;
    stores.set(id, store);
  }
  const held = store;
  const member = { ...consumer };
  held.attach(member);
  let released = false;
  return {
    current: () => held.current(),
    confirmed: () => held.confirmed(),
    subscribe: (listener) => held.subscribe(listener),
    force: () => held.force(),
    catchUp: () => held.catchUp(),
    release: () => {
      if (!released) {
        released = true;
        held.detach(member);
      }
    },
    remove: () => {
      released = true;
      return held.remove();
    },
  };
}

export const resetChatListStoresForTest = resetStores;

export function readChatList(key: ChatListKey, fresh = false): Promise<ChatListView> {
  const after = currentSurfaceStamp();
  return new Promise((resolve, reject) => {
    let handle: ChatListHandle | undefined;
    let stop: (() => void) | undefined;
    const finish = (stamp = 0) => {
      if (fresh && stamp <= after) return;
      const value = handle?.current();
      if (!value || !handle?.confirmed()) return;
      stop?.();
      handle.release();
      resolve(value);
    };
    handle = acquireChatList(key, {
      visible: () => true,
      onRead: finish,
      onError: (reason) => {
        stop?.();
        handle?.release();
        reject(reason);
      },
    });
    if (fresh) handle.force();
    else {
      stop = handle.subscribe(finish);
      finish();
    }
  });
}
