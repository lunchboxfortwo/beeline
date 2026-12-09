import { QueryClient, hashKey, replaceEqualDeep, type InfiniteData, type QueryKey } from '@tanstack/react-query';
import { experimental_createQueryPersister } from '@tanstack/query-persist-client-core';
import equal from 'fast-deep-equal';
import {
  ROOM_VIEW_AGENT_LIMIT,
  ROOM_VIEW_MESSAGE_LIMIT,
  ROOM_VIEW_TOOL_ROW_LIMIT,
  readRoomView,
  type RoomRepositoryResult,
  type RoomView,
  type RoomViewAgentTurn,
  type RoomViewIdentity,
  type RoomViewMessage,
} from '@beeline/api-contract/phone';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { PhoneSocketError, RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import { isRoomPurged, purgeCutoff, roomStoreKey } from './room-fence';
import { nextSurfaceStamp } from './surface-clock';
import { displacedTailRows, type RoomHistoryCursor } from './room-history-pagination';
import { stripRetiredAgentNotices } from './retired-agent-notices';
import { holdsPlaceholderAgent } from './identity-records';

/**
 * A Room's messages live in one TanStack infinite query per (identity scope,
 * Room id). Page 0 is the Room read (metadata and the newest messages); later
 * pages are older history. Reads, socket frames and local writes all update
 * this cache, and its newest page is saved so a Room opens offline.
 */
export type RoomTailPage = { readonly kind: 'tail'; readonly view: RoomView; readonly stamp: number };
export type RoomOlderPage = {
  readonly kind: 'older';
  readonly messages: readonly RoomViewMessage[];
  readonly nextBefore?: RoomHistoryCursor;
  readonly stamp: number;
};
export type RoomPage = RoomTailPage | RoomOlderPage;
export type RoomPages = InfiniteData<RoomPage, RoomHistoryCursor | null>;

export const roomQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Freshness comes from the Room visit and the socket, not from timers:
      // a Room read is fetched on open, on a socket gap and on focus.
      staleTime: Infinity,
      gcTime: 30 * 60_000,
      // One more try for a transient server or socket failure; never for a refusal.
      retry: (failures, error) => failures < 1 && (error instanceof PhoneSocketError
        ? error.retryable : error instanceof RoomViewHttpError && (error.status >= 500 || error.status === 429)),
      retryDelay: 500,
      networkMode: 'always',
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  },
});

export function roomQueryKey(scope: string, roomId: string) {
  return ['room', scope, roomId] as const;
}

function roomKeyParts(key: QueryKey): { scope: string; roomId: string } | null {
  return key[0] === 'room' && typeof key[1] === 'string' && typeof key[2] === 'string'
    ? { scope: key[1], roomId: key[2] }
    : null;
}

const at = (message: RoomViewMessage) => message.createdAtMs ?? message.createdAt * 1_000;
export const compareRoomRows = (a: RoomViewMessage, b: RoomViewMessage) => at(a) - at(b) || a.id.localeCompare(b.id);
const newer = (held: RoomViewMessage | undefined, incoming: RoomViewMessage) =>
  !held || (held.version ?? 0) <= (incoming.version ?? 0);

function isCornerWorkRow(message: RoomViewMessage): boolean {
  return message.presentation === 'activity' && !message.durableFact &&
    Boolean(message.activity?.some((item) => item.kind === 'tool' || item.kind === 'output'));
}

/** A degraded read leaves out viewer enrichment; keep what the last read had. */
function keepUnavailableEnrichment(previous: RoomView | undefined, next: RoomView): RoomView {
  const missing = next.unavailableEnrichment;
  if (!previous || !missing?.length) return next;
  if (missing.includes('readCursor') && previous.viewer.readCursor)
    next = { ...next, viewer: { ...next.viewer, readCursor: previous.viewer.readCursor } };
  if (missing.includes('presence')) {
    const held = new Map(previous.members.map((member) => [member.identity.pubkey, member.presence]));
    next = { ...next, members: next.members.map((member) => {
      const presence = held.get(member.identity.pubkey);
      return presence ? { ...member, presence } : member;
    }) };
  }
  if (missing.includes('tags')) {
    const held = new Map(previous.messages.map((message) => [message.id, message.mentionPubkeys]));
    next = { ...next, messages: next.messages.map((message) => {
      const mentionPubkeys = held.get(message.id);
      return !message.deleted && mentionPubkeys ? { ...message, mentionPubkeys } : message;
    }) };
  }
  return next;
}

