import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomHistoryView, RoomView, RoomViewMessage } from '@beeline/api-contract/phone';

const server = vi.hoisted(() => ({
  room: null as null | ((roomId: string) => Promise<RoomView>),
  history: null as null | ((roomId: string, before?: { createdAt: number; id: string }) => Promise<RoomHistoryView>),
}));
vi.mock('@/sync/transport/room-view-client', () => ({
  RoomViewClient: class {
    room(roomId: string) { return server.room!(roomId); }
    history(roomId: string, before?: { createdAt: number; id: string }) { return server.history!(roomId, before); }
  },
}));

import { hashKey } from '@tanstack/react-query';
import { publishPhoneLiveEvent } from '@/sync/transport/phone-live-events';
import { clientResetGeneration, resetClientState } from '@/sync/client-reset';
import { observeRoomLiveState } from './room-live-state';
import { RoomViewHttpError } from '@/sync/transport/phone-socket-error';
import {
  appendOlderPage, applyRoomTurn, configureRoomQueryStorage, storedRoomRemoved, flushPersistedRooms, olderRows, readPersistedRoom, replaceRoomTail, restorePersistedRoom,
  roomQueryClient, roomQueryKey, tailView, upsertRoomMessage, type RoomPages,
} from './room-query';
import { fetchAround, fetchOlderRoomPage, olderRoomCursor, prefetchRoom, readOlderRoomPage, refreshRoomTail, roomQueryOptions } from './room-read';
import { InfiniteQueryObserver } from '@tanstack/react-query';
import { purgeRoom } from './room-store';
import { readmitRoom, recordRoomCoverageWatermark } from './room-fence';
import { nextSurfaceStamp } from './surface-clock';
import { identityScope } from './identity-records';

const AGENT = 'a'.repeat(64);
const ROOM = '11111111-1111-4111-8111-111111111111';
const viewer = { relayUrl: 'https://relay.test', viewerPubkey: 'viewer' };
const scope = identityScope(viewer.relayUrl, viewer.viewerPubkey);
const key = roomQueryKey(scope, ROOM);
const stored = new Map<string, string>();
const readSaved = vi.fn((name: string) => stored.get(name));
const scanSaved = vi.fn(() => [...stored.keys()]);
configureRoomQueryStorage({
  getString: readSaved,
  set: (name, value) => { stored.set(name, value); },
  delete: (name) => { stored.delete(name); },
  getAllKeys: scanSaved,
});
const stopLive = observeRoomLiveState(() => viewer);
afterAll(stopLive);

const emptyRoom = (): RoomView => ({
  room: { id: ROOM, workspaceId: 'workspace', name: 'Room', archived: false, createdAt: 1, updatedAt: 1 },
  messages: [],
  members: [],
  latestAgentTurns: [],
  viewer: {
    identity: { pubkey: 'viewer', kind: 'human', name: 'Captain' },
    role: 'owner',
    permissions: { send: true, manage: true },
  },
  repositoryResolution: 'none',
  watchFilters: [{ '#h': [ROOM] }],
});
const message = (id: string, createdAt: number, text = id): RoomViewMessage => ({
  id, text, createdAt, author: { pubkey: AGENT, kind: 'agent', name: 'Greeter' }, presentation: 'message',
});
const loaded = (view: RoomView) => replaceRoomTail(undefined, view, 1);
const ids = (view: RoomView | undefined) => view?.messages.map((row) => row.id);
const equalAuthor = (row: RoomViewMessage, author: RoomViewMessage['author']) =>
  JSON.stringify(row.author) === JSON.stringify(author);
const cached = () => roomQueryClient.getQueryData<RoomPages>(key);

beforeEach(() => {
  resetClientState();
  stored.clear();
  server.room = null;
  server.history = null;
});

