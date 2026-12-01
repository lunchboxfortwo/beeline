import { nextSurfaceStamp } from './surface-clock';
import { subscribeClientReset } from '@/sync/client-reset';
import { CHAT_LINK_TOKEN_LIMIT, type ChatLinkView, type ChatLinksView, type RoomChatLinks } from '@beeline/api-contract/phone';

/**
 * What the server said one `↳thread` / `¶author-N` token in one chat points
 * to. `null` means it resolved to nothing, so the token stays plain text.
 * A failed read is not an answer: the token stays unknown and is asked again.
 * Room snapshots carry answers for the newest messages. The store remembers
 * those answers and batches requests for other tokens, one read per chat per frame.
 */
export type ChatLinkEntry = ChatLinkView | null;

export type ChatLinkResolver = (roomId: string, tokens: readonly string[]) => Promise<ChatLinksView>;

export type ChatLinkStore = {
  /** The answer for one token's key, or undefined while unknown. */
  read(roomId: string, key: string): ChatLinkEntry | undefined;
  /** Remember the answers that arrived with a Room snapshot. */
  seed(roomId: string, links: RoomChatLinks, readStamp?: number): void;
  /** Ask the server about a token written in this chat, once per session. */
  request(roomId: string, token: { readonly text: string; readonly key: string }): void;
  /** Ask again about tokens whose last read failed, e.g. after reconnect. */
  retryFailed(): void;
  /** Forget every answer for one room (e.g. terminal 401/403/404). */
  clearRoom(roomId: string): void;
  /** Forget every answer and drop answers still in flight (account change). */
  reset(): void;
  subscribe(listener: () => void): () => void;
};

export function createChatLinkStore(
  resolve: ChatLinkResolver,
  schedule: (flush: () => void) => void = (flush) => { void Promise.resolve().then(flush); },
): ChatLinkStore {
  const entries = new Map<string, { value: ChatLinkEntry; readStamp: number }>();
  const asked = new Set<string>();
  const queued = new Map<string, Map<string, string>>();
  // Tokens whose read failed. They stay unknown (plain text), not no-match,
  // so a reconnect or a later request asks again.
  const failed = new Map<string, { roomId: string; key: string; text: string }>();
  const roomResetStamps = new Map<string, number>();
  const listeners = new Set<() => void>();
  let flushScheduled = false;
  let generation = 0;
  let resetStamp = 0;
  const id = (roomId: string, key: string) => `${roomId}\0${key}`;
  const floorStampFor = (roomId: string) => Math.max(resetStamp, roomResetStamps.get(roomId) ?? 0);
  const notify = () => { for (const listener of [...listeners]) listener(); };

  const enqueue = (roomId: string, key: string, text: string) => {
    const entryId = id(roomId, key);
    if (entries.has(entryId) || asked.has(entryId)) return;
    asked.add(entryId);
    failed.delete(entryId);
    let tokens = queued.get(roomId);
    if (!tokens) queued.set(roomId, tokens = new Map());
    tokens.set(key, text);
    if (flushScheduled) return;
    flushScheduled = true;
    schedule(flush);
  };

  const flush = () => {
    flushScheduled = false;
    const batches = [...queued.entries()];
    queued.clear();
    const started = generation;
    for (const [roomId, tokens] of batches) {
      const all = [...tokens.entries()];
      for (let start = 0; start < all.length; start += CHAT_LINK_TOKEN_LIMIT) {
        const slice = all.slice(start, start + CHAT_LINK_TOKEN_LIMIT);
        const readStamp = nextSurfaceStamp();
        resolve(roomId, slice.map(([, text]) => text)).then(
          (view) => {
            // An answer read for the previous account or before a room clear is dropped.
            if (started !== generation || readStamp < floorStampFor(roomId)) return;
            const byKey = new Map(view.links.map((link) => [link.key, link]));
            let changed = false;
            for (const [key] of slice) {
              const entryId = id(roomId, key);
              asked.delete(entryId);
              if ((entries.get(entryId)?.readStamp ?? -1) > readStamp) continue;
              entries.set(entryId, { value: byKey.get(key) ?? null, readStamp });
              changed = true;
            }
            if (changed) notify();
          },
          () => {
            if (started !== generation || readStamp < floorStampFor(roomId)) return;
            for (const [key, text] of slice) {
              const entryId = id(roomId, key);
              asked.delete(entryId);
              if (entries.has(entryId)) continue;
              failed.set(entryId, { roomId, key, text });
            }
          },
        );
      }
    }
  };

  return {
    read: (roomId, key) => entries.get(id(roomId, key))?.value,
    seed(roomId, links, readStamp = nextSurfaceStamp()) {
      // Drop pre-reset in-flight server answers (positive stamps predating resetStamp),
      // while still allowing disk-restored caches (stamp 0) to seed unknown links without
      // overwriting any newer session answers or revocations.
      if (readStamp > 0 && readStamp < floorStampFor(roomId)) return;
      let changed = false;
      for (const [key, entry] of Object.entries(links)) {
        if (entry === undefined) continue;
        const entryId = id(roomId, key);
        const current = entries.get(entryId);
        if (current && current.readStamp > readStamp) continue;
        entries.set(entryId, { value: entry, readStamp });
        if (current?.value !== entry) changed = true;
        if (queued.get(roomId)?.delete(key)) asked.delete(entryId);
        failed.delete(entryId);
      }
      if (changed) notify();
    },
    request: (roomId, token) => enqueue(roomId, token.key, token.text),
    retryFailed() {
      for (const { roomId, key, text } of [...failed.values()]) enqueue(roomId, key, text);
    },
    clearRoom(roomId) {
      const prefix = `${roomId}\0`;
      roomResetStamps.set(roomId, nextSurfaceStamp());
      queued.delete(roomId);
      let changed = false;
      for (const entryId of [...entries.keys()]) {
        if (entryId.startsWith(prefix)) {
          entries.delete(entryId);
          changed = true;
        }
      }
      for (const entryId of [...asked]) {
        if (entryId.startsWith(prefix)) asked.delete(entryId);
      }
      for (const [entryId, item] of [...failed]) {
        if (item.roomId === roomId) failed.delete(entryId);
      }
      if (changed) notify();
    },
    reset() {
      generation += 1;
      resetStamp = nextSurfaceStamp();
      roomResetStamps.clear();
      entries.clear();
      asked.clear();
      queued.clear();
      failed.clear();
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

let shared: ChatLinkStore | null = null;

/** The app's one store, reading through the main live connection. */
export function sharedChatLinkStore(): ChatLinkStore {
  if (shared) return shared;
  const store = createChatLinkStore(async (roomId, tokens) => {
    const [{ loadBuzzIdentity, getEffectiveRelayUrl }, { RoomViewClient }] = await Promise.all([
      import('@/auth/buzz-identity-storage'),
      import('@/sync/transport/room-view-client'),
    ]);
    const identity = await loadBuzzIdentity();
    if (!identity) return { links: [] };
    return new RoomViewClient({ identity, baseUrl: await getEffectiveRelayUrl() }).resolveChatLinks(roomId, tokens);
  });
  // Answers belong to one account; a reconnect retries failed reads.
  subscribeClientReset(() => store.reset());
  void import('@/sync/transport/live-connection').then(({ sharedLiveConnection }) => {
    sharedLiveConnection().subscribeConnected(() => store.retryFailed());
  });
  return shared = store;
}