export function tailView(data: RoomPages | undefined): RoomView | undefined {
  const page = data?.pages[0];
  return page?.kind === 'tail' ? page.view : undefined;
}

export function olderRows(data: RoomPages | undefined): readonly RoomViewMessage[] {
  const pages = data?.pages ?? [];
  if (pages.length < 2) return [];
  return pages.slice(1).flatMap((page) => (page.kind === 'older' ? page.messages : [])).sort(compareRoomRows);
}

export function findRoomMessage(data: RoomPages | undefined, id: string): RoomViewMessage | undefined {
  for (const page of data?.pages ?? []) {
    const rows = page.kind === 'tail' ? [...page.view.messages, ...(page.view.toolRows ?? [])] : page.messages;
    const found = rows.find((row) => row.id === id);
    if (found) return found;
  }
  return undefined;
}

/** Rows kept from an earlier read take each author's identity from the fresh
 * read, so a rename (or a name the cache lacked) shows on them too. */
function currentAuthors(fresh: RoomView): (row: RoomViewMessage) => RoomViewMessage {
  const identities = new Map<string, RoomViewIdentity>();
  for (const member of fresh.members) identities.set(member.identity.pubkey, member.identity);
  for (const row of fresh.messages) identities.set(row.author.pubkey, row.author);
  return (row) => {
    const identity = identities.get(row.author.pubkey);
    return identity && !equal(identity, row.author) ? { ...row, author: identity } : row;
  };
}

/** A fresh Room read replaces the newest page. Rows that slid out of it stay,
 * and rows that arrived after the read started are kept. */
export function replaceRoomTail(data: RoomPages | undefined, fresh: RoomView, stamp: number): RoomPages {
  const previous = tailView(data);
  const view = keepUnavailableEnrichment(previous, fresh);
  if (!data || !previous) return { pages: [{ kind: 'tail', view, stamp }], pageParams: [null] };
  const displaced = displacedTailRows(previous.messages, view.messages);
  const freshById = new Map(view.messages.map((row) => [row.id, row]));
  const newest = view.messages.at(-1);
  const later = previous.messages.filter((row) =>
    !freshById.has(row.id) && (!newest || compareRoomRows(row, newest) > 0));
  const current = currentAuthors(view);
  const messages = [...(displaced ?? []).map(current), ...view.messages.map((row) => {
    const held = previous.messages.find((candidate) => candidate.id === row.id);
    return held && !newer(held, row) ? current(held) : row;
  }), ...later.map(current)].sort(compareRoomRows);
  // A turn the socket delivered at a newer revision outlives an older read.
  const heldTurns = new Map(previous.latestAgentTurns.map((turn) => [turn.agentPubkey, turn]));
  const latestAgentTurns = view.latestAgentTurns.map((turn) => {
    const held = heldTurns.get(turn.agentPubkey);
    return held?.version !== undefined && turn.version !== undefined && held.version > turn.version ? held : turn;
  });
  const tail: RoomTailPage = { kind: 'tail', view: { ...view, messages, latestAgentTurns }, stamp };
  // No shared row means unread rows lie between this tail and older pages.
  if (displaced === null) return { pages: [tail], pageParams: [null] };
  const older = data.pages.slice(1).map((page) => {
    if (page.kind !== 'older') return page;
    const messages = page.messages.map(current);
    return messages.every((row, index) => row === page.messages[index]) ? page : { ...page, messages };
  });
  return { pages: [tail, ...older], pageParams: data.pageParams };
}

export function nextRoomCursor(page: RoomPage, cursor: RoomHistoryCursor | null): RoomHistoryCursor | undefined {
  if (page.kind === 'tail') {
    if (page.view.historyComplete) return undefined;
    const oldest = page.view.messages[0];
    return oldest ? { createdAt: oldest.createdAt, id: oldest.id } : undefined;
  }
  const next = page.nextBefore;
  if (!next || (cursor && next.id === cursor.id && next.createdAt === cursor.createdAt)) return undefined;
  return next;
}