describe('Room query updates', () => {
  it('keeps timed-out Room enrichment until an authoritative read clears it', () => {
    const room = emptyRoom();
    const author = room.viewer.identity;
    const row = { id: 'message', author, text: 'Hello', createdAt: 1, presentation: 'message' as const };
    const member = { identity: author, role: 'owner' as const };
    const plain = { ...room, messages: [row], members: [member] };
    const warm = { ...plain, messages: [{ ...row, mentionPubkeys: [author.pubkey] }],
      members: [{ ...member, presence: { status: 'online' as const, observedAt: 1 } }],
      viewer: { ...room.viewer, readCursor: { messageId: null, firstUnreadMessageId: row.id } } };
    const afterTimeout = replaceRoomTail(loaded(warm), { ...plain, unavailableEnrichment: ['presence', 'readCursor', 'tags'] }, 2);
    expect(tailView(afterTimeout)).toMatchObject(warm);
    expect(tailView(replaceRoomTail(afterTimeout, plain, 3))).toEqual(plain);
  });

  it('applies committed message deltas idempotently and in time order', () => {
    const newestFirst = upsertRoomMessage(loaded(emptyRoom()), message('message-2', 2));
    const ordered = upsertRoomMessage(newestFirst, message('message-1', 1));
    const duplicate = upsertRoomMessage(ordered, message('message-2', 2));
    expect(ids(tailView(ordered))).toEqual(['message-1', 'message-2']);
    expect(duplicate).toBe(ordered);
  });

  it('keeps pending commands through a working turn and drops them when it ends', () => {
    const pending = { requestId: 'request', agentPubkey: AGENT, createdAt: 1 };
    const data = loaded({ ...emptyRoom(), pendingAgentCommands: [pending] });
    const working = { requestId: 'request', agentPubkey: AGENT, status: 'working' as const, createdAt: 2 };
    expect(tailView(applyRoomTurn(data, working))?.pendingAgentCommands).toEqual([pending]);
    expect(tailView(applyRoomTurn(data, { ...working, status: 'complete' }))?.pendingAgentCommands).toEqual([]);
  });

  it('takes a newer card version from a later Room read', () => {
    const card: RoomViewMessage = { ...message('computer-card', 2), presentation: 'card',
      computerSession: { id: 'session', url: 'https://example.test/s/', title: 'Chrome', status: 'live' } };
    const live = upsertRoomMessage(loaded(emptyRoom()), card);
    const read = replaceRoomTail(live, { ...emptyRoom(), messages: [{ ...card,
      computerSession: { ...card.computerSession!, status: 'ended' }, version: 1 }] }, 2);
    expect(tailView(read)?.messages[0]?.computerSession?.status).toBe('ended');
  });

  it('keeps earlier corner work rows while live updates arrive and after the turn ends', () => {
    const corner: RoomView = { ...emptyRoom(), parent: { id: 'parent', name: 'Parent' } };
    const output = (id: string, createdAt: number): RoomViewMessage => ({
      ...message(id, createdAt, ''), presentation: 'activity', requestId: 'request',
      activity: [{ kind: 'output', title: 'Update', text: id }],
    });
    const live = [1, 2, 3].reduce<RoomPages | undefined>((data, at) => applyRoomTurn(
      upsertRoomMessage(data, output(`update-${at}`, at)),
      { requestId: 'request', agentPubkey: AGENT, status: 'working', createdAt: at },
    ), loaded(corner));
    expect(tailView(live)?.toolRows?.map((row) => row.id)).toEqual(['update-1', 'update-2', 'update-3']);
    const settled = applyRoomTurn(live, { requestId: 'request', agentPubkey: AGENT, status: 'complete', createdAt: 4 });
    expect(tailView(settled)?.toolRows?.map((row) => row.id)).toEqual(['update-1', 'update-2', 'update-3']);
  });

  it('converges delta-first state to the same full Room read', () => {
    const turn = { requestId: 'request', agentPubkey: AGENT, status: 'complete' as const, createdAt: 2 };
    const full = { ...emptyRoom(), messages: [message('reply', 3)], latestAgentTurns: [turn] };
    const deltaFirst = upsertRoomMessage(applyRoomTurn(loaded(emptyRoom()), turn), message('reply', 3));
    expect(tailView(replaceRoomTail(deltaFirst, full, 2))).toEqual(full);
  });

  it('keeps a live message that arrived after a stale Room read started', () => {
    const data = upsertRoomMessage(loaded({ ...emptyRoom(), messages: [message('older', 1)] }), message('newest', 2));
    expect(ids(tailView(replaceRoomTail(data, { ...emptyRoom(), messages: [message('older', 1)] }, 2))))
      .toEqual(['older', 'newest']);
  });

  it('keeps a newer turn revision over an older Room read', () => {
    const working = { requestId: 'request', agentPubkey: AGENT, status: 'working' as const, createdAt: 2, version: 1 };
    const done = { ...working, status: 'complete' as const, version: 2 };
    const data = applyRoomTurn(loaded({ ...emptyRoom(), latestAgentTurns: [working] }), done);
    expect(tailView(replaceRoomTail(data, { ...emptyRoom(), latestAgentTurns: [working] }, 2))?.latestAgentTurns)
      .toEqual([done]);
  });

  it('edits a row in an older page and ignores an edit or delete for a row no page holds', () => {
    const tail = { ...emptyRoom(), messages: [message('tail', 10)] };
    const data: RoomPages = {
      pages: [{ kind: 'tail', view: tail, stamp: 1 }, { kind: 'older', messages: [message('old', 5)], stamp: 1 }],
      pageParams: [null, { createdAt: 10, id: 'tail' }],
    };
    const edited = upsertRoomMessage(data, { ...message('old', 5, 'edited'), version: 1 });
    expect(olderRows(edited).map((row) => row.text)).toEqual(['edited']);
    expect(upsertRoomMessage(data, { ...message('unloaded', 1, 'edit'), version: 1 })).toBe(data);
    expect(upsertRoomMessage(data, { ...message('unloaded', 1), deleted: true })).toBe(data);
    expect(upsertRoomMessage(undefined, message('any', 1))).toBeUndefined();
  });

  it('never turns an edit of an unloaded row into a ghost row, also inside the loaded range or on an empty page', () => {
    const data = loaded({ ...emptyRoom(), messages: [message('first', 1), message('last', 10)] });
    expect(upsertRoomMessage(data, { ...message('unloaded', 5, 'edit'), version: 1 })).toBe(data);
    const empty = loaded(emptyRoom());
    expect(upsertRoomMessage(empty, { ...message('unloaded', 5, 'edit'), version: 2 })).toBe(empty);
    expect(ids(tailView(upsertRoomMessage(data, message('new', 5))))).toEqual(['first', 'new', 'last']);
  });

  it('drops an older page read from a cursor the pages no longer end at', () => {
    const before = { createdAt: 10, id: 'tail' };
    const data = loaded({ ...emptyRoom(), messages: [message('tail', 10)] });
    const page = { kind: 'older' as const, messages: [message('old', 5)], stamp: 1 };
    expect(olderRows(appendOlderPage(data, page, before)).map((row) => row.id)).toEqual(['old']);
    const replaced = replaceRoomTail(data, { ...emptyRoom(), messages: [message('newer', 50)] }, 2);
    expect(appendOlderPage(replaced, page, before)).toBe(replaced);
  });

  it('shows a live rename on held rows: a newer cached edit and an older history page', () => {
    const minerva = { pubkey: AGENT, kind: 'agent' as const, name: 'Minerva', handle: 'minerva', avatar: '/minerva.webp' };
    const juno = { ...minerva, name: 'Juno', handle: 'juno', avatar: '/juno.webp' };
    const by = (author: typeof minerva) => (row: RoomViewMessage) => ({ ...row, author });
    const data: RoomPages = {
      pages: [{ kind: 'tail', view: { ...emptyRoom(), messages: [{ ...message('edited', 10, 'edited'), version: 2 }].map(by(minerva)) }, stamp: 1 },
        { kind: 'older', messages: [message('old', 5)].map(by(minerva)), stamp: 1 }],
      pageParams: [null, { createdAt: 10, id: 'edited' }],
    };
    const live = replaceRoomTail(data, { ...emptyRoom(), messages: [{ ...message('edited', 10, 'first'), version: 1 }].map(by(juno)) }, 2);
    expect(tailView(live)?.messages).toEqual([{ ...message('edited', 10, 'edited'), version: 2, author: juno }]);
    expect(olderRows(live)).toEqual([{ ...message('old', 5), author: juno }]);
  });

  it('keeps rows that slid out of a fresh tail instead of skipping them', () => {
    const rows = Array.from({ length: 4 }, (_, index) => message(`row-${index}`, index + 1));
    const data = loaded({ ...emptyRoom(), messages: rows.slice(0, 3) });
    const fresh = replaceRoomTail(data, { ...emptyRoom(), messages: rows.slice(1) }, 2);
    expect(ids(tailView(fresh))).toEqual(['row-0', 'row-1', 'row-2', 'row-3']);
  });
});

