import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate, PostgresDatabase } from './database.js';
import { LiveHub, type LiveEvent } from './live.js';
import { bumpMessagesAttachingObject } from './message-attachment-media.js';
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
  const blocker = new Pool({ connectionString: isolated.toString(), max: 1 });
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
    await blocker.query(
      `INSERT INTO messages(id,room_id,author_id,text,attachments)
       SELECT 'filler-' || n, $1, $2, '',
              jsonb_build_array(jsonb_build_object('url','https://beeline.example/v1/media/' || gen_random_uuid()))
       FROM generate_series(1,2000) n`,
      [room, owner],
    );
    await blocker.query('ANALYZE messages');
  }, 120_000);

  afterAll(async () => {
    await first.close();
    await second.close();
    await blocker.end();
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
    const { rows } = await first.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT id FROM messages
       WHERE deleted_at IS NULL AND message_attachment_media_ids(attachments) @> ARRAY[$1::text]`,
      [objectA],
    );
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    expect(plan).toContain('messages_attachment_media_idx');
    expect(plan).not.toMatch(/Seq Scan on messages/);
  });

  it('two concurrent preview completions finish without 55P03 while a shared message is locked', async () => {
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

    // Another bump still in flight holds the shared message's row lock, as the
    // old full-table bump did for the whole of its scan.
    const held = await blocker.connect();
    await held.query('BEGIN');
    await held.query(`SELECT id FROM messages WHERE id='m-shared' FOR UPDATE`);
    const options = { recoverOnStart: false, retryBaseMs: 10, retryMaxMs: 10 };
    const one = new ObjectPreviewScheduler(first, storage, objects, live, worker, options);
    const two = new ObjectPreviewScheduler(second, storage, objects, live, worker, options);
    try {
      one.schedule({ objectId: objectA, ownerId: owner, mimeType: 'image/png', title: 'a', kind: 'media' });
      two.schedule({ objectId: objectB, ownerId: owner, mimeType: 'image/png', title: 'b', kind: 'media' });
      await Promise.all([one.drain(), two.drain()]);
      // The holder finishes its own bump of the shared message.
      await held.query(`UPDATE messages SET version=version WHERE id='m-shared'`);
    } finally {
      await held.query('COMMIT');
      held.release();
      await one.close();
      await two.close();
      stopLive();
    }

    const failures = warn.mock.calls.filter((call) => String(call[0]).includes('[object-preview]'));
    warn.mockRestore();
    expect(failures).toEqual([]);
    const after = await versions();
    // The holder's own update raised the shared message's version after both
    // objects' preview metadata committed.
    expect(after['m-shared']).toBeGreaterThan(before['m-shared']!);
    expect(after['m-a-relative']).toBe(before['m-a-relative']! + 1);
    expect(after['m-b']).toBe(before['m-b']! + 1);
    expect(after['m-a-deleted']).toBe(before['m-a-deleted']);
    expect(after['m-open-link']).toBe(before['m-open-link']);
    expect(after['m-scalar']).toBe(before['m-scalar']);
    const invalidated = events
      .filter((event) => event.type === 'invalidate')
      .map((event) => (event as { messageId?: string }).messageId)
      .sort();
    expect(invalidated).toEqual(['m-a-relative', 'm-b']);
    const thumbhashes = await first.query<{ thumbhash: string | null }>(
      `SELECT thumbhash FROM objects WHERE id = ANY($1::uuid[])`,
      [[objectA, objectB]],
    );
    expect(thumbhashes.rows.map((row) => row.thumbhash)).toEqual(['AAAA', 'AAAA']);
  }, 30_000);

  it('bumps a message skipped once when its holder finishes before the retry', async () => {
    const before = await versions();
    const held = await blocker.connect();
    await held.query('BEGIN');
    await held.query(`SELECT id FROM messages WHERE id='m-b' FOR UPDATE`);
    const bump = bumpMessagesAttachingObject(first, objectB, 200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await held.query('COMMIT');
    held.release();
    const bumped = (await bump).map((row) => row.id).sort();
    expect(bumped).toEqual(['m-b', 'm-shared']);
    const after = await versions();
    expect(after['m-b']).toBe(before['m-b']! + 1);
    expect(after['m-shared']).toBe(before['m-shared']! + 1);
  });
});
