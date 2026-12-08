import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { migrate, type SqlDatabase } from './database.js';
import { migrateAgentProfiles } from './migrations/agent-profiles.js';
import { messageColumns } from './message-columns.js';
import { PhoneService } from './phone-service.js';
import { sendMessage } from './agent-messaging.js';
import { PgliteDatabase } from './test-support.js';

const owner = 'a'.repeat(64);
const grunt = 'b'.repeat(64);
const workspace = '11111111-1111-4111-8111-111111111111';
const room = '22222222-2222-4222-8222-222222222222';
const message = 'c'.repeat(64);
let db: PgliteDatabase;

beforeEach(async () => {
  db = new PgliteDatabase();
  await migrate(db);
  await db.query(`INSERT INTO identities(id,kind,name,person_handle,avatar) VALUES
    ($1,'human','Owner','owner',NULL),($2,'agent','First Profile',NULL,'https://images.test/first.webp')`, [owner, grunt]);
  await db.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)', [grunt, owner]);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Test')", [workspace]);
  await db.query("INSERT INTO rooms(id,workspace_id,name,created_by) VALUES($1,$2,'General',$3)", [room, workspace, owner]);
  await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
    VALUES($1,NULL,$3,'owner'),($1,$2,$3,'owner'),($1,NULL,$4,'member'),($1,$2,$4,'member')`,
    [workspace, room, owner, grunt]);
});
afterEach(async () => { await db?.close(); });

async function currentProfile(database: SqlDatabase) {
  return (await database.query(`SELECT ${messageColumns('message')} FROM messages message WHERE id=$1`, [message])).rows[0];
}

it('rewrites exact mentions and keeps only the current agent profile when the owner renames it', async () => {
  const old = 'first_profile';
  const otherWorkspace = '33333333-3333-4333-8333-333333333333';
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Other Workspace')", [otherWorkspace]);
  await db.query("INSERT INTO memberships(workspace_id,identity_id,role) VALUES($1,$2,'member')", [otherWorkspace, grunt]);
  await db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card)
    VALUES($1,$2,$3,'Hello @FIRST_PROFILE. Keep @first_profile_bot and x@first_profile.','agent-command',
      jsonb_build_object('recipient',jsonb_build_object('id',$4::text,'kind','agent','name','First Profile',
        'handle','first_profile','avatar','https://images.test/first.webp')))`, [message, room, owner, grunt]);
  expect(await currentProfile(db)).toMatchObject({ card: { recipient: { name: 'First Profile', handle: old } } });

  const phone = new PhoneService(db, 'https://beeline.test');
  await phone.updateAgentSoul({
    workspaceId: workspace, agentId: grunt, handle: 'grunt', instructions: 'Do good work.',
    avatarSeed: grunt, avatar: 'https://images.test/grunt.webp',
  }, owner);

  expect(await currentProfile(db)).toMatchObject({
    text: 'Hello @grunt. Keep @first_profile_bot and x@first_profile.',
    card: { recipient: { name: 'Grunt', handle: 'grunt', avatar: 'https://images.test/grunt.webp' } },
  });
  const served = await phone.readRoom(room, owner);
  expect(served?.messages.find(item => item.id === message)).toMatchObject({
    text: 'Hello @grunt. Keep @first_profile_bot and x@first_profile.',
    agentCommand: { recipient: { name: 'Grunt', handle: 'grunt' } },
  });
  const stored = await db.query(`SELECT
    (SELECT to_jsonb(p) FROM identities p WHERE p.id=$1) profile,
    (SELECT soul FROM agents WHERE agent_id=$1) soul,
    (SELECT jsonb_agg(to_jsonb(h)) FROM workspace_handles h WHERE h.identity_id=$1) addresses,
    (SELECT card FROM messages WHERE id=$2) card,
    (SELECT jsonb_agg(name) FROM identity_handle_counters) counters`, [grunt, message]);
  expect(stored.rows[0]?.addresses).toEqual(expect.arrayContaining([
    expect.objectContaining({ workspace_id: workspace, handle: 'grunt' }),
    expect.objectContaining({ workspace_id: otherWorkspace, handle: 'grunt' }),
  ]));
  expect(JSON.stringify(stored.rows)).not.toMatch(/first_profile|First Profile|first.webp/i);
  const send = (agent: string) => sendMessage(db, { route: { from: { agent: owner, place: room }, to: { agent, place: room } }, text: 'Please review.' });
  await expect(send(old)).rejects.toThrow('unknown agent');
  await expect(send('grunt')).resolves.toMatchObject({ queued: true });
});

