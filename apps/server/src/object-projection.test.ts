import { describe, expect, it } from 'vitest';

import { PgliteDatabase, type SqlDatabase, migrateFixture } from './test-support.js';
import { PhoneService } from './phone-service.js';
import { ObjectService } from './object-service.js';
import type { ObjectStorage } from './object-storage.js';

const VIEWER = 'a'.repeat(64);
const AGENT = 'c'.repeat(64);
const OLDER_WORKSPACE = '11111111-1111-4111-8111-111111111110';
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const THREAD = '33333333-3333-4333-8333-333333333333';
const ROOM_MESSAGE = '7'.repeat(64);
const ORIGIN = 'https://server.usebeeline.app';

const storage = {
  putObject: async () => undefined,
  presignPost: async () => ({ url: '', fields: {} }),
  presignGet: async () => 'https://s3/get',
  headObject: async () => null,
  deleteObject: async () => undefined,
} as unknown as ObjectStorage;

async function fixture() {
  const database = new PgliteDatabase() as unknown as SqlDatabase;
  await migrateFixture(database);
  await database.query(
    `INSERT INTO identities(id,kind,name) VALUES($1,'human','Charles'),($2,'agent','Hoots')`,
    [VIEWER, AGENT],
  );
  await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Old Hive'),($2,'Hive')`, [OLDER_WORKSPACE, WORKSPACE]);
  await database.query(
    `INSERT INTO memberships(workspace_id,identity_id,role,joined_at)
     VALUES($1,$2,'member',now()-interval '1 day')`,
    [OLDER_WORKSPACE, AGENT],
  );
  await database.query(`SELECT beeline_allocate_workspace_handle($1,$2,'hoots_here')`, [AGENT, WORKSPACE]);
  await database.query(
    `INSERT INTO rooms(id,workspace_id,created_by,name) VALUES($1,$2,$3,'welcome')`,
    [ROOM, WORKSPACE, VIEWER],
  );
  await database.query(
    `INSERT INTO rooms(id,workspace_id,created_by,parent_id,name) VALUES($1,$2,$3,$4,'attachments')`,
    [THREAD, WORKSPACE, VIEWER, ROOM],
  );
  for (const id of [VIEWER, AGENT]) {
    await database.query(
      `INSERT INTO memberships(room_id,identity_id,workspace_id,role) VALUES($1,$2,$3,'member')`,
      [ROOM, id, WORKSPACE],
    );
    await database.query(
      `INSERT INTO memberships(room_id,identity_id,workspace_id,role) VALUES(NULL,$1,$2,'member')`,
      [id, WORKSPACE],
    );
  }
  return { database, objects: new ObjectService(database, storage, ORIGIN) };
}

describe('artifact attachment projection', () => {
  it('preserves attachment metadata across Room, Thread, history, and live reads', async () => {
    const { database, objects } = await fixture();
    try {
      const artifact = await objects.uploadArtifact(
        AGENT,
        Buffer.from('<p>mock</p>'),
        'text/html',
        'Mock Page',
      );
      const shared = await objects.uploadSharedFile(
        VIEWER,
        Buffer.from('pic'),
        'image/png',
        'upload',
      );
      const preview = await objects.storePreviewObject(AGENT, Buffer.from('artifact preview'), 'image/webp', 'Preview', 'artifact');
      const sweptPreview = await objects.storePreviewObject(VIEWER, Buffer.from('media preview'), 'image/webp', 'Preview', 'media');
      const thumbhash = 'IQgSLYZ4iHePh4iHh4iHh4eIeAiI+A==';
      await database.query(
        `UPDATE objects SET preview_object_id=$2,width=640,height=480,thumbhash=$3 WHERE id=$1`,
        [artifact.objectId, preview!.objectId, thumbhash],
      );
      await database.query(`UPDATE objects SET preview_object_id=$2 WHERE id=$1`, [shared.objectId, sweptPreview!.objectId]);
      await database.query(`INSERT INTO object_expirations(id) VALUES($1)`, [sweptPreview!.objectId]);

      const absent = { url: `${ORIGIN}/v1/media/44444444-4444-4444-8444-444444444444`, name: 'missing.png', mimeType: 'image/png', size: 12 };
      const attachments = [
        { url: artifact.url, name: 'mock.html' },
        { url: shared.url, name: 'desktop-drift-fixture.png' },
        absent,
      ];
      await database.query(
        `INSERT INTO messages(id,room_id,author_id,text,attachments)
         VALUES ($1,$3,$5,'here',$6::jsonb), ($2,$4,$5,'here',$6::jsonb)`,
        [ROOM_MESSAGE, '8'.repeat(64), ROOM, THREAD, AGENT, JSON.stringify(attachments)],
      );

      const phone = new PhoneService(database, ORIGIN);
      const room = await phone.readRoom(ROOM, VIEWER);
      const thread = await phone.readRoom(THREAD, VIEWER);
      const history = await phone.readHistory(ROOM, VIEWER);
      const live = await phone.readLiveDelta(ROOM, VIEWER, { type: 'message', messageId: ROOM_MESSAGE });
      for (const [path, message, author] of [
        ['Room', room?.messages.find((row) => row.text === 'here'), 'hoots'],
        ['Thread', thread?.messages.find((row) => row.text === 'here'), 'hoots_here'],
        ['history', history?.messages.find((row) => row.text === 'here'), 'hoots'],
        ['live', live?.type === 'message-delta' ? live.message : undefined, 'hoots'],
      ] as const) {
        expect(message?.attachments, path).toEqual([
          {
            url: artifact.url, name: 'mock.html', kind: 'artifact', title: 'Mock Page', author,
            mimeType: 'text/html', size: artifact.size, sha256: artifact.sha256,
            width: 640, height: 480, thumbhash, thumbnailUrl: `${ORIGIN}/v1/media/${preview!.objectId}`,
          },
          {
            url: shared.url, name: 'desktop-drift-fixture.png', author: 'Charles',
            mimeType: 'image/png', size: shared.size, sha256: shared.sha256,
          },
          absent,
        ]);
      }
    } finally {
      await database.close();
    }
  });
});
