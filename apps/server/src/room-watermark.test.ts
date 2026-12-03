import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { openRoomWatermark, sealRoomWatermark } from './room-watermark.js';
import { migratedDatabase, type PgliteDatabase } from './test-support.js';
import { PhoneService } from './phone-service.js';
import { LiveHub } from './live.js';
import { createBeelineServer } from './server.js';
import type { TokenAuth } from './auth.js';
import type { DaemonService } from './daemon-service.js';
import type { CommittedMessageLiveRow } from './live.js';
import type { SqlDatabase } from './database.js';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const ROOM_PUBLIC = '22222222-2222-4222-8222-222222222222';
const ROOM_PRIVATE = '33333333-3333-4333-8333-333333333333';
const THREAD_SECRET = '44444444-4444-4444-8444-444444444444';
const THREAD_PUBLIC = '55555555-5555-4555-8555-555555555555';
const VIEWER_A = 'a'.repeat(64);
const VIEWER_B = 'b'.repeat(64);
const AGENT = 'c'.repeat(64);

function hexId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

describe('room coverage watermark crypto', () => {
  const env = { LIVE_WATERMARK_SECRET: 'test-watermark-secret-v1' };

  it('seals and opens a viewer-and-room-scoped watermark and rejects tampering or cross-scope reuse', () => {
    const samplePayload = {
      v: 1 as const,
      seq: 42,
      visibleCount: 7,
      tailId: hexId(7),
      msgSeqSum: '105',
      turnCount: 2,
      turnSeqSum: '33',
    };
    const token = sealRoomWatermark(samplePayload, ROOM_PUBLIC, VIEWER_A, env);
    expect(token.length).toBeGreaterThan(20);
    expect(token.length).toBeLessThanOrEqual(512);
    // Identical snapshots seal deterministically; any state or scope change yields a distinct token.
    expect(sealRoomWatermark(samplePayload, ROOM_PUBLIC, VIEWER_A, env)).toBe(token);
    expect(sealRoomWatermark({ ...samplePayload, seq: 43 }, ROOM_PUBLIC, VIEWER_A, env)).not.toBe(token);
    expect(sealRoomWatermark(samplePayload, ROOM_PUBLIC, VIEWER_B, env)).not.toBe(token);
    expect(openRoomWatermark(token, ROOM_PUBLIC, VIEWER_A, env)).toEqual(samplePayload);

    // Wrong room, wrong viewer, wrong secret, or tampered bytes fail authentication.
    expect(openRoomWatermark(token, ROOM_PRIVATE, VIEWER_A, env)).toBeNull();
    expect(openRoomWatermark(token, ROOM_PUBLIC, VIEWER_B, env)).toBeNull();
    expect(openRoomWatermark(token, ROOM_PUBLIC, VIEWER_A, { LIVE_WATERMARK_SECRET: 'other' })).toBeNull();
    const tampered = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA');
    expect(openRoomWatermark(tampered, ROOM_PUBLIC, VIEWER_A, env)).toBeNull();
    expect(openRoomWatermark('x'.repeat(513), ROOM_PUBLIC, VIEWER_A, env)).toBeNull();
  });
});