it('migrates legacy mention and card copies while preserving untagged text and human addresses', async () => {
  await db.query(`UPDATE identities SET handle='minerva',name='Grunt' WHERE id=$1`, [grunt]);
  await db.query(`UPDATE workspace_handles SET handle='grunt' WHERE identity_id=$1`, [grunt]);
  const other = 'd'.repeat(64);
  await db.query("INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Other Agent','grunt')", [other]);
  await db.query("INSERT INTO memberships(workspace_id,identity_id,role) VALUES($1,$2,'member')", [workspace, other]);
  await db.query(`UPDATE identities SET person_handle=NULL,handle='owner' WHERE id=$1`, [owner]);
  await db.query(`ALTER TABLE messages DISABLE TRIGGER beeline_message_profiles`);
  await db.query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card)
    VALUES($1,$2,$3,'@Minerva, minerva, @minerva2, mail@minerva.test, @Grunt','agent-command',
      jsonb_build_object('recipient',jsonb_build_object('id',$4::text,'kind','agent','name','Minerva','handle','minerva')))`, [message,room,owner,grunt]);
  await db.query(`INSERT INTO messages(id,room_id,author_id,text,system_event,card)
    VALUES('wallet-notice',$1,$2,'Wallet confirmed · @minerva',
      '{"consequence":"@minerva"}',jsonb_build_object('walletNotice',true,'agentId',$3::text,'agentName','@minerva'))`,
  [room, owner, grunt]);
  await db.query(`ALTER TABLE messages ENABLE TRIGGER beeline_message_profiles`);
  await db.query(`INSERT INTO messages(id,room_id,author_id,text)
    SELECT 'padding-'||n,$1,$2,'No mentions' FROM generate_series(1,500) n`, [room, owner]);
  await db.query(`INSERT INTO messages(id,room_id,author_id,text,card) VALUES
    ('z-later',$1,$2,'@Minerva and @Grunt','{"details":["@Grunt",{},[],null]}')`, [room, owner]);
  await db.query("DELETE FROM workflow_backfills WHERE name='current-agent-profiles-v1'");
  expect(await currentProfile(db)).toMatchObject({
    text: '@Minerva, minerva, @minerva2, mail@minerva.test, @Grunt',
    card: { recipient: { name: 'Grunt', handle: 'grunt' } },
  });
  const later = async () => (await db.query(`SELECT ${messageColumns('message')}
    FROM messages message WHERE id='z-later'`)).rows[0];

  const transact = db.transaction.bind(db);
  const interruption = vi.spyOn(db, 'transaction')
    .mockImplementationOnce(transact)
    .mockImplementationOnce(work => transact(async tx => {
      await work(tx);
      throw new Error('Interrupted during second batch');
    }));
  try {
    await expect(migrateAgentProfiles(db)).rejects.toThrow('Interrupted during second batch');
    expect(await currentProfile(db)).toMatchObject({
      text: '@grunt, minerva, @minerva2, mail@minerva.test, @other_agent',
      card: { recipient: { name: 'Grunt', handle: 'grunt' } },
    });
    expect(await later()).toMatchObject({
      text: '@Minerva and @Grunt', card: { details: ['@Grunt', {}, [], null] },
    });
  } finally {
    interruption.mockRestore();
  }

  await migrateAgentProfiles(db);
  await migrateAgentProfiles(db);
  expect(await currentProfile(db)).toMatchObject({
    text: '@grunt, minerva, @minerva2, mail@minerva.test, @other_agent',
    card: { recipient: { name: 'Grunt', handle: 'grunt' } },
  });
  expect(await later()).toMatchObject({
    text: '@grunt and @other_agent', card: { details: ['@other_agent', {}, [], null] },
  });
  expect((await db.query('SELECT person_handle FROM identities WHERE id=$1', [owner])).rows)
    .toEqual([{ person_handle: 'owner' }]);
  const stored = await db.query("SELECT text,card,system_event FROM messages WHERE id='wallet-notice'");
  expect(JSON.stringify(stored.rows)).not.toContain('minerva');
  expect((await db.query(`SELECT ${messageColumns('message')} FROM messages message WHERE id='wallet-notice'`)).rows[0])
    .toMatchObject({ text: 'Wallet confirmed · @grunt', system_event: { consequence: '@grunt' } });
});