describe('Room socket listener', () => {
  it('writes committed frames into a loaded Room and nothing into an unloaded one', () => {
    roomQueryClient.setQueryData(key, loaded(emptyRoom()));
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: message('live', 2) });
    publishPhoneLiveEvent({ type: 'message-delta', roomId: 'other', message: message('elsewhere', 2) });
    expect(ids(tailView(cached()))).toEqual(['live']);
    expect(roomQueryClient.getQueryData(roomQueryKey(scope, 'other'))).toBeUndefined();
  });

  it('drops a late frame for a purged Room, so the removed Room never reappears', () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('kept', 1)] }));
    purgeRoom({ relayOrigin: viewer.relayUrl, viewerPubkey: viewer.viewerPubkey, endpoint: `/room/${ROOM}` });
    expect(cached()).toBeUndefined();
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: message('late', 2) });
    roomQueryClient.setQueryData(key, loaded(emptyRoom()));
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: message('later', 3) });
    expect(ids(tailView(cached()))).toEqual([]);
  });

  it('marks the Room stale on a watermark gap and reads only its newest page again', async () => {
    const older = { kind: 'older' as const, messages: [message('old', 1)], stamp: 1 };
    roomQueryClient.setQueryData<RoomPages>(key, {
      pages: [{ kind: 'tail', view: { ...emptyRoom(), messages: [message('tail', 5)] }, stamp: 1 }, older],
      pageParams: [null, { createdAt: 5, id: 'tail' }],
    });
    publishPhoneLiveEvent({ type: 'invalidate', reason: 'watermark-gap', roomId: ROOM });
    expect(roomQueryClient.getQueryState(key)?.isInvalidated).toBe(true);
    server.room = async () => ({ ...emptyRoom(), messages: [message('tail', 5), message('missed', 6)] });
    server.history = vi.fn();
    await refreshRoomTail(scope, ROOM);
    expect(ids(tailView(cached()))).toEqual(['tail', 'missed']);
    expect(cached()?.pages[1]).toBe(older);
    expect(server.history).not.toHaveBeenCalled();
  });

  it('keeps a message that arrives during a cold open, before the Room has any page', async () => {
    let respond!: (view: RoomView) => void;
    server.room = () => new Promise((resolve) => { respond = resolve; });
    const read = refreshRoomTail(scope, ROOM);
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: message('live', 9) });
    expect(cached()).toBeUndefined();
    respond({ ...emptyRoom(), messages: [message('older', 1)] });
    await read;
    expect(ids(tailView(cached()))).toEqual(['older', 'live']);
  });

  it('replays frames from a read in arrival order, so a finished turn still clears its activity row', async () => {
    let respond!: (view: RoomView) => void;
    server.room = () => new Promise((resolve) => { respond = resolve; });
    const read = refreshRoomTail(scope, ROOM);
    const working = { requestId: 'request', agentPubkey: AGENT, status: 'working' as const, createdAt: 2, version: 1 };
    const activity = { ...message('activity', 3, ''), presentation: 'activity' as const, requestId: 'request',
      activity: [{ kind: 'thinking' as const, text: 'Looking' }] } as RoomViewMessage;
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: activity });
    publishPhoneLiveEvent({ type: 'turn-delta', roomId: ROOM, turn: { ...working, status: 'complete', version: 2 } });
    respond({ ...emptyRoom(), messages: [message('reply-before', 1)], latestAgentTurns: [working] });
    await read;
    expect(ids(tailView(cached()))).toEqual(['reply-before']);
    expect(tailView(cached())?.latestAgentTurns[0]?.status).toBe('complete');
  });

  it('does not purge for a refusal that arrives after the Room was purged and admitted again', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    let refuse!: (error: unknown) => void;
    server.history = () => new Promise((_resolve, reject) => { refuse = reject; });
    const read = readOlderRoomPage(scope, ROOM, { createdAt: 10, id: 'tail' });
    purgeRoom({ relayOrigin: viewer.relayUrl, viewerPubkey: viewer.viewerPubkey, endpoint: `/room/${ROOM}` });
    readmitRoom(scope, ROOM, nextSurfaceStamp());
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('admitted', 20)] }));
    refuse(new RoomViewHttpError(403, 'forbidden'));
    await expect(read).rejects.toThrow('earlier session or a removed Room');
    expect(ids(tailView(cached()))).toEqual(['admitted']);
  });

  it('keeps a live message that arrives while fetchNextPage reads an older page', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    let respond!: (page: RoomHistoryView) => void;
    server.history = () => new Promise((resolve) => { respond = resolve; });
    const observer = new InfiniteQueryObserver(roomQueryClient, roomQueryOptions(scope, ROOM));
    const next = observer.fetchNextPage();
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: message('live', 11) });
    respond({ roomId: ROOM, messages: [message('old', 5)] });
    await next;
    expect(ids(tailView(cached()))).toEqual(['tail', 'live']);
    expect(olderRows(cached()).map((row) => row.id)).toEqual(['old']);
  });

  it('keeps a live message that arrives while a gap read refreshes the newest page', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    let respond!: (view: RoomView) => void;
    server.room = () => new Promise((resolve) => { respond = resolve; });
    const read = refreshRoomTail(scope, ROOM);
    publishPhoneLiveEvent({ type: 'message-delta', roomId: ROOM, message: message('live', 11) });
    respond({ ...emptyRoom(), messages: [message('tail', 10)] });
    await read;
    expect(ids(tailView(cached()))).toEqual(['tail', 'live']);
  });

  it('keeps a read mark and command queue that arrive during a Room read', async () => {
    roomQueryClient.setQueryData(key, loaded(emptyRoom()));
    let respond!: (view: RoomView) => void;
    server.room = () => new Promise((resolve) => { respond = resolve; });
    const read = refreshRoomTail(scope, ROOM);
    const commands = [{ requestId: 'request', agentPubkey: AGENT, createdAt: 2 }];
    const readCursor = { messageId: 'seen', firstUnreadMessageId: null };
    publishPhoneLiveEvent({ type: 'room-commands', roomId: ROOM, commands });
    publishPhoneLiveEvent({ type: 'read-state', roomId: ROOM, readCursor });
    respond(emptyRoom());
    const view = await read;
    expect(view.pendingAgentCommands).toEqual(commands);
    expect(view.viewer.readCursor).toEqual(readCursor);
  });
});

