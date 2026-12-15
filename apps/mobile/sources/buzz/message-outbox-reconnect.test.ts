import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({ stores: new Map<string, Map<string, string>>() }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' }, NativeModules: {},
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('expo-crypto', () => ({ getRandomBytes: (length: number) => new Uint8Array(length).fill(7) }));
vi.mock('@/auth/signin-funnel', () => ({ funnelSuccessfulOperation: async () => undefined }));
vi.mock('@/auth/buzz-identity-storage', () => ({
  loadBuzzIdentity: async () => ({ publicKey: 'c'.repeat(64), secretKey: new Uint8Array() }),
  peekBuzzViewerContext: () => ({ relayUrl: 'https://server.example', viewerPubkey: 'c'.repeat(64) }),
}));
vi.mock('@/buzz/runtime-config', () => ({ getBuzzRuntimeConfig: () => ({ monolithUrl: 'https://server.example' }) }));
vi.mock('@/auth/monolith-session', () => ({
  MONOLITH_REQUEST_TIMEOUT_MS: 15_000, MonolithRequestTimeoutError: class extends Error {},
  monolithSession: { authorization: async () => 'fixture-access' },
}));
vi.mock('react-native-mmkv', () => ({ MMKV: class {
  values: Map<string, string>;
  constructor({ id }: { id: string }) { this.values = fixture.stores.get(id) ?? new Map(); fixture.stores.set(id, this.values); }
  getString(key: string) { return this.values.get(key); }
  set(key: string, value: string) { this.values.set(key, value); }
  delete(key: string) { this.values.delete(key); }
  getAllKeys() { return [...this.values.keys()]; }
} }));

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  sent: string[] = [];
  autoPong = false;
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  onerror?: () => void;
  constructor(_url: string, _protocols: string[]) { Socket.instances.push(this); }
  send(frame: string) {
    this.sent.push(frame);
    if (frame === '{"type":"ping"}' && this.autoPong) this.onmessage?.({ data: '{"type":"pong"}' });
  }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  drop() { this.readyState = 3; this.onclose?.(); }
  requests() { return this.sent.map(value => JSON.parse(value)).filter(frame => frame.t === 'req'); }
  reply(request: { id: string }, result: unknown) {
    this.onmessage?.({ data: JSON.stringify({ t: 'res', id: request.id, ok: true, result }) });
  }
}
const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers(); fixture.stores.clear(); Socket.instances = [];
  vi.stubGlobal('WebSocket', Socket);
});
afterEach(async () => {
  (await import('./message-outbox-storage')).resetMessageOutboxes();
  (await import('@/sync/transport/live-connection')).resetSharedLiveConnection();
  vi.useRealTimers(); vi.unstubAllGlobals();
});
async function setup() {
  const { startMessageOutbox } = await import('./message-outbox-runtime');
  const { sharedLiveConnection } = await import('@/sync/transport/live-connection');
  const { createRoomOutbox } = await import('./message-outbox-storage');
  await startMessageOutbox(); await tick();
  const connection = sharedLiveConnection();
  const reads: Promise<unknown>[] = [];
  await connection.register([{ '#h': ['room-a'] }], () => {
    reads.push(connection.request('readRoom', { roomId: 'room-a' }).catch(error => error));
  });
  const first = Socket.instances[0]!; first.open(); await tick();
  const room = createRoomOutbox('https://server.example', { publicKey: 'c'.repeat(64) }, 'room-a');
  function makeMessage(id = 'a'.repeat(64)) {
    const event = { id, pubkey: 'c'.repeat(64), kind: 9, sig: '', created_at: 1, content: 'Please check this',
      tags: [['h', 'room-a'], ['monolith-attachments', '[]'], ['monolith-mentions', '[]']] };
    const row = { id, text: event.content, createdAt: 1,
      author: { pubkey: event.pubkey, kind: 'human' as const, name: 'Kai' }, presentation: 'message' as const };
    return { event, row };
  }
  async function enqueue(id = 'a'.repeat(64)) {
    const { event, row } = makeMessage(id);
    await room.enqueue(event, row);
    return event;
  }
  return { room, first, connection, reads, enqueue, makeMessage };
}

