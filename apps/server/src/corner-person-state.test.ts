import { VoiceService } from './voice-service.js';
import { systemLine } from './system-line.js';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { migrate } from './database.js';
import { setRoomEventSubscriptions } from './agent-subscriptions.js';
import { PgliteDatabase, insertCornerFacts } from './test-support.js';
import { PhoneService } from './phone-service.js';
import { DaemonService } from './daemon-service.js';
import { LiveHub } from './live.js';
import { resolveCurrentMemberMentions } from './message-mentions.js';

it('derives thread access from its chat and applies sparse corner preferences', async () => {
  const db = new PgliteDatabase();
  try {
    await migrate(db);
    const workspace = randomUUID(),
      room = randomUUID(),
      corner = randomUUID();
    const person = 'a'.repeat(64),
      agent = 'b'.repeat(64),
      outsider = 'c'.repeat(64);
    await db.query(
      `INSERT INTO identities(id,kind,name,handle) VALUES
      ($1,'human','Person','person'),($2,'agent','Agent','agent'),($3,'agent','Outsider','outsider')`,
      [person, agent, outsider],
    );
    await db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2),($3,$2)`, [
      agent,
      person,
      outsider,
    ]);
    await db.query(`INSERT INTO workspaces(id,name) VALUES($1,'Workspace')`, [workspace]);
    await db.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,name) VALUES
      ($1,$3,NULL,'Room'),($2,$3,$1,'Corner')`,
      [room, corner, workspace],
    );
    await db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES
      ($1,NULL,$2,'owner'),($1,NULL,$3,'member'),($1,NULL,$4,'member'),
      ($1,$5,$2,'owner'),($1,$5,$3,'member')`,
      [workspace, person, agent, outsider, room],
    );
    await db.query('INSERT INTO corner_person_state(corner_id,identity_id,push_muted) VALUES($1,$2,true)', [corner,agent]);
    await insertCornerFacts(db, { cornerId: corner, ownerAgentId: agent, commissionedBy: person });
    await db.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES('ask',$1,$2,'@person can you check?')`,
      [corner, agent],
    );
    await db.query(
      `INSERT INTO room_read_marks(room_id,identity_id,message_created_at,message_id)
      SELECT room_id,$1,created_at,id FROM messages WHERE id='ask'`,
      [person],
    );
    await setRoomEventSubscriptions(db, corner, agent, ['joined']);
    expect((await db.query('SELECT subscriptions_overridden,event_subscriptions FROM corner_person_state WHERE corner_id=$1 AND identity_id=$2', [corner, agent])).rows[0]).toEqual({subscriptions_overridden:true,event_subscriptions:null});
    const phone = new PhoneService(db, 'https://server.example');
    const daemon = new DaemonService(db, new LiveHub());
    expect((await phone.readRoom(corner, agent))?.viewer.pushMuted).toBe(true);
    expect((await phone.readRoom(room, agent))?.viewer.pushMuted).toBeUndefined();
    await db.query('UPDATE memberships SET push_muted=true WHERE room_id=$1 AND identity_id=$2', [room, person]);
    expect((await phone.readRoom(room, person))?.viewer.pushMuted).toBe(true);
    expect((await phone.readRoom(corner, person))?.viewer.pushMuted).toBeUndefined();
    expect(await phone.canReadRoom(corner, person)).toBe(true);
    expect(await phone.canReadRoom(corner, outsider)).toBe(false);
    expect(await daemon.execute('listEventSubscriptions', { roomId: corner }, agent)).toEqual({
      kinds: ['joined'],
    });
    expect(await resolveCurrentMemberMentions(db, corner, '@agent hello', person)).toEqual([
      { id: agent, kind: 'agent', handle: 'agent' },
    ]);
    await systemLine(db, {
      roomId: corner,
      subject: { kind: 'person', id: person, name: 'Person' },
      verb: 'joined',
      kind: 'joined',
    });
    expect(
      (
        await db.query(
          `SELECT 1 FROM agent_commands WHERE room_id=$1 AND agent_id=$2 AND reason='subscribed_event'`,
          [corner, agent],
        )
      ).rowCount,
    ).toBe(1);
    await expect(
      daemon.execute('ensureAgentMembership', { roomId: corner }, outsider),
    ).rejects.toThrow();
    await db.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role,event_subscriptions)
      VALUES($1,$2,$3,'member','["joined"]')`,
      [workspace, room, outsider],
    );
    await setRoomEventSubscriptions(db, room, outsider, ['joined']);
    expect(
      (await db.query('SELECT 1 FROM corner_person_state WHERE identity_id=$1', [outsider]))
        .rowCount,
    ).toBe(0);
    expect(await daemon.execute('listEventSubscriptions', { roomId: corner }, outsider)).toEqual({
      kinds: ['joined'],
    });
    await daemon.execute('setEventSubscriptions', { roomId: corner, kinds: [] }, outsider);
    expect(
      (
        await db.query('SELECT subscriptions_overridden FROM corner_person_state WHERE identity_id=$1', [
          outsider,
        ])
      ).rows,
    ).toEqual([{ subscriptions_overridden: true }]);
    expect(await daemon.execute('listEventSubscriptions', { roomId: corner }, outsider)).toEqual({
      kinds: [],
    });
    await setRoomEventSubscriptions(db, corner, agent, ['schedule-ran']);
    // All message writers authorize against the parent without materializing a roster.
    const retainedMessage = 'd'.repeat(64);
    await phone.execute('sendRoomMessage', { roomId: corner, messageId: retainedMessage, text: 'Keep this message' }, person);
    await phone.execute('sendRoomMessage', { roomId: corner, messageId: 'e'.repeat(64), text: 'Delete this message' }, person);
    await phone.execute('deleteRoomMessage', { roomId: corner, messageId: 'e'.repeat(64) }, person);
    // This agent has parent membership but no legacy corner row before acting.
    const voice = { db } as VoiceService;
    await VoiceService.prototype.recordAnswer.call(voice, corner, outsider, 'Allowed voice answer');
    expect((await db.query('SELECT 1 FROM memberships WHERE room_id=$1 AND identity_id=$2 AND removed_at IS NULL', [corner, outsider])).rowCount).toBe(0);
    await db.query('UPDATE memberships SET removed_at=now() WHERE room_id=$1', [room]);
    expect((await db.query('SELECT 1 FROM memberships WHERE room_id=$1 AND removed_at IS NULL', [corner])).rowCount).toBe(0);
    await expect(phone.execute('sendRoomMessage', { roomId: corner, text: 'Denied after removal' }, person)).rejects.toThrow();
    await expect(phone.execute('deleteRoomMessage', { roomId: corner, messageId: retainedMessage }, person)).rejects.toThrow();
    await expect(VoiceService.prototype.recordAnswer.call(voice, corner, outsider, 'Denied voice answer')).rejects.toThrow('address requires current membership');
    expect((await db.query('SELECT 1 FROM messages WHERE room_id=$1 AND text=$2', [corner, 'Denied voice answer'])).rowCount).toBe(0);

    expect(await phone.canReadRoom(corner, person)).toBe(false);
    expect(await phone.readRoom(corner, person)).toBeNull();
    await expect(
      daemon.execute('listEventSubscriptions', { roomId: corner }, agent),
    ).rejects.toThrow();
    expect(await resolveCurrentMemberMentions(db, corner, '@agent hello', person)).toEqual([]);
    expect((await db.query('SELECT * FROM corner_owed')).rowCount).toBe(0);
    await db.query('UPDATE memberships SET removed_at=NULL WHERE room_id=$1', [room]);
    expect(await daemon.execute('listEventSubscriptions', { roomId: corner }, agent)).toEqual({
      kinds: ['schedule-ran'],
    });
  } finally {
    await db.close();
  }
}, 30_000);