/** The cursor the next older page must be read from, if history continues. */
export function olderRoomCursor(data: RoomPages | undefined): RoomHistoryCursor | undefined {
  const last = data ? data.pages.length - 1 : -1;
  return data && last >= 0 ? nextRoomCursor(data.pages[last]!, data.pageParams[last] ?? null) : undefined;
}

/**
 * Add a page read from `cursor`. A page read from a cursor the pages no
 * longer end at (a fresh tail replaced them meanwhile) is dropped, so history
 * never skips the rows between.
 */
export function appendOlderPage(data: RoomPages | undefined, page: RoomOlderPage, cursor: RoomHistoryCursor): RoomPages | undefined {
  const expected = olderRoomCursor(data);
  if (!data || !expected || expected.id !== cursor.id || expected.createdAt !== cursor.createdAt) return data;
  const held = new Set(data.pages.flatMap((p) => (p.kind === 'tail' ? p.view.messages : p.messages).map((row) => row.id)));
  const messages = page.messages.filter((row) => !held.has(row.id));
  return { pages: [...data.pages, { ...page, messages }], pageParams: [...data.pageParams, cursor] };
}

function updateTail(data: RoomPages, update: (view: RoomView) => RoomView): RoomPages {
  const page = data.pages[0];
  if (page?.kind !== 'tail') return data;
  const view = update(page.view);
  return view === page.view ? data : { ...data, pages: [{ ...page, view }, ...data.pages.slice(1)] };
}

/**
 * One committed message. A loaded row is replaced unless the held version is
 * newer; a row newer than the oldest loaded tail row is added; an edit or delete
 * for a row no page holds changes nothing.
 */
export function upsertRoomMessage(data: RoomPages | undefined, message: RoomViewMessage): RoomPages | undefined {
  if (!data) return data;
  const replace = (rows: readonly RoomViewMessage[]) => {
    const index = rows.findIndex((row) => row.id === message.id);
    if (index < 0 || !newer(rows[index], message) || equal(rows[index], message)) return rows;
    return [...rows.slice(0, index), message, ...rows.slice(index + 1)];
  };
  const pages = data.pages.map((page) => {
    if (page.kind === 'older') {
      const messages = replace(page.messages);
      return messages === page.messages ? page : { ...page, messages };
    }
    const messages = replace(page.view.messages);
    const toolRows = page.view.toolRows && replace(page.view.toolRows);
    return messages === page.view.messages && toolRows === page.view.toolRows
      ? page : { ...page, view: { ...page.view, messages, ...(toolRows ? { toolRows } : {}) } };
  });
  if (pages.some((page, index) => page !== data.pages[index])) return { ...data, pages };
  if (findRoomMessage(data, message.id)) return data;
  return updateTail(data, (view) => {
    // Rows older than the newest page are history: a new one there is only
    // possible when the page holds the whole Room.
    const oldest = view.messages[0];
    const wholeRoom = data.pages.length === 1 && view.messages.length < ROOM_VIEW_MESSAGE_LIMIT;
    // The server's write counter starts at 0 and grows with each edit: a
    // later version of a row no page holds is an edit of unloaded history.
    if (message.deleted || (message.version ?? 0) > 0 ||
      (oldest && compareRoomRows(message, oldest) < 0 && !wholeRoom)) return view;
    const messages = [...view.messages, message].sort(compareRoomRows);
    const toolRows = view.parent && isCornerWorkRow(message)
      ? [...(view.toolRows ?? []), message].sort(compareRoomRows).slice(-ROOM_VIEW_TOOL_ROW_LIMIT)
      : view.toolRows;
    return { ...view, messages, ...(toolRows ? { toolRows } : {}) };
  });
}

/** The server's latest turn for one agent. A finished turn removes that
 * agent's transient activity rows, as the next full read does. */