describe('Room reads', () => {
  it('drops an account’s Rooms from memory and disk when the account changes', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('private', 1)] }));
    await flushPersistedRooms();
    expect(readPersistedRoom(scope, ROOM)).toBeDefined();
    resetClientState();
    expect(cached()).toBeUndefined();
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();
  });

  it('purges memory and disk when any read is refused, also a second time after the Room was readmitted', async () => {
    const address = { relayOrigin: viewer.relayUrl, viewerPubkey: viewer.viewerPubkey, endpoint: `/room/${ROOM}` };
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('kept', 1)] }));
    await flushPersistedRooms();
    server.history = async () => { throw new RoomViewHttpError(403, 'forbidden'); };
    await expect(readOlderRoomPage(scope, ROOM, { createdAt: 1, id: 'kept' })).rejects.toThrow();
    expect(cached()).toBeUndefined();
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();

    purgeRoom(address);
    readmitRoom(scope, ROOM, nextSurfaceStamp());
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('back', 2)] }));
    await flushPersistedRooms();
    expect(readPersistedRoom(scope, ROOM)).toBeDefined();
    server.room = async () => { throw new RoomViewHttpError(404, 'gone'); };
    await expect(refreshRoomTail(scope, ROOM)).rejects.toThrow();
    expect(cached()).toBeUndefined();
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();
  });

  it('drops a Room another tab removed, so it is neither shown nor saved again here', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('kept', 1)] }));
    storedRoomRemoved(`room-${hashKey(key)}`);
    expect(cached()).toBeUndefined();
    await flushPersistedRooms();
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();
  });

  it('keeps a save that was in flight at sign-out from writing the Room back', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('private', 1)] }));
    const saving = flushPersistedRooms();
    resetClientState();
    await saving;
    expect(readPersistedRoom(scope, ROOM)).toBeUndefined();
  });

  it('does not restore the saved page after sign-out clears the Room', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('b'.repeat(64), 1)] }));
    await flushPersistedRooms();
    resetClientState();
    restorePersistedRoom(scope, ROOM);
    expect(cached()).toBeUndefined();
  });

  it('restores only the selected Room and drops it on sign-out', async () => {
    const privateId = 'c'.repeat(64);
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message(privateId, 1)] }));
    const otherRoomId = '22222222-2222-4222-8222-222222222222';
    const otherKey = roomQueryKey(scope, otherRoomId);
    const other = emptyRoom();
    roomQueryClient.setQueryData(otherKey, loaded({ ...other, room: { ...other.room, id: otherRoomId } }));
    await flushPersistedRooms();
    roomQueryClient.clear();
    readSaved.mockClear();
    scanSaved.mockClear();
    restorePersistedRoom(scope, ROOM);
    expect(ids(tailView(cached()))).toEqual([privateId]);
    expect(roomQueryClient.getQueryData(otherKey)).toBeUndefined();
    expect(scanSaved).not.toHaveBeenCalled();
    expect(readSaved).toHaveBeenCalledExactlyOnceWith(`room-${hashKey(key)}`);
  });

  it('prefetches only when the known Room has a gap or is missing the target', async () => {
    const target = 'a'.repeat(64);
    const view = { ...emptyRoom(), messages: [message(target, 1)], coverageWatermark: 'caught-up' };
    roomQueryClient.setQueryData(key, loaded(view));
    recordRoomCoverageWatermark(scope, ROOM, view.coverageWatermark);
    const read = vi.fn(async () => view);
    server.room = read;
    await prefetchRoom(scope, ROOM, target);
    expect(read).not.toHaveBeenCalled();
    await roomQueryClient.invalidateQueries({ queryKey: key, refetchType: 'none' });
    await prefetchRoom(scope, ROOM, target);
    expect(read).toHaveBeenCalledOnce();
  });

  it('offers history only when the server has not exhausted the transcript', () => {
    const view = { ...emptyRoom(), messages: [message('oldest', 1)] };
    expect(olderRoomCursor(loaded(view))).toEqual({ id: 'oldest', createdAt: 1 });
    expect(olderRoomCursor(loaded({ ...view, historyComplete: true }))).toBeUndefined();
  });

  it('drops a tail read queued behind history when the account changes while it waits', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    server.history = () => new Promise(() => undefined);
    server.room = vi.fn(async () => emptyRoom());
    const observer = new InfiniteQueryObserver(roomQueryClient, roomQueryOptions(scope, ROOM));
    void observer.fetchNextPage().catch(() => undefined);
    const read = refreshRoomTail(scope, ROOM);
    resetClientState();
    await expect(read).rejects.toThrow('earlier session or a removed Room');
    expect(server.room).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2, 3, 4])('never starts a queued tail read after sign-out (sign-out %i ticks after the awaited history)', async (ticks) => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    let settle!: (page: RoomHistoryView) => void;
    server.history = () => new Promise((resolve) => { settle = resolve; });
    const asked = clientResetGeneration();
    const startedUnder: number[] = [];
    server.room = vi.fn(async () => { startedUnder.push(clientResetGeneration()); return emptyRoom(); });
    const observer = new InfiniteQueryObserver(roomQueryClient, roomQueryOptions(scope, ROOM));
    void observer.fetchNextPage().catch(() => undefined);
    let chain: Promise<unknown> = roomQueryClient.getQueryCache().find({ queryKey: key })!.promise!.catch(() => undefined);
    for (let tick = 0; tick < ticks; tick++) chain = chain.then(() => undefined);
    void chain.then(() => resetClientState());
    const read = refreshRoomTail(scope, ROOM).catch(() => undefined);
    settle({ roomId: ROOM, messages: [message('old', 5)] });
    await read;
    // A request either never started or started while the asking account was current.
    expect(startedUnder.every((generation) => generation === asked)).toBe(true);
  });

  it('reads the newest page for a gap even when another history request is queued with it', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    const pages: Array<(page: RoomHistoryView) => void> = [];
    server.history = () => new Promise((resolve) => { pages.push(resolve); });
    server.room = vi.fn(async () => ({ ...emptyRoom(), messages: [message('tail', 10), message('missed', 11)] }));
    const observer = new InfiniteQueryObserver(roomQueryClient, roomQueryOptions(scope, ROOM));
    const first = observer.fetchNextPage();
    const second = fetchOlderRoomPage(scope, ROOM, (options) => observer.fetchNextPage(options));
    const gap = refreshRoomTail(scope, ROOM);
    pages.shift()!({ roomId: ROOM, messages: [message('old-1', 5)], nextBefore: { createdAt: 5, id: 'old-1' } });
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    pages.shift()?.({ roomId: ROOM, messages: [message('old-2', 2)] });
    await Promise.all([second, gap]);
    expect(ids(tailView(cached()))).toEqual(['tail', 'missed']);
    expect(server.room).toHaveBeenCalledTimes(1);
    expect(olderRows(cached()).map((row) => row.id)).toEqual(['old-2', 'old-1']);
  });

  it('lets a socket-gap read finish when the reader loads older history, and keeps both', async () => {
    roomQueryClient.setQueryData(key, loaded({ ...emptyRoom(), messages: [message('tail', 10)] }));
    let respond!: (view: RoomView) => void;
    server.room = () => new Promise((resolve) => { respond = resolve; });
    server.history = async () => ({ roomId: ROOM, messages: [message('old', 5)] });
    const gap = refreshRoomTail(scope, ROOM);
    const observer = new InfiniteQueryObserver(roomQueryClient, roomQueryOptions(scope, ROOM));
    const older = fetchOlderRoomPage(scope, ROOM, (options) => observer.fetchNextPage(options));
    respond({ ...emptyRoom(), messages: [message('tail', 10), message('missed', 11)] });
    await gap;
    await older;
    expect(ids(tailView(cached()))).toEqual(['tail', 'missed']);
    expect(olderRows(cached()).map((row) => row.id)).toEqual(['old']);
  });

  it('refuses a read that started before the account changed', async () => {
    let respond!: (view: RoomView) => void;
    server.room = () => new Promise((resolve) => { respond = resolve; });
    const read = refreshRoomTail(scope, ROOM);
    resetClientState();
    respond({ ...emptyRoom(), messages: [message('other account', 1)] });
    await expect(read).rejects.toThrow();
    expect(cached()).toBeUndefined();
  });

  it('saves only the newest page, capped to one Room read, and opens it offline', async () => {
    // Saved rows pass the same reader as server rows, which takes hex ids.
    const rows = Array.from({ length: 45 }, (_, index) => message((index + 1).toString(16).padStart(64, '0'), index + 1));
    roomQueryClient.setQueryData<RoomPages>(key, {
      pages: [{ kind: 'tail', view: { ...emptyRoom(), messages: rows.slice(5) }, stamp: 1 },
        { kind: 'older', messages: rows.slice(0, 5), stamp: 1 }],
      pageParams: [null, { createdAt: 6, id: rows[5]!.id }],
    });
    await flushPersistedRooms();
    roomQueryClient.clear();
    const restored = readPersistedRoom(scope, ROOM);
    expect(restored?.pages).toHaveLength(1);
    expect(ids(tailView(restored))).toEqual(rows.slice(15).map((row) => row.id));
  });

  it('Reproduction cached-agent-names: keeps agent names and avatars through save, restore and a live read', async () => {
    const hex = (n: number) => n.toString(16).padStart(64, '0');
    const minerva = { pubkey: AGENT, kind: 'agent' as const, name: 'Minerva', handle: 'minerva', avatar: '/minerva.webp' };
    const rows = Array.from({ length: 30 }, (_, index) => ({ ...message(hex(index + 1), index + 1), author: minerva }));
    roomQueryClient.setQueryData<RoomPages>(key, loaded({ ...emptyRoom(), messages: rows }));
    await flushPersistedRooms();
    roomQueryClient.clear();
    // Offline open: the saved page alone.
    const restored = readPersistedRoom(scope, ROOM);
    expect(tailView(restored)?.messages.every((row) => equalAuthor(row, minerva))).toBe(true);
    // A live read of the newest rows (the oldest slid out) after the agent was renamed.
    const renamed = { ...minerva, name: 'Juno', handle: 'juno', avatar: '/juno.webp' };
    const live = replaceRoomTail(restored, { ...emptyRoom(), messages: [...rows.slice(10), message(hex(31), 31)]
      .map((row) => ({ ...row, author: renamed })) }, 2);
    expect(tailView(live)?.messages).toHaveLength(31);
    expect(tailView(live)?.messages.every((row) => equalAuthor(row, renamed))).toBe(true);
  });

  it('reads older pages until a notification target is loaded', async () => {
    server.room = async () => ({ ...emptyRoom(), messages: [message('tail', 30)] });
    server.history = vi.fn(async (_roomId, before) => before?.id === 'tail'
      ? { roomId: ROOM, messages: [message('page-1', 20)], nextBefore: { createdAt: 20, id: 'page-1' } }
      : { roomId: ROOM, messages: [message('target', 10)], nextBefore: { createdAt: 10, id: 'target' } });
    await fetchAround(scope, ROOM, 'target');
    expect(olderRows(cached()).map((row) => row.id)).toEqual(['target', 'page-1']);
    expect(server.history).toHaveBeenCalledTimes(2);
  });

  it('notifies tail-read observers on authoritative Room reads but not cached restores', async () => {
    const onTailRead = vi.fn();
    const stop = observeRoomLiveState(() => viewer, onTailRead);
    try {
      const m1 = message('1'.repeat(64), 10);
      roomQueryClient.setQueryData(key, replaceRoomTail(undefined, { ...emptyRoom(), messages: [m1] }, 1));
      await flushPersistedRooms();
      roomQueryClient.clear();
      onTailRead.mockClear();

      restorePersistedRoom(scope, ROOM);
      expect(onTailRead).not.toHaveBeenCalled();

      const fresh: RoomView = {
        ...emptyRoom(),
        messages: [m1],
        viewer: {
          ...emptyRoom().viewer,
          readCursor: { messageId: m1.id, firstUnreadMessageId: null, unreadCount: 0 },
        },
      };
      server.room = async () => fresh;
      await refreshRoomTail(scope, ROOM);
      expect(onTailRead).toHaveBeenCalledTimes(1);
      expect(onTailRead).toHaveBeenCalledWith(scope, expect.objectContaining({
        room: expect.objectContaining({ id: ROOM }),
        viewer: expect.objectContaining({
          readCursor: { messageId: m1.id, firstUnreadMessageId: null, unreadCount: 0 },
        }),
      }), expect.any(Number));
    } finally {
      stop();
    }
  });
});