describe('coverageWatermark replay and per-viewer message-delta chatLinks', () => {
  let database: PgliteDatabase;
  let live: LiveHub;
  let phone: PhoneService;
  let server: ReturnType<typeof createBeelineServer>;
  let origin: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    database = await migratedDatabase();
    await database.query(
      `INSERT INTO identities(id,kind,name,handle)
       VALUES($1,'human','Alice','alice'),($2,'human','Bob','bob'),($3,'agent','Crayon','crayon')`,
      [VIEWER_A, VIEWER_B, AGENT],
    );
    await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Hive')`, [WORKSPACE]);
    await database.query(
      `INSERT INTO rooms(id,workspace_id,created_by,name)
       VALUES($1,$4,$5,'general'),($2,$4,$5,'secret'),($3,$4,$5,'secret-thread')`,
      [ROOM_PUBLIC, ROOM_PRIVATE, THREAD_SECRET, WORKSPACE, VIEWER_A],
    );
    await database.query(`UPDATE rooms SET parent_id=$1 WHERE id=$2`, [ROOM_PRIVATE, THREAD_SECRET]);
    await database.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,created_by,name)
       VALUES($1,$2,$3,$4,'public-thread')`,
      [THREAD_PUBLIC, WORKSPACE, ROOM_PUBLIC, VIEWER_A],
    );
    // Both viewers + agent are in workspace and ROOM_PUBLIC; only VIEWER_A is in ROOM_PRIVATE.
    for (const id of [VIEWER_A, VIEWER_B, AGENT]) {
      await database.query(
        `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
         VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`,
        [WORKSPACE, id, ROOM_PUBLIC],
      );
    }
    await database.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
       VALUES($1,$2,$3,'member')`,
      [WORKSPACE, ROOM_PRIVATE, VIEWER_A],
    );

    live = new LiveHub();
    phone = new PhoneService(database, 'https://server.usebeeline.app', undefined, undefined, live);
    const auth = {
      authenticatePhone: vi.fn(async (token: string) =>
        token === 'token-a' ? VIEWER_A : token === 'token-b' ? VIEWER_B : null,
      ),
      authenticateDaemon: vi.fn(async () => null),
      retiredDaemonAgent: vi.fn(async () => null),
    } as unknown as TokenAuth;
    server = createBeelineServer({
      database,
      auth,
      phone,
      daemon: {} as DaemonService,
      live,
      mediaMaximumBytes: 1024 * 1024,
    });
    origin = await new Promise<string>((resolve) =>
      server.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
      ),
    );
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await database.close();
  });

  function openSocket(token: string): Promise<{ socket: WebSocket; frames: Array<Record<string, unknown>> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${origin.replace(/^http/, 'ws')}/v1/phone/live`, [`bearer.${token}`]);
      sockets.push(ws);
      const frames: Array<Record<string, unknown>> = [];
      ws.on('message', (raw) => frames.push(JSON.parse(raw.toString()) as Record<string, unknown>));
      ws.once('open', () => resolve({ socket: ws, frames }));
      ws.once('error', reject);
    });
  }

  it('replays one change with bounded history I/O on the migrated schema', async () => {
    // Populate older history without running unrelated notification and search triggers.
    await database.query('ALTER TABLE messages DISABLE TRIGGER USER');
    await database.query(`INSERT INTO messages(id,room_id,author_id,text)
      SELECT lpad(to_hex(n),64,'0'),$1,$2,'Older message' FROM generate_series(1,10000) n`,
      [ROOM_PUBLIC, VIEWER_A]);
    await database.query('ALTER TABLE messages ENABLE TRIGGER USER');
    await database.query('INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,$4)',
      [hexId(10002), ROOM_PUBLIC, VIEWER_A, 'Snapshot boundary']);
    await database.query('ANALYZE messages');
    const token = (await phone.liveRoomCoverage(ROOM_PUBLIC, VIEWER_A))!.coverageWatermark;
    const id = hexId(10001);
    await database.query('INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,$4)',
      [id, ROOM_PUBLIC, VIEWER_A, 'Changed']);
    const queries = vi.spyOn(database, 'query');
    const replay = await phone.liveRoomCoverage(ROOM_PUBLIC, VIEWER_A, token);
    const [sql, args] = queries.mock.calls[0]!;
    queries.mockRestore();
    expect(replay).toMatchObject({ gap: false, deltas: [{ message: { id } }] });
    const result = await database.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, args);
    const plan = result.rows[0]!['QUERY PLAN'][0].Plan;
    expect(JSON.stringify(plan)).toContain('messages_room_coverage_seq_idx');
    expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(100);
  });

  it('requires a snapshot only when a physical delete commits', async () => {
    const id = hexId(1);
    await database.query('INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,$4)',
      [id, ROOM_PUBLIC, VIEWER_A, 'Opening']);
    const token = (await phone.readRoom(ROOM_PUBLIC, VIEWER_A))!.coverageWatermark!;
    await expect(database.transaction(async transaction => {
      await transaction.query('DELETE FROM messages WHERE id=$1', [id]);
      throw new Error('roll back deletion');
    })).rejects.toThrow('roll back deletion');
    expect(await phone.liveRoomCoverage(ROOM_PUBLIC, VIEWER_A, token)).toMatchObject({ gap: false, deltas: [] });
    await database.query('DELETE FROM messages WHERE id=$1', [id]);
    expect(await phone.liveRoomCoverage(ROOM_PUBLIC, VIEWER_A, token)).toMatchObject({ gap: true, deltas: [] });
  });

  it('replays missed message-delta and turn-delta in coverage_seq order before subscribed(coverageWatermark)', async () => {
    const initialMsgId = hexId(1);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Initial message')`,
      [initialMsgId, ROOM_PUBLIC, VIEWER_A],
    );

    // Parallel readRoom captures W_read before subsequent commits.
    const view = await phone.readRoom(ROOM_PUBLIC, VIEWER_A);
    expect(view?.coverageWatermark).toBeTypeOf('string');
    const wRead = view!.coverageWatermark!;

    // Commit a message, then a turn, then another message in [T_read .. T_subscribe].
    const missedMsg1 = hexId(2);
    const missedMsg2 = hexId(3);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Missed first')`,
      [missedMsg1, ROOM_PUBLIC, VIEWER_B],
    );
    await database.query(
      `INSERT INTO agent_turns(room_id,request_id,agent_id,status) VALUES($1,'req-1',$2,'working')`,
      [ROOM_PUBLIC, AGENT],
    );
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Missed second')`,
      [missedMsg2, ROOM_PUBLIC, AGENT],
    );

    const { socket, frames } = await openSocket('token-a');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: wRead },
      }),
    );

    await vi.waitFor(() => {
      expect(frames.some((frame) => frame.type === 'subscribed' && frame.roomId === ROOM_PUBLIC)).toBe(true);
    });

    const subscribedIdx = frames.findIndex(
      (frame) => frame.type === 'subscribed' && frame.roomId === ROOM_PUBLIC,
    );
    const beforeSubscribed = frames.slice(0, subscribedIdx);
    expect(beforeSubscribed.map((frame) => frame.type)).toEqual([
      'message-delta',
      'turn-delta',
      'message-delta',
    ]);
    expect((beforeSubscribed[0]!.message as { id: string }).id).toBe(missedMsg1);
    expect((beforeSubscribed[1]!.turn as { requestId: string; status: string })).toMatchObject({
      requestId: 'req-1',
      status: 'working',
    });
    expect((beforeSubscribed[2]!.message as { id: string }).id).toBe(missedMsg2);
    expect(frames[subscribedIdx]!.coverageWatermark).toBeTypeOf('string');
    expect(frames[subscribedIdx]!.coverageWatermark).not.toBe(wRead);
  });

  it('replays ordinary message edits (including tail edits) and turn updates without watermark-gap', async () => {
    const firstId = hexId(30);
    const tailId = hexId(31);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text)
       VALUES($1,$3,$4,'First text'),($2,$3,$4,'Tail text')`,
      [firstId, tailId, ROOM_PUBLIC, VIEWER_A],
    );
    await database.query(
      `INSERT INTO agent_turns(room_id,request_id,agent_id,status)
       VALUES($1,'req-edit-1',$2,'working')`,
      [ROOM_PUBLIC, AGENT],
    );

    const view = await phone.readRoom(ROOM_PUBLIC, VIEWER_A);
    const wRead = view!.coverageWatermark!;

    // Edit an earlier message, edit the tail message, and settle the existing turn.
    await database.query(`UPDATE messages SET text='First edited' WHERE id=$1`, [firstId]);
    await database.query(`UPDATE messages SET text='Tail edited' WHERE id=$1`, [tailId]);
    await database.query(
      `UPDATE agent_turns SET status='complete' WHERE room_id=$1 AND request_id='req-edit-1'`,
      [ROOM_PUBLIC],
    );

    const { socket, frames } = await openSocket('token-a');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: wRead },
      }),
    );
    await vi.waitFor(() => {
      expect(frames.some((frame) => frame.type === 'subscribed' && frame.roomId === ROOM_PUBLIC)).toBe(true);
    });

    const subscribedIdx = frames.findIndex(
      (frame) => frame.type === 'subscribed' && frame.roomId === ROOM_PUBLIC,
    );
    const beforeSubscribed = frames.slice(0, subscribedIdx);
    expect(beforeSubscribed.some((f) => f.type === 'invalidate')).toBe(false);
    expect(beforeSubscribed.map((f) => f.type)).toEqual([
      'message-delta',
      'message-delta',
      'turn-delta',
    ]);
    expect((beforeSubscribed[0]!.message as { id: string; text: string })).toMatchObject({
      id: firstId,
      text: 'First edited',
    });
    expect((beforeSubscribed[1]!.message as { id: string; text: string })).toMatchObject({
      id: tailId,
      text: 'Tail edited',
    });
    expect((beforeSubscribed[2]!.turn as { requestId: string; status: string })).toMatchObject({
      requestId: 'req-edit-1',
      status: 'complete',
    });
  });

  it('emits watermark-gap on tampered token, MVCC mismatch, and > 50 changed rows', async () => {
    const firstId = hexId(10);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Base')`,
      [firstId, ROOM_PUBLIC, VIEWER_A],
    );
    const view = await phone.readRoom(ROOM_PUBLIC, VIEWER_A);
    const wRead = view!.coverageWatermark!;

    // 1. Tampered token -> watermark-gap before subscribed.
    const tamperedConn = await openSocket('token-a');
    tamperedConn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: 'not-a-valid-watermark' },
      }),
    );
    await vi.waitFor(() => {
      expect(tamperedConn.frames.some((f) => f.type === 'subscribed')).toBe(true);
    });
    expect(tamperedConn.frames.slice(0, 2)).toMatchObject([
      { type: 'invalidate', roomId: ROOM_PUBLIC, reason: 'watermark-gap' },
      { type: 'subscribed', roomId: ROOM_PUBLIC, coverageWatermark: expect.any(String) },
    ]);

    // 2. MVCC out-of-order commit simulation: token says visibleCount=1 at seq S,
    //    but a late-committing message row appears with coverage_seq <= S.
    const secondId = hexId(11);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Late MVCC row')`,
      [secondId, ROOM_PUBLIC, VIEWER_B],
    );
    const latestSeqRow = (
      await database.query<{ seq: string; first_seq: string }>(
        `SELECT MAX(coverage_seq)::text seq,
                MIN(coverage_seq)::text first_seq
         FROM messages WHERE room_id=$1`,
        [ROOM_PUBLIC],
      )
    ).rows[0]!;
    // Seal a watermark at the current seq claiming only 1 visible message existed (missing the late-committed row).
    const mvccToken = sealRoomWatermark(
      {
        v: 1,
        seq: Number(latestSeqRow.seq),
        visibleCount: 1,
        tailId: firstId,
        msgSeqSum: latestSeqRow.first_seq,
        turnCount: 0,
        turnSeqSum: '0',
      },
      ROOM_PUBLIC,
      VIEWER_A,
    );
    const mvccConn = await openSocket('token-a');
    mvccConn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: mvccToken },
      }),
    );
    await vi.waitFor(() => {
      expect(mvccConn.frames.some((f) => f.type === 'subscribed')).toBe(true);
    });
    expect(mvccConn.frames.slice(0, 2)).toMatchObject([
      { type: 'invalidate', roomId: ROOM_PUBLIC, reason: 'watermark-gap' },
      { type: 'subscribed', roomId: ROOM_PUBLIC, coverageWatermark: expect.any(String) },
    ]);

    // 2b. Late MVCC turn commit with coverage_seq <= S (messages count and tail unchanged!):
    //     Read current room state, then insert a turn with coverage_seq <= readSeq (simulating
    //     a transaction that drew a lower sequence before readRoom and committed before subscribe).
    const beforeLateTurnView = await phone.readRoom(ROOM_PUBLIC, VIEWER_A);
    const beforeLateTurnToken = openRoomWatermark(
      beforeLateTurnView!.coverageWatermark!,
      ROOM_PUBLIC,
      VIEWER_A,
    )!;
    const lateTurnSeq = Math.max(1, beforeLateTurnToken.seq - 1);
    await database.query(
      `INSERT INTO agent_turns(room_id,request_id,agent_id,status,coverage_seq)
       VALUES($1,'req-late-mvcc',$2,'working',$3)`,
      [ROOM_PUBLIC, AGENT, lateTurnSeq],
    );
    const lateTurnConn = await openSocket('token-a');
    lateTurnConn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: beforeLateTurnView!.coverageWatermark! },
      }),
    );
    await vi.waitFor(() => {
      expect(lateTurnConn.frames.some((f) => f.type === 'subscribed')).toBe(true);
    });
    expect(lateTurnConn.frames.slice(0, 2)).toMatchObject([
      { type: 'invalidate', roomId: ROOM_PUBLIC, reason: 'watermark-gap' },
      { type: 'subscribed', roomId: ROOM_PUBLIC, coverageWatermark: expect.any(String) },
    ]);

    // 2c. Late MVCC turn UPDATE with coverage_seq <= S (same turnCount, changed turn coverage_seq):
    const afterLateInsertView = await phone.readRoom(ROOM_PUBLIC, VIEWER_A);
    const afterLateInsertToken = openRoomWatermark(
      afterLateInsertView!.coverageWatermark!,
      ROOM_PUBLIC,
      VIEWER_A,
    )!;
    // Simulate a late-committing UPDATE whose coverage_seq remained <= token.seq while advancing past its prior value.
    await database.query(`ALTER TABLE agent_turns DISABLE TRIGGER agent_turns_bump_coverage_seq`);
    await database.query(
      `UPDATE agent_turns SET status='complete', coverage_seq=$2 WHERE room_id=$1 AND request_id='req-late-mvcc'`,
      [ROOM_PUBLIC, afterLateInsertToken.seq],
    );
    await database.query(`ALTER TABLE agent_turns ENABLE TRIGGER agent_turns_bump_coverage_seq`);
    const lateTurnUpdateConn = await openSocket('token-a');
    lateTurnUpdateConn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: afterLateInsertView!.coverageWatermark! },
      }),
    );
    await vi.waitFor(() => {
      expect(lateTurnUpdateConn.frames.some((f) => f.type === 'subscribed')).toBe(true);
    });
    expect(lateTurnUpdateConn.frames.slice(0, 2)).toMatchObject([
      { type: 'invalidate', roomId: ROOM_PUBLIC, reason: 'watermark-gap' },
      { type: 'subscribed', roomId: ROOM_PUBLIC, coverageWatermark: expect.any(String) },
    ]);

    // 2d. Simultaneous late MVCC turn update BELOW token.seq AND another existing turn
    //     advancing normally ABOVE token.seq: gap detection must stay active and emit watermark-gap.
    await database.query(
      `INSERT INTO agent_turns(room_id,request_id,agent_id,status)
       VALUES($1,'req-late-concurrent',$2,'working'),($1,'req-normal-advance',$2,'working')`,
      [ROOM_PUBLIC, AGENT],
    );
    // Insert a message so token.seq is strictly above req-late-concurrent's coverage_seq.
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'After two turns')`,
      [hexId(12), ROOM_PUBLIC, VIEWER_A],
    );
    const beforeBothView = await phone.readRoom(ROOM_PUBLIC, VIEWER_A);
    const beforeBothToken = openRoomWatermark(
      beforeBothView!.coverageWatermark!,
      ROOM_PUBLIC,
      VIEWER_A,
    )!;
    // Late MVCC update on req-late-concurrent stays <= token.seq (advancing its coverage_seq to token.seq).
    await database.query(`ALTER TABLE agent_turns DISABLE TRIGGER agent_turns_bump_coverage_seq`);
    await database.query(
      `UPDATE agent_turns SET status='complete', coverage_seq=$2
       WHERE room_id=$1 AND request_id='req-late-concurrent'`,
      [ROOM_PUBLIC, beforeBothToken.seq],
    );
    await database.query(`ALTER TABLE agent_turns ENABLE TRIGGER agent_turns_bump_coverage_seq`);
    // Meanwhile, req-normal-advance advances normally ABOVE token.seq (putting it in changed + moved_pre_turns).
    await database.query(
      `UPDATE agent_turns SET status='complete'
       WHERE room_id=$1 AND request_id='req-normal-advance'`,
      [ROOM_PUBLIC],
    );
    const bothTurnsConn = await openSocket('token-a');
    bothTurnsConn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: beforeBothView!.coverageWatermark! },
      }),
    );
    await vi.waitFor(() => {
      expect(bothTurnsConn.frames.some((f) => f.type === 'subscribed')).toBe(true);
    });
    expect(bothTurnsConn.frames.slice(0, 2)).toMatchObject([
      { type: 'invalidate', roomId: ROOM_PUBLIC, reason: 'watermark-gap' },
      { type: 'subscribed', roomId: ROOM_PUBLIC, coverageWatermark: expect.any(String) },
    ]);

    // 3. Overflow (> 50 changes) -> watermark-gap before subscribed.
    for (let i = 1; i <= 51; i += 1) {
      await database.query(
        `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,$4)`,
        [hexId(100 + i), ROOM_PUBLIC, VIEWER_B, `Burst ${i}`],
      );
    }
    const overflowConn = await openSocket('token-a');
    overflowConn.socket.send(
      JSON.stringify({
        type: 'subscribe',
        roomIds: [ROOM_PUBLIC],
        roomStateProjections: true,
        sinceWatermarks: { [ROOM_PUBLIC]: wRead },
      }),
    );
    await vi.waitFor(() => {
      expect(overflowConn.frames.some((f) => f.type === 'subscribed')).toBe(true);
    });
    expect(overflowConn.frames.slice(0, 2)).toMatchObject([
      { type: 'invalidate', roomId: ROOM_PUBLIC, reason: 'watermark-gap' },
      { type: 'subscribed', roomId: ROOM_PUBLIC, coverageWatermark: expect.any(String) },
    ]);
  });

  it('resolves viewer-scoped chatLinks on message-delta without leaking private threads and runs zero link queries on plain messages', async () => {
    const linkMsgId = hexId(200);
    const plainMsgId = hexId(201);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text)
       VALUES($1,$3,$4,'Check ↳public-thread and ↳secret-thread'),($2,$3,$4,'Plain text with no links')`,
      [linkMsgId, plainMsgId, ROOM_PUBLIC, VIEWER_A],
    );

    // 1. readLiveDeltas resolves per viewer: VIEWER_A sees secret-thread; VIEWER_B gets kind: 'private'.
    const deltas = await phone.readLiveDeltas(ROOM_PUBLIC, [VIEWER_A, VIEWER_B], {
      type: 'message',
      messageId: linkMsgId,
    });
    const deltaA = deltas.get(VIEWER_A);
    const deltaB = deltas.get(VIEWER_B);
    expect(deltaA?.type).toBe('message-delta');
    expect(deltaB?.type).toBe('message-delta');
    if (deltaA?.type === 'message-delta' && deltaB?.type === 'message-delta') {
      expect(deltaA.chatLinks?.['↳public-thread']).toMatchObject({ kind: 'thread', roomId: THREAD_PUBLIC });
      expect(deltaA.chatLinks?.['↳secret-thread']).toMatchObject({ kind: 'thread', roomId: THREAD_SECRET, name: 'secret-thread' });
      expect(deltaB.chatLinks?.['↳public-thread']).toMatchObject({ kind: 'thread', roomId: THREAD_PUBLIC });
      expect(deltaB.chatLinks?.['↳secret-thread']).toEqual({ key: '↳secret-thread', kind: 'private' });
    }

    // 2. projectCommittedLiveDelta also resolves per viewer without leaking private threads.
    const committedRow = (
      await database.query<CommittedMessageLiveRow>(
        `SELECT message.*,author.kind author_kind,author.name author_name,
           author.handle author_handle,author.avatar author_avatar,author.face_id author_face,
           ARRAY[]::text[] tagged_ids
         FROM messages message JOIN identities author ON author.id=message.author_id
         WHERE message.id=$1`,
        [linkMsgId],
      )
    ).rows[0]!;
    const committedA = await phone.projectCommittedLiveDelta(ROOM_PUBLIC, { type: 'message', row: committedRow }, VIEWER_A);
    const committedB = await phone.projectCommittedLiveDelta(ROOM_PUBLIC, { type: 'message', row: committedRow }, VIEWER_B);
    expect(committedA?.type === 'message-delta' && committedA.chatLinks?.['↳secret-thread']).toMatchObject({
      kind: 'thread',
      roomId: THREAD_SECRET,
    });
    expect(committedB?.type === 'message-delta' && committedB.chatLinks?.['↳secret-thread']).toEqual({
      key: '↳secret-thread',
      kind: 'private',
    });

    // 3. Plain message performs zero chat-link SQL queries and omits chatLinks.
    const queries: string[] = [];
    const spyingDb: SqlDatabase = {
      query: async (sql, values, name) => {
        queries.push(sql);
        return database.query(sql, values, name);
      },
      transaction: (work) => database.transaction(work),
    };
    const spyPhone = new PhoneService(spyingDb, 'https://server.usebeeline.app');
    const plainCommittedRow = (
      await database.query<CommittedMessageLiveRow>(
        `SELECT message.*,author.kind author_kind,author.name author_name,
           author.handle author_handle,author.avatar author_avatar,author.face_id author_face,
           ARRAY[]::text[] tagged_ids
         FROM messages message JOIN identities author ON author.id=message.author_id
         WHERE message.id=$1`,
        [plainMsgId],
      )
    ).rows[0]!;
    queries.length = 0;
    const plainDelta = await spyPhone.projectCommittedLiveDelta(
      ROOM_PUBLIC,
      { type: 'message', row: plainCommittedRow },
      VIEWER_A,
    );
    expect(plainDelta?.type).toBe('message-delta');
    if (plainDelta?.type === 'message-delta') {
      expect(plainDelta.chatLinks).toBeUndefined();
    }
    expect(queries.some((sql) => sql.includes('unnest') || sql.includes('workspace_handles'))).toBe(false);
    expect(queries).toHaveLength(0);
  });
});