export function applyRoomTurn(data: RoomPages | undefined, turn: RoomViewAgentTurn): RoomPages | undefined {
  if (!data) return data;
  return updateTail(data, (view) => {
    const held = view.latestAgentTurns.find((row) => row.agentPubkey === turn.agentPubkey);
    if (held?.version !== undefined && turn.version !== undefined && held.version > turn.version) return view;
    const latestAgentTurns = [...view.latestAgentTurns.filter((row) => row.agentPubkey !== turn.agentPubkey), turn]
      .sort((a, b) => b.createdAt - a.createdAt || a.agentPubkey.localeCompare(b.agentPubkey))
      .slice(0, ROOM_VIEW_AGENT_LIMIT);
    const messages = view.messages.filter((message) =>
      message.presentation !== 'activity' || message.durableFact || message.author.pubkey !== turn.agentPubkey ||
      (turn.status === 'working' && message.createdAt >= turn.createdAt));
    const pendingAgentCommands = view.pendingAgentCommands?.filter((command) =>
      turn.status === 'working' || command.requestId !== turn.requestId);
    return { ...view, messages, latestAgentTurns, ...(pendingAgentCommands ? { pendingAgentCommands } : {}) };
  });
}

/** A committed socket frame, kept in arrival order while a Room read is in flight. */
export type LiveFrame =
  | { readonly kind: 'message'; readonly message: RoomViewMessage }
  | { readonly kind: 'turn'; readonly turn: RoomViewAgentTurn }
  | { readonly kind: 'read-state'; readonly readCursor: NonNullable<RoomView['viewer']['readCursor']> }
  | { readonly kind: 'commands'; readonly commands: NonNullable<RoomView['pendingAgentCommands']> };

/** Frames per Room while its newest page is being read. */
export const liveDuringReads = new Map<string, LiveFrame[]>();

export function noteRoomLiveFrame(scope: string, roomId: string, frame: LiveFrame): void {
  liveDuringReads.get(roomStoreKey(scope, roomId))?.push(frame);
}

export function applyLiveFrame(data: RoomPages | undefined, frame: LiveFrame): RoomPages | undefined {
  switch (frame.kind) {
    case 'message': return upsertRoomMessage(data, frame.message);
    case 'turn': return applyRoomTurn(data, frame.turn);
    case 'read-state':
      return data && updateTail(data, (view) => ({ ...view, viewer: { ...view.viewer, readCursor: frame.readCursor } }));
    case 'commands':
      return data && updateTail(data, (view) => ({ ...view, pendingAgentCommands: frame.commands }));
  }
}

// --- Fetch results ----------------------------------------------------------

/** A page a query function read, with the frames that arrived during its read. */
export type FetchedTailPage = RoomTailPage & { readonly live?: LiveFrame[] };
const fetchedPages = new WeakSet<object>();

export function fetchedPage<T extends RoomPage>(page: T): T {
  fetchedPages.add(page);
  return page;
}

const sameCursor = (a: RoomHistoryCursor | null | undefined, b: RoomHistoryCursor | null | undefined) =>
  Boolean(a && b && a.id === b.id && a.createdAt === b.createdAt);

/**
 * The query's `structuralSharing`: how a fetch result lands in the cache.
 *
 * TanStack builds an infinite fetch result from the pages it held when the
 * fetch started, which would drop frames written meanwhile. So only the pages
 * this fetch read are taken, merged into the current pages: a fresh newest
 * page replaces the tail (keeping later rows) and replays its frames in
 * arrival order; an older page replaces its own cursor's page or is appended
 * when the pages still end at its cursor. A manual write is taken as is.
 */
export function mergeRoomFetch(previous: unknown, next: unknown): unknown {
  const prev = previous as RoomPages | undefined;
  const incoming = next as RoomPages | undefined;
  if (!incoming?.pages?.some((page) => fetchedPages.has(page))) return prev && incoming ? replaceEqualDeep(prev, incoming) : incoming;
  let result = prev;
  incoming.pages.forEach((page, index) => {
    if (!fetchedPages.has(page)) return;
    if (page.kind === 'tail') {
      const { live, ...tail } = page as FetchedTailPage;
      result = replaceRoomTail(result, tail.view, tail.stamp);
      for (const frame of live ?? []) result = applyLiveFrame(result, frame);
      return;
    }
    const cursor = incoming.pageParams[index] ?? null;
    const at = result ? result.pageParams.findIndex((held, i) => i > 0 && sameCursor(held, cursor)) : -1;
    if (result && at > 0) {
      result = { ...result, pages: result.pages.map((held, i) => (i === at ? page : held)) };
    } else if (cursor) {
      result = appendOlderPage(result, page, cursor);
    }
  });
  return prev && result ? replaceEqualDeep(prev, result) : result;
}

