import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, PostgresDatabase, type SqlDatabase } from './database.js';
import { flushPendingMessageBumps } from './message-attachment-media.js';
import { LiveHub, type LiveEvent } from './live.js';
import { ObjectPreviewScheduler, type ObjectPreviewWorker } from './object-preview-worker.js';
import type { ObjectStorage } from './object-storage.js';

const url = process.env.BEELINE_COMMAND_TEST_POSTGRES_URL;
if (url && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
  throw new Error('Preview bump lock regressions require isolated loopback PostgreSQL');

describe.skipIf(!url)('preview completion bumps referencing messages without lock waits', () => {
  const name = `preview_bump_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: url, max: 1 });
  const isolated = new URL(url ?? 'postgresql://localhost/postgres');
  isolated.pathname = `/${name}`;
  // A low lock_timeout turns any wait behind another writer into 55P03.
  const config = {
    connectionString: isolated.toString(),
    options: '-c statement_timeout=8000 -c lock_timeout=300',
    max: 1,
  };
  const first = new PostgresDatabase('', 1, { pool: new Pool(config) });
  const second = new PostgresDatabase('', 1, { pool: new Pool(config) });
  // A plain client with no timeouts, closed explicitly before the database is
  // dropped so no half-closed connection sees the drop's termination.
  const direct = async () => {
    const client = new Client({ connectionString: isolated.toString() });
    client.on('error', () => undefined);
    await client.connect();
    return client;
  };
  const workspace = '11111111-1111-4111-8111-111111111111';
  const room = '22222222-2222-4222-8222-222222222222';
  const owner = 'ab'.repeat(32);
  const objectA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const objectB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const media = (id: string) => ({ url: `https://beeline.example/v1/media/${id}`, name: 'photo.png' });

  const insertMessage = (id: string, attachments: unknown, deleted = false) =>
    first.query(
      `INSERT INTO messages(id,room_id,author_id,text,attachments,deleted_at)
       VALUES($1,$2,$3,'',$4::jsonb,CASE WHEN $5::boolean THEN now() END)`,
      [id, room, owner, JSON.stringify(attachments), deleted],
    );
  const versions = async () =>
    Object.fromEntries(
      (await first.query<{ id: string; version: number }>(`SELECT id,version FROM messages WHERE id LIKE 'm-%'`))
        .rows.map((row) => [row.id, row.version]),
    );

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${name}`);
    await migrate(first);
    await first.query(`INSERT INTO identities(id,kind,name) VALUES($1,'human','Owner')`, [owner]);
    await first.query(`INSERT INTO workspaces(id,name) VALUES($1,'Previews')`, [workspace]);
    await first.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'general')`, [room, workspace]);
    for (const [index, id] of [objectA, objectB].entries()) {
      await first.query(
        `INSERT INTO objects(id,owner_id,kind,key,mime,title,size,sha256,state,expires_at)
         VALUES($1,$2,'media',$3,'image/png','photo.png',10,$4,'ready',now()+interval '1 day')`,
        [id, owner, `key-${id}`, String(index).repeat(64)],
      );
    }
    // Both objects on one message: the two preview completions contend for it.
    await insertMessage('m-shared', [media(objectA), media(objectB)]);
    await insertMessage('m-a-relative', [{ url: `/v1/media/${objectA}` }]);
    await insertMessage('m-b', [media(objectB)]);
    await insertMessage('m-a-deleted', [media(objectA)], true);
    await insertMessage('m-open-link', [{ url: `https://beeline.example/v1/media/${objectA}/open?token=x` }]);
    await insertMessage('m-scalar', { url: `/v1/media/${objectA}` });
    // Unrelated history so the planner has a real table to choose a plan for.
    const seeder = await direct();
    await seeder.query(
      `INSERT INTO messages(id,room_id,author_id,text,attachments)
       SELECT 'filler-' || n, $1, $2, '',
              jsonb_build_array(jsonb_build_object('url','https://beeline.example/v1/media/' || gen_random_uuid()))
       FROM generate_series(1,2000) n`,
      [room, owner],
    );
    await seeder.query('ANALYZE messages');
    await seeder.end();
  }, 120_000);

  afterAll(async () => {
    await first.close();
    await second.close();
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  });

  it('builds the attachment media index online and valid', async () => {
    const { rows } = await first.query<{ valid: boolean; definition: string }>(
      `SELECT indisvalid valid, pg_get_indexdef(indexrelid) definition FROM pg_index
       WHERE indexrelid=to_regclass('messages_attachment_media_idx')`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.valid).toBe(true);
    expect(rows[0]!.definition).toContain('USING gin (message_attachment_media_ids(attachments))');
  });

  it('finds referencing messages through the index, not a messages scan', async () => {
    // Capture the bump statement as the helper sends it, then plan it.
    let bumpSql = '';
    const capture = {
      query: async (sql: string) => {
        bumpSql = sql;
        throw new Error('captured');
      },
    } as unknown as SqlDatabase;
    await expect(flushPendingMessageBumps(capture)).rejects.toThrow('captured');
    await first.query(`UPDATE objects SET message_bump_pending=true WHERE id=$1`, [objectA]);
    await first.query('ANALYZE objects');
    const { rows } = await first.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${bumpSql}`);
    await first.query(`UPDATE objects SET message_bump_pending=false`);
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('messages_attachment_media_idx');
    expect(plan).not.toMatch(/Seq Scan on messages/);
  });

  // Each case: another transaction holds a lock the bump needs while two
  // preview workers finish previews of objects that share a message.
  it.each([
    {
      held: 'a shared message updated by a transaction that rolls back',
      lock: `UPDATE messages SET reactions=reactions WHERE id='m-shared'`,
      end: 'ROLLBACK',
    },
    {
      held: 'a shared message locked by a transaction that commits',
      lock: `SELECT id FROM messages WHERE id='m-shared' FOR UPDATE`,
      end: 'COMMIT',
    },
    {
      held: "the room's coverage row",
      lock: `SELECT room_id FROM room_coverage WHERE room_id='${room}' FOR UPDATE`,
      end: 'COMMIT',
    },
  ])('two preview completions never wait on $held and bump every message once it is released', async ({ lock, end }) => {
    await first.query(`UPDATE objects SET thumbhash=NULL, message_bump_pending=false`);
    const storage = { getObject: async () => new Uint8Array([1, 2, 3]) } as unknown as ObjectStorage;
    const worker = {
      generateOutcome: async () => ({
        status: 'ok' as const,
        result: { width: 4, height: 3, thumbhash: 'AAAA' },
      }),
      close: async () => {},
    } as unknown as ObjectPreviewWorker;
    const objects = { storePreviewObject: async () => null };
    const live = new LiveHub();
    const events: LiveEvent[] = [];
    const stopLive = live.subscribe(room, (event) => events.push(event));
    const warn = vi.spyOn(console, 'warn');
    const before = await versions();

    const held = await direct();
    await held.query('BEGIN');
    await held.query(lock);
    const options = { recoverOnStart: false, retryBaseMs: 10, retryMaxMs: 10 };
    const one = new ObjectPreviewScheduler(first, storage, objects, live, worker, options);
    const two = new ObjectPreviewScheduler(second, storage, objects, live, worker, options);
    let pendingWhileHeld = 0;
    try {
      one.schedule({ objectId: objectA, ownerId: owner, mimeType: 'image/png', title: 'a', kind: 'media' });
      two.schedule({ objectId: objectB, ownerId: owner, mimeType: 'image/png', title: 'b', kind: 'media' });
      const drained = Promise.all([one.drain(), two.drain()]);
      // Both previews are stored while the lock is still held; let several
      // retry passes run against it before releasing.
      for (let tries = 0; tries < 200; tries += 1) {
        const stored = await first.query<{ n: number }>(`SELECT count(*)::int n FROM objects WHERE thumbhash IS NOT NULL`);
        if (stored.rows[0]!.n === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      pendingWhileHeld = (
        await first.query<{ n: number }>(`SELECT count(*)::int n FROM objects WHERE message_bump_pending`)
      ).rows[0]!.n;
      await held.query(end);
      await drained;
    } finally {
      await held.query('ROLLBACK').catch(() => undefined);
      await held.end();
      await one.close();
      await two.close();
      stopLive();
    }

    const failures = warn.mock.calls.filter((call) => String(call[0]).includes('[object-preview]'));
    warn.mockRestore();
    expect(failures).toEqual([]);
    expect(pendingWhileHeld).toBeGreaterThan(0);
    const after = await versions();
    // A retry pass may bump an already-bumped message again; that is harmless.
    expect(after['m-shared']).toBeGreaterThan(before['m-shared']!);
    expect(after['m-a-relative']).toBeGreaterThan(before['m-a-relative']!);
    expect(after['m-b']).toBeGreaterThan(before['m-b']!);
    expect(after['m-a-deleted']).toBe(before['m-a-deleted']);
    expect(after['m-open-link']).toBe(before['m-open-link']);
    expect(after['m-scalar']).toBe(before['m-scalar']);
    const invalidated = events
      .filter((event) => event.type === 'invalidate')
      .map((event) => (event as { messageId?: string }).messageId);
    expect([...new Set(invalidated)].sort()).toEqual(['m-a-relative', 'm-b', 'm-shared']);
    const stored = await first.query<{ thumbhash: string | null; message_bump_pending: boolean }>(
      `SELECT thumbhash, message_bump_pending FROM objects WHERE id = ANY($1::uuid[])`,
      [[objectA, objectB]],
    );
    expect(stored.rows).toEqual([
      { thumbhash: 'AAAA', message_bump_pending: false },
      { thumbhash: 'AAAA', message_bump_pending: false },
    ]);
  }, 30_000);
});