it('SEND-RECONNECT reopens once and flushes a send that timed out while the app stayed active', async () => {
  const { room, first, reads, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  expect(first.requests()).toHaveLength(1);
  // No native close or online/resume event: the socket still claims to be open.
  await vi.advanceTimersByTimeAsync(15_000); await sending;
  expect(Socket.instances).toHaveLength(2);
  expect(first.readyState).toBe(3);
  expect(room.get(event.id)).toBeDefined();
  const replacement = Socket.instances[1]!; replacement.open(); await tick();
  expect(reads).toHaveLength(0);
  const replay = replacement.requests().find(request => request.op === 'sendRoomMessage');
  expect(replay.args.messageId).toBe(event.id);
  const read = replacement.requests().find(request => request.op === 'readWorkspaces');
  replacement.reply(read, { room: { id: 'room-a' }, messages: [] });
  replacement.reply(replay, { messageId: event.id }); await tick();
  expect(room.list()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  expect(Socket.instances).toHaveLength(2);
  expect(replacement.requests()).toHaveLength(2);
});

it('Reproduction dead-open-socket: a send on a dead OPEN socket is replayed with the same id on a new socket within 4 s', async () => {
  const { room, first, connection, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  const read = connection.request('readRoom', { roomId: 'room-a' });
  expect(first.requests()).toHaveLength(2);
  // The socket swallows every frame, including the liveness ping, and never closes.
  await vi.advanceTimersByTimeAsync(3_500);
  expect(first.sent).toContain('{"type":"ping"}');
  expect(first.readyState).toBe(3);
  expect(Socket.instances).toHaveLength(2);
  const replacement = Socket.instances[1]!; replacement.open(); await tick();
  const replays = replacement.requests().filter(request => request.op === 'sendRoomMessage');
  expect(replays.map(request => request.args.messageId)).toEqual([event.id]);
  for (const request of replacement.requests()) replacement.reply(request, { messageId: event.id });
  await tick();
  // The read waited on the same recovery and retries on the same replacement.
  for (const request of replacement.requests().filter(request => request.op === 'readRoom')) replacement.reply(request, { room: { id: 'room-a' } });
  await expect(read).resolves.toEqual({ room: { id: 'room-a' } });
  await sending; await tick();
  expect(room.list()).toHaveLength(0);
  expect(Socket.instances).toHaveLength(2);
});

it('a replay on a replacement that is also silent becomes Not sent without opening a third socket', async () => {
  const { room, first, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  await vi.advanceTimersByTimeAsync(3_500); await sending;
  expect(first.readyState).toBe(3);
  const replacement = Socket.instances[1]!; replacement.open(); await tick();
  expect(replacement.requests().filter(request => request.op === 'sendRoomMessage')).toHaveLength(1);
  // The replacement swallows every frame too, including its ping.
  await vi.advanceTimersByTimeAsync(3_500); await tick();
  expect(replacement.sent).toContain('{"type":"ping"}');
  expect(replacement.readyState).toBe(3);
  expect(room.state(event.id)?.text).toBe('Not sent');
  expect(Socket.instances).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  // While the banner shows, the socket is readmitted for a read only; the send is never replayed.
  expect(Socket.instances.slice(2).flatMap(socket => socket.requests()).some(request => request.op === 'sendRoomMessage')).toBe(false);
  expect(room.state(event.id)?.text).toBe('Not sent');
});

it('a failed reconnect send becomes a failure without another reconnect or replay loop', async () => {
  const { room, first, connection, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  // A concurrent read must not suppress the send owner's recovery.
  const interruptedRead = connection.request('readRoom', { roomId: 'room-a' }).catch(error => error);
  first.drop(); await sending; await tick();
  expect(Socket.instances).toHaveLength(2);
  const replacement = Socket.instances[1]!; replacement.autoPong = true; replacement.open(); await tick();
  for (const request of replacement.requests().filter(request => request.op === 'readWorkspaces')) replacement.reply(request, {});
  await tick();
  for (const request of replacement.requests().filter(request => request.op === 'readRoom')) replacement.reply(request, {});
  await interruptedRead;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(room.state(event.id)?.text).toBe('Not sent');
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  expect(room.state(event.id)?.text).toBe('Not sent');
  expect(Socket.instances).toHaveLength(2);
  expect(replacement.requests().filter(request => request.op === 'sendRoomMessage')).toHaveLength(1);
});

it('concurrent failed sends share one replacement and each keep their original message id', async () => {
  const { room, enqueue } = await setup();
  const events = await Promise.all([enqueue(), enqueue('b'.repeat(64))]);
  const sends = events.map(event => room.send(event.id)); await tick();
  await vi.advanceTimersByTimeAsync(15_000); await Promise.all(sends);
  expect(Socket.instances).toHaveLength(2);
  const replacement = Socket.instances[1]!; replacement.open(); await tick();
  const replays = replacement.requests().filter(request => request.op === 'sendRoomMessage');
  expect(replays.map(request => request.args.messageId).sort()).toEqual(events.map(event => event.id).sort());
  for (const request of replacement.requests()) replacement.reply(request, { messageId: request.args.messageId });
  await tick(); expect(room.list()).toHaveLength(0);
});

it('a failed replacement opening ends recovery after that one connection attempt', async () => {
  const { room, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  await vi.advanceTimersByTimeAsync(15_000); await sending;
  expect(Socket.instances).toHaveLength(2);
  Socket.instances[1]!.drop(); await tick();
  expect(room.state(event.id)?.text).toBe('Not sent');
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  // While the banner shows, the socket is readmitted for a read only; the send is never replayed.
  expect(Socket.instances.slice(2).flatMap(socket => socket.requests()).some(request => request.op === 'sendRoomMessage')).toBe(false);
  expect(room.state(event.id)?.text).toBe('Not sent');
});

it('a server refusal settles without replacing its answered socket', async () => {
  const { room, first, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  first.onmessage?.({ data: JSON.stringify({ t: 'res', id: first.requests()[0].id, ok: false,
    error: { code: 'access_denied', message: 'Room access denied', retryable: false } }) });
  await sending;
  expect(room.state(event.id)).toEqual({ kind: 'refused', text: 'Not sent: Room access denied', reason: 'Room access denied' });
  expect(Socket.instances).toHaveLength(1);
  expect(first.readyState).toBe(1);
});

it('an idle-screen replacement failure settles the send even when a read opened the replacement first', async () => {
  const { room, first, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  first.drop(); await sending; await tick();
  expect(Socket.instances).toHaveLength(2);
  Socket.instances[1]!.drop(); await tick();
  expect(room.state(event.id)?.text).toBe('Not sent');
  expect(Socket.instances).toHaveLength(2);
});

it('a replacement opened by the Room read shares the send budget through its confirming answer', async () => {
  const { room, first, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  first.drop(); await sending; await tick();
  const replacement = Socket.instances[1]!; replacement.open(); await tick();
  expect(replacement.requests().filter(request => request.op === 'readWorkspaces')).toHaveLength(1);
  expect(replacement.requests().filter(request => request.op === 'sendRoomMessage')).toHaveLength(1);
  // Opening alone does not confirm recovery. A loss before the confirming
  // answer must settle both owners without replaying the send.
  replacement.drop(); await tick();
  expect(room.state(event.id)?.text).toBe('Not sent');
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  // While the banner shows, the socket is readmitted for a read only; the send is never replayed.
  expect(Socket.instances.slice(2).flatMap(socket => socket.requests()).some(request => request.op === 'sendRoomMessage')).toBe(false);
  expect(room.state(event.id)?.text).toBe('Not sent');
});

it('an explicit Retry reconnects a failed offline message and preserves its id', async () => {
  const { room, enqueue } = await setup();
  const event = await enqueue(); const sending = room.send(event.id); await tick();
  await vi.advanceTimersByTimeAsync(15_000); await sending;
  Socket.instances[1]!.drop(); await tick();
  expect(room.state(event.id)?.text).toBe('Not sent');
  const retrying = room.retry([event.id]); await tick();
  expect(room.state(event.id)?.kind).toBe('sending');
  expect(Socket.instances).toHaveLength(3);
  const retrySocket = Socket.instances[2]!; retrySocket.open(); await tick();
  const sends = retrySocket.requests().filter(request => request.op === 'sendRoomMessage');
  expect(sends).toHaveLength(1);
  expect(sends[0].args.messageId).toBe(event.id);
  for (const request of retrySocket.requests()) retrySocket.reply(request, { messageId: event.id });
  await retrying; await tick();
  expect(room.list()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  expect(Socket.instances).toHaveLength(3);
});

it('Reproduction send-disconnected-stall: a fresh enqueueAndSend while in 5 s outage backoff connects and delivers immediately', async () => {
  const { room, first, makeMessage } = await setup();
  // Put the socket into the 5 s outage backoff after a failed send + failed replacement.
  const earlier = makeMessage('e'.repeat(64));
  const earlierSend = room.enqueueAndSend(earlier.event, earlier.row); await tick();
  first.drop(); await earlierSend; await tick();
  Socket.instances[1]!.drop(); await tick();
  expect(room.state(earlier.event.id)?.text).toBe('Not sent');
  expect(Socket.instances).toHaveLength(2);
  // 500 ms into the 5 s outage backoff, a fresh explicit Send wakes a socket immediately.
  await vi.advanceTimersByTimeAsync(500);
  const fresh = makeMessage('f'.repeat(64));
  const sending = room.enqueueAndSend(fresh.event, fresh.row); await tick();
  expect(Socket.instances).toHaveLength(3);
  const recovered = Socket.instances[2]!; recovered.open(); await tick();
  const sends = recovered.requests().filter(request => request.op === 'sendRoomMessage');
  expect(sends.map(request => request.args.messageId)).toEqual([fresh.event.id]);
  recovered.reply(sends[0], { messageId: fresh.event.id });
  await expect(sending).resolves.toEqual({ messageId: fresh.event.id });
  await tick();
  expect(room.get(fresh.event.id)).toBeUndefined();
  expect(room.state(earlier.event.id)?.text).toBe('Not sent');
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  expect(Socket.instances).toHaveLength(3);
});

it('a fresh enqueueAndSend while genuinely offline attempts one socket and settles to Not sent without looping', async () => {
  const { room, first, makeMessage } = await setup();
  const earlier = makeMessage('1'.repeat(64));
  const earlierSend = room.enqueueAndSend(earlier.event, earlier.row); await tick();
  first.drop(); await earlierSend; await tick();
  Socket.instances[1]!.drop(); await tick();
  expect(Socket.instances).toHaveLength(2);
  const offline = makeMessage('2'.repeat(64));
  const sending = room.enqueueAndSend(offline.event, offline.row); await tick();
  expect(Socket.instances).toHaveLength(3);
  Socket.instances[2]!.drop();
  await sending; await tick();
  expect(Socket.instances).toHaveLength(3);
  expect(room.state(offline.event.id)?.text).toBe('Not sent');
  // Outage readmissions only issue reads and never auto-replay the failed message.
  await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
  expect(Socket.instances.slice(3).flatMap(socket => socket.requests()).some(request => request.op === 'sendRoomMessage')).toBe(false);
  expect(room.state(offline.event.id)?.text).toBe('Not sent');
});

it('replays a send on a socket that dies silently after an unrelated incoming frame within 4 s', async () => {
  const { room, first, makeMessage } = await setup();
  const msg = makeMessage('3'.repeat(64));
  const sending = room.enqueueAndSend(msg.event, msg.row); await tick();
  expect(first.requests().map(request => request.op)).toEqual(['sendRoomMessage']);
  await vi.advanceTimersByTimeAsync(200);
  first.onmessage?.({ data: JSON.stringify({ type: 'draft', roomId: 'room-a', agentId: 'carbon', turnId: 't1', text: 'working' }) });
  // Socket dies silently at 300 ms; 1 s after the unrelated frame (t = 1200 ms) it pings, and by t = 3700 ms it replaces.
  await vi.advanceTimersByTimeAsync(3_500);
  expect(first.sent).toContain('{"type":"ping"}');
  expect(first.readyState).toBe(3);
  expect(Socket.instances).toHaveLength(2);
  const replacement = Socket.instances[1]!; replacement.open(); await tick();
  const replays = replacement.requests().filter(request => request.op === 'sendRoomMessage');
  expect(replays.map(request => request.args.messageId)).toEqual([msg.event.id]);
  for (const request of replacement.requests()) replacement.reply(request, { messageId: msg.event.id });
  await sending; await tick();
  expect(room.list()).toHaveLength(0);
});