export function updateRoomView(scope: string | null, roomId: string, update: (view: RoomView) => RoomView): void {
  if (!scope) return;
  roomQueryClient.setQueryData<RoomPages>(roomQueryKey(scope, roomId), (data) => data && updateTail(data, update));
}

export function updateRoomPages(
  scope: string | null, roomId: string, update: (data: RoomPages | undefined) => RoomPages | undefined,
): void {
  if (!scope) return;
  const key = roomQueryKey(scope, roomId);
  if (!roomQueryClient.getQueryData(key)) return;
  roomQueryClient.setQueryData<RoomPages>(key, update);
}

// --- Persistence ------------------------------------------------------------

type RoomStorage = {
  getString(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  getAllKeys(): string[];
};
const memory = new Map<string, string>();
let storage: RoomStorage = {
  getString: (key) => memory.get(key),
  set: (key, value) => { memory.set(key, value); },
  delete: (key) => { memory.delete(key); },
  getAllKeys: () => [...memory.keys()],
};

/** surface-storage.ts supplies the device store (MMKV, or browser storage on web). */
export function configureRoomQueryStorage(store: RoomStorage): void {
  storage = store;
}

const PERSIST_PREFIX = 'room';
const PERSIST_BUSTER = 'room-pages-1';
const PERSIST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PERSIST_DELAY_MS = 1_000;
type Started = { generation: number; stamp: number; queryKey: QueryKey };
const pendingWrites = new Map<string, Started>();
const started = (queryKey: QueryKey): Started => ({ generation: clientResetGeneration(), stamp: nextSurfaceStamp(), queryKey });
function isCurrent({ generation, stamp, queryKey }: Started): boolean {
  const parts = roomKeyParts(queryKey);
  return Boolean(parts) && generation === clientResetGeneration() &&
    purgeCutoff(roomStoreKey(parts!.scope, parts!.roomId)) < stamp && !isRoomPurged(roomStoreKey(parts!.scope, parts!.roomId));
}
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function persistedKey(scope: string, roomId: string) {
  return `${PERSIST_PREFIX}-${hashKey(roomQueryKey(scope, roomId))}`;
}

/** The newest page only, capped to the Room read's own size. */
function persistableRoomView(view: RoomView): RoomView {
  if (view.messages.length <= ROOM_VIEW_MESSAGE_LIMIT) return view;
  const { historyComplete: _complete, ...tail } = view;
  return { ...tail, messages: view.messages.slice(-ROOM_VIEW_MESSAGE_LIMIT) };
}

type PersistedRoom = { queryKey: QueryKey; queryHash: string; buster: string; state: { data: RoomPages; dataUpdatedAt: number; errorUpdatedAt: number } };

function persistedRoom(scope: string, roomId: string, view: RoomView, dataUpdatedAt: number): PersistedRoom {
  const queryKey = roomQueryKey(scope, roomId);
  return {
    queryKey, queryHash: hashKey(queryKey), buster: PERSIST_BUSTER,
    state: { data: { pages: [{ kind: 'tail', view: persistableRoomView(view), stamp: 0 }], pageParams: [null] }, dataUpdatedAt, errorUpdatedAt: 0 },
  };
}

/** A saved Room is read through the same guard as a server response. */
function readPersistedValue(raw: string): PersistedRoom {
  const value = JSON.parse(raw) as PersistedRoom;
  const parts = roomKeyParts(value.queryKey ?? []);
  const page = value.state?.data?.pages?.[0];
  const view = page?.kind === 'tail' ? readRoomView(stripRetiredAgentNotices(page.view)) : null;
  if (!parts || !view || view.room.id !== parts.roomId) throw new Error('Unreadable saved Room');
  return { ...value, state: { ...value.state, data: { pages: [{ kind: 'tail', view, stamp: 0 }], pageParams: [null] } } };
}

/** TanStack's per-query persister over the device store. Saves the newest page. */
const roomPersister = experimental_createQueryPersister<string>({
  storage: {
    getItem: (key) => storage.getString(key) ?? null,
    setItem: (key, value) => {
      // Commit only a write whose Room is still current: no account change,
      // no purge since it started, still in the cache.
      const started = pendingWrites.get(key);
      if (!started || !isCurrent(started) || !roomQueryClient.getQueryCache().find({ queryKey: started.queryKey, exact: true })) return;
      storage.set(key, value);
    },
    removeItem: (key) => storage.delete(key),
  },
  prefix: PERSIST_PREFIX,
  buster: PERSIST_BUSTER,
  maxAge: PERSIST_MAX_AGE_MS,
  refetchOnRestore: false,
  filters: { queryKey: ['room'] },
  serialize: (persisted) => {
    const parts = roomKeyParts(persisted.queryKey);
    const view = tailView(persisted.state.data as RoomPages | undefined);
    if (!parts || !view) return JSON.stringify({});
    return JSON.stringify(persistedRoom(parts.scope, parts.roomId, view, persisted.state.dataUpdatedAt));
  },
});

function loadPersistedRoom(scope: string, roomId: string): PersistedRoom | undefined {
  const queryHash = hashKey(roomQueryKey(scope, roomId));
  const storageKey = `${PERSIST_PREFIX}-${queryHash}`;
  const raw = storage.getString(storageKey);
  if (!raw || holdsPlaceholderAgent(raw)) return undefined;
  try {
    const value = readPersistedValue(raw);
    const updatedAt = value.state.dataUpdatedAt;
    if (value.queryHash === queryHash && hashKey(value.queryKey) === queryHash && value.buster === PERSIST_BUSTER &&
        Number.isFinite(updatedAt) && updatedAt > 0 && Date.now() - updatedAt <= PERSIST_MAX_AGE_MS) return value;
  } catch {
    // An unreadable copy is dropped below.
  }
  storage.delete(storageKey);
  return undefined;
}

/** The saved newest page, read synchronously. */
export function readPersistedRoom(scope: string, roomId: string): RoomPages | undefined {
  return loadPersistedRoom(scope, roomId)?.state.data;
}

function persistRoom(scope: string, roomId: string): Promise<void> {
  persistTimers.delete(roomStoreKey(scope, roomId));
  if (isRoomPurged(roomStoreKey(scope, roomId)) || !roomQueryClient.getQueryData(roomQueryKey(scope, roomId))) return Promise.resolve();
  pendingWrites.set(persistedKey(scope, roomId), started(roomQueryKey(scope, roomId)));
  return roomPersister.persistQueryByKey(roomQueryKey(scope, roomId), roomQueryClient);
}

export function flushPersistedRooms(): Promise<void> {
  const writes = [...persistTimers].map(([key, timer]) => {
    clearTimeout(timer);
    const [scope, roomId] = key.split('\u0000') as [string, string];
    return persistRoom(scope, roomId);
  });
  return Promise.all(writes).then(() => undefined);
}

// Live frames and the viewer's own writes are saved too, not only fetches.
roomQueryClient.getQueryCache().subscribe((event) => {
  if (event.type !== 'updated' || event.action.type !== 'success') return;
  const parts = roomKeyParts(event.query.queryKey);
  if (!parts) return;
  const key = roomStoreKey(parts.scope, parts.roomId);
  if (persistTimers.has(key)) return;
  persistTimers.set(key, setTimeout(() => void persistRoom(parts.scope, parts.roomId), PERSIST_DELAY_MS));
});

/** Hydrate only the Room being opened for this viewer. */
export function restorePersistedRoom(scope: string, roomId: string): void {
  const key = roomQueryKey(scope, roomId);
  if (roomQueryClient.getQueryData(key) || isRoomPurged(roomStoreKey(scope, roomId))) return;
  let saved: PersistedRoom | undefined;
  try {
    saved = loadPersistedRoom(scope, roomId);
  } catch {
    return;
  }
  if (saved) roomQueryClient.setQueryData(key, saved.state.data, { updatedAt: saved.state.dataUpdatedAt });
}

/** Copy a Room page an earlier build saved in the surface cache, unless a newer one is saved. */
export function adoptLegacyRoom(scope: string, roomId: string, raw: string | undefined): void {
  if (!raw || storage.getString(persistedKey(scope, roomId)) || holdsPlaceholderAgent(raw)) return;
  try {
    const view = readRoomView(stripRetiredAgentNotices(JSON.parse(raw) as unknown));
    if (view?.room.id === roomId)
      storage.set(persistedKey(scope, roomId), JSON.stringify(persistedRoom(scope, roomId, view, Date.now())));
  } catch {
    // An unreadable legacy copy is only retired.
  }
}

/** Another tab removed a saved Room page: that Room was purged or signed out there. */
export function storedRoomRemoved(key: string): void {
  if (!key.startsWith(`${PERSIST_PREFIX}-`)) return;
  let parts: { scope: string; roomId: string } | null = null;
  try {
    parts = roomKeyParts(JSON.parse(key.slice(PERSIST_PREFIX.length + 1)) as QueryKey);
  } catch {
    return;
  }
  if (parts) accessEnded(parts.scope, parts.roomId);
}

let accessEnded = (scope: string, roomId: string) => removeRoomQuery(scope, roomId);

/** surface-storage.ts routes a refusal through the Room purge (fence, query, disk, outbox). */
export function configureRoomAccessEnded(handler: (scope: string, roomId: string) => void): void {
  accessEnded = handler;
}

/** A read was refused (401/403/404): every copy of the Room goes. */
export function roomAccessEnded(scope: string, roomId: string): void {
  accessEnded(scope, roomId);
}

/** Access to the Room ended: drop every page and the saved copy. */
export function removeRoomQuery(scope: string, roomId: string): void {
  const key = roomStoreKey(scope, roomId);
  clearTimeout(persistTimers.get(key));
  persistTimers.delete(key);
  const queryKey = roomQueryKey(scope, roomId);
  void roomQueryClient.cancelQueries({ queryKey });
  roomQueryClient.removeQueries({ queryKey });
  storage.delete(persistedKey(scope, roomId));
}

export function clearRoomQueries(): void {
  pendingWrites.clear();
  liveDuringReads.clear();
  for (const timer of persistTimers.values()) clearTimeout(timer);
  persistTimers.clear();
  void roomQueryClient.cancelQueries({ queryKey: ['room'] });
  roomQueryClient.removeQueries({ queryKey: ['room'] });
  for (const key of storage.getAllKeys()) if (key.startsWith(`${PERSIST_PREFIX}-`)) storage.delete(key);
}

// Another account's Rooms never show, from memory or from disk.
subscribeClientReset(clearRoomQueries);

/** A loaded row of this Room, from any page. */
export function roomMessageRecord(scope: string | null, roomId: string, id: string): RoomViewMessage | undefined {
  return scope ? findRoomMessage(roomQueryClient.getQueryData<RoomPages>(roomQueryKey(scope, roomId)), id) : undefined;
}

/** Results of the viewer's own writes, applied to the open Room's query. */
export function roomWrites(scope: () => string | null, roomId: string) {
  return {
    applyRoomRepositoryResult(result: RoomRepositoryResult) {
      if (result.channelId !== roomId) return;
      updateRoomView(scope(), roomId, (view) => (view.repository?.updatedAt ?? -1) > result.updatedAt ? view : {
        ...view,
        repositoryResolution: 'repository',
        repository: { ...result.binding, targetBranch: result.targetBranch, updatedAt: result.updatedAt,
          githubEventsEnabled: result.githubEventsEnabled },
      });
    },
    clearRoomRepository() {
      updateRoomView(scope(), roomId, (view) => ({ ...view, repository: undefined, repositoryResolution: 'none' }));
    },
    applyRoomMessageResult(message: RoomViewMessage) {
      updateRoomPages(scope(), roomId, (data) => upsertRoomMessage(data, message));
    },
    applyPendingAgentCommands(commands: NonNullable<RoomView['pendingAgentCommands']>) {
      if (!commands.length) return;
      updateRoomView(scope(), roomId, (view) => {
        const active = new Set(view.latestAgentTurns.map((turn) => turn.requestId));
        const pending = [...(view.pendingAgentCommands ?? [])];
        for (const command of commands) {
          if (!active.has(command.requestId) && !pending.some((row) => row.requestId === command.requestId)) pending.push(command);
        }
        return { ...view, pendingAgentCommands: pending };
      });
    },
    applyRoomName(name: string, expected?: string) {
      updateRoomView(scope(), roomId, (view) =>
        expected !== undefined && view.room.name !== expected ? view : { ...view, room: { ...view.room, name } });
    },
    applyRoomReviewer(reviewerAgentId: string | undefined) {
      updateRoomView(scope(), roomId, (view) => ({ ...view, room: { ...view.room, reviewerAgentId } }));
    },
  };
}
