import { startQueuedCommand } from './test-fixtures/queued-turn.test-support.js';
import { cornerCommissionerSql } from './corner-opening.js';
import { randomBytes } from 'node:crypto';
import { cornerReviewerSql, setCornerReviewer } from './corner-reviewer.js';
import { cornerOwnerSql } from './corner-worker.js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { PgliteDatabase, migratedDatabase } from './test-support.js';
import { PhoneService } from './phone-service.js';
import { HelperDaemonService as DaemonService } from './test-fixtures/helper-daemon.js';
import { LiveHub } from './live.js';

const HUMAN = 'a'.repeat(64),
  A = 'b'.repeat(64),
  B = 'c'.repeat(64),
  OUTSIDER = 'd'.repeat(64);
const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
let db: PgliteDatabase, phone: PhoneService, daemon: DaemonService;
beforeAll(async () => {
  db = await migratedDatabase();
  await db.query(
    `INSERT INTO identities(id,kind,name,handle) VALUES($1,'human','Ada','ada'),($2,'agent','Alpha','alpha'),($3,'agent','Beta','beta')`,
    [HUMAN, A, B],
  );
  await db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$3),($2,$3)`, [A, B, HUMAN]);
  await db.query(
    `INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Outsider','outsider')`,
    [OUTSIDER],
  );
  await db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)`, [OUTSIDER, HUMAN]);
  await db.query(`INSERT INTO workspaces(id,name) VALUES($1,'Dispatch')`, [WORKSPACE]);
  await db.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Dispatch')`, [
    ROOM,
    WORKSPACE,
  ]);
  for (const who of [HUMAN, A, B])
    for (const room of [null, ROOM])
      await db.query(
        `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`,
        [WORKSPACE, room, who],
      );
  await db.query(
    `INSERT INTO live_outputs(room_id,agent_id,turn_id,kind,body) VALUES($1,$2,'presence','presence','{"status":"online"}')`,
    [ROOM, A],
  );
  await db.query(
    `INSERT INTO live_outputs(room_id,agent_id,turn_id,kind,body) VALUES($1,$2,'presence','presence','{"status":"online"}')`,
    [ROOM, B],
  );
  phone = new PhoneService(db, 'http://test');
  daemon = new DaemonService(db, new LiveHub());
}, 30_000);
afterAll(async () => db?.close());

async function input(agent = A) {
  await phone.execute(
    'sendRoomMessage',
    {
      roomId: ROOM,
      messageId: randomBytes(32).toString('hex'),
      text: `${agent === A ? '@alpha' : '@beta'} dispatch this work`,
    },
    HUMAN,
  );
  const command = (await daemon.execute('getAgentCommands', { roomId: ROOM }, agent)).commands.at(
    -1,
  )!;
  await startQueuedCommand(daemon, { roomId: ROOM, commandId: command.id }, agent);
  return { repository: 'owner/widgets', brief: { spec: 'Dispatch this work', approval: { sourceMessageId: command.sourceMessageId } }, roomId: ROOM, requestId: command.turnRequestId, idempotencyKey: randomBytes(16).toString('hex'), name: 'Dispatch-work', objective: 'Dispatch this work' };
}

it('Reproduction O1-1: naming Beta assigns the work to Beta and keeps Alpha as author', async () => {
  const draft = await input();
  const request = { ...draft, implementer: 'beta', hold: true, sourceMessageId: draft.brief.approval.sourceMessageId };
  const { cornerId } = await daemon.execute('createCorner', request, A);
  const fact = (
    await db.query(`SELECT ${cornerOwnerSql('$1::uuid')} owner_agent_id,${cornerCommissionerSql('corner_id')} commissioned_by FROM corner_facts WHERE corner_id=$1`, [
      cornerId,
    ])
  ).rows[0];
  const commands = (
    await db.query(
      `SELECT agent_id FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`,
      [cornerId],
    )
  ).rows;
  console.log('Reproduction O1-1:', { fact, commands });
  expect(fact).toEqual({ owner_agent_id: B, commissioned_by: HUMAN });
  expect(commands).toEqual([{ agent_id: B }]);
  expect((await daemon.execute('getAgentCommands', { roomId: cornerId }, A)).commands.filter(item => item.roomId === cornerId)).toEqual([]);
  expect((await db.query(`SELECT created_by FROM rooms WHERE id=$1`, [cornerId])).rows).toEqual([
    { created_by: A },
  ]);
  expect(
    (
      await db.query(
        `SELECT identity_id,role FROM room_access WHERE room_id=$1 AND identity_id=ANY($2) ORDER BY identity_id`,
        [cornerId, [A, B]],
      )
    ).rows,
  ).toEqual([
    { identity_id: A, role: 'member' },
    { identity_id: B, role: 'member' },
  ]);
  expect(
    (
      await db.query(
        `SELECT author_id,source_message_id FROM corner_brief_revisions WHERE corner_id=$1`,
        [cornerId],
      )
    ).rows,
  ).toEqual([{ author_id: A, source_message_id: request.brief.approval.sourceMessageId }]);
  const card = (
    await db.query(
      `SELECT system_event FROM messages WHERE card->>'type'='corner-open' AND card->>'cornerId'=$1`,
      [cornerId],
    )
  ).rows[0];
  expect(card?.system_event.subject.id).toBe(A);
  expect((await db.query(`SELECT agent_id FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`, [cornerId])).rows)
    .toEqual([{ agent_id: B }]);
  const beforeReplay = await openingCounts();
  expect(await daemon.execute('createCorner', request, A)).toMatchObject({
    cornerId,
  });
  expect(await openingCounts()).toEqual(beforeReplay);
  await expect(
    daemon.execute('createCorner', { ...request, implementer: 'alpha' }, A),
  ).rejects.toThrow('assignment conflict');
  await expect(
    daemon.execute('createCorner', { ...request, implementer: 'alpha' }, A),
  ).rejects.toThrow('implementer');
  const otherOpener = {
    ...(await input(B)),
    implementer: 'beta',
    idempotencyKey: request.idempotencyKey,
  };
  await expect(daemon.execute('createCorner', otherOpener, B)).rejects.toThrow('opener');
  expect(
    (
      await db.query(
        `SELECT actor_id FROM corner_merge_holds WHERE corner_id=$1 AND released_at IS NULL`,
        [cornerId],
      )
    ).rows,
  ).toEqual([{ actor_id: HUMAN }]);
  expect(
    (
      await db.query(`SELECT count(*)::int count FROM rooms WHERE parent_id=$1 AND id=$2`, [
        ROOM,
        cornerId,
      ])
    ).rows,
  ).toEqual([{ count: 1 }]);
  console.log(
    'Reproduction O1-1 demonstrated: Beta owns and receives the work; Alpha remains author and receives no work command',
  );
}, 30_000);

async function openingCounts() {
  const counts: Record<string, unknown> = {};
  for (const table of [
    'rooms',
    'memberships',
    'corner_facts',
    'corner_brief_revisions',
    'agent_commands',
    'messages',
  ])
    counts[table] = (await db.query(`SELECT count(*) FROM ${table}`)).rows[0];
  return counts;
}

it('handle-1: retries select the current Room member when an outsider has the same global handle', async () => {
  await db.query(`UPDATE identities SET handle='beta_global' WHERE id=$1`, [B]);
  await db.query(`UPDATE identities SET handle='beta' WHERE id=$1`, [OUTSIDER]);
  // Keep the outsider first in an unscoped heap scan, reproducing the retry failure.
  await db.query(`UPDATE identities SET name='Local Beta' WHERE id=$1`, [B]);
  try {
    const request = { ...(await input()), implementer: 'beta' };
    const opened = await daemon.execute('createCorner', request, A);
    const before = await openingCounts();
    expect(await daemon.execute('createCorner', request, A)).toEqual(opened);
    expect(await openingCounts()).toEqual(before);
    expect((await db.query(`SELECT agent_id FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`, [opened.cornerId])).rows)
      .toEqual([{ agent_id: B }]);
  } finally {
    await db.query(`UPDATE identities SET handle='outsider' WHERE id=$1`, [OUTSIDER]);
    await db.query(`UPDATE identities SET handle='beta',name='Beta' WHERE id=$1`, [B]);
  }
}, 30_000);

it.each([
  ['outsider', 'current member'],
  ['missing', 'current member'],
  ['ada', 'must be an agent'],
  ['@beta', 'current member'],
  ['Beta', 'current member'],
])('refuses implementer %s without any opening writes', async (implementer, error) => {
  const request = { ...(await input()), implementer };
  const before = await openingCounts();
  await expect(daemon.execute('createCorner', request, A)).rejects.toThrow(error);
  expect(await openingCounts()).toEqual(before);
});

it('refuses a removed parent member without any opening writes', async () => {
  const request = { ...(await input()), implementer: 'beta' };
  await db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [
    ROOM,
    B,
  ]);
  try {
    const before = await openingCounts();
    await expect(daemon.execute('createCorner', request, A)).rejects.toThrow('current member');
    expect(await openingCounts()).toEqual(before);
  } finally {
    await db.query(`UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2`, [
      ROOM,
      B,
    ]);
  }
});

it.each([undefined, 'alpha'])('keeps caller assignment for implementer %s', async (implementer) => {
  const request = { ...(await input()), ...(implementer ? { implementer } : {}) };
  const { cornerId } = await daemon.execute('createCorner', request, A);
  expect(
    (await db.query(`SELECT ${cornerOwnerSql('$1::uuid')} owner_agent_id FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows,
  ).toEqual([{ owner_agent_id: A }]);
  expect(
    (
      await db.query(
        `SELECT agent_id FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`,
        [cornerId],
      )
    ).rows,
  ).toEqual([{ agent_id: A }]);
  expect(await daemon.execute('createCorner', { ...request, implementer: 'alpha' }, A)).toMatchObject({
    cornerId,
  });
});

it('Reproduction reviewer-equals-implementer: the chat reviewer can claim the thread assigned to it', async () => {
  await db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [ROOM, A]);
  try {
    const { cornerId } = await daemon.execute('createCorner', {
      ...(await input(B)), name: 'Reviewer-opened', implementer: 'alpha',
    }, B);
    expect((await db.query(`SELECT ${cornerOwnerSql('$1::uuid')} owner_agent_id`, [cornerId])).rows)
      .toEqual([{ owner_agent_id: A }]);
    const { commands } = await daemon.execute('getAgentCommands', { roomId: cornerId }, A);
    const assignment = commands.find(command => command.roomId === cornerId && command.reason === 'corner_objective')!;
    const { requestId } = await startQueuedCommand(daemon, { roomId: cornerId, commandId: assignment.id }, A);
    await expect(daemon.execute('becomeImplementer', { roomId: cornerId, requestId }, A))
      .resolves.toMatchObject({ receipt: 'Claimed thread #Reviewer-opened as @alpha' });
    await expect(daemon.execute('getAgentConfiguration', { roomId: cornerId, agentId: B }, B))
      .resolves.toMatchObject({ isReviewer: true });
  } finally {
    await db.query(`UPDATE rooms SET reviewer_agent_id=NULL WHERE id=$1`, [ROOM]);
  }
});

it('refuses to open a conflicting assignment without an eligible replacement', async () => {
  await db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [ROOM, A]);
  await db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [ROOM, B]);
  try {
    const request = { ...(await input()), implementer: 'alpha' };
    const before = await openingCounts();
    await expect(daemon.execute('createCorner', request, A)).rejects.toMatchObject({
      status: 409,
      message: '@alpha would be both the implementer and reviewer. The thread cannot be claimed without another eligible reviewer.',
    });
    expect(await openingCounts()).toEqual(before);
  } finally {
    await db.query(`UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2`, [ROOM, B]);
    await db.query(`UPDATE rooms SET reviewer_agent_id=NULL WHERE id=$1`, [ROOM]);
  }
});

it('OPEN-NO-REVIEWER: a chat with only its implementer opens a thread', async () => {
  await db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [ROOM, B]);
  try {
    const request = { ...(await input()), implementer: 'alpha' };
    // An older helper may still send the removed optional field. Creation ignores it.
    const { cornerId } = await daemon.execute('createCorner', { ...request, reviewer: 'alpha' } as typeof request, A);
    expect((await db.query(`SELECT reviewer_agent_id FROM corner_facts WHERE corner_id=$1`, [cornerId])).rows)
      .toEqual([{ reviewer_agent_id: null }]);
    expect((await db.query(`SELECT agent_id FROM agent_commands WHERE room_id=$1 AND reason='corner_objective'`, [cornerId])).rows)
      .toEqual([{ agent_id: A }]);
  } finally {
    await db.query(`UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2`, [ROOM, B]);
  }
});

it('OPEN-INHERIT-REVIEWER: creation follows the chat reviewer and retries survive a later override', async () => {
  await db.query(`UPDATE rooms SET reviewer_agent_id=$2 WHERE id=$1`, [ROOM, B]);
  try {
    const request = { ...(await input()), implementer: 'alpha' };
    const opened = await daemon.execute('createCorner', request, A);
    const reviewer = () => db.query(`SELECT fact.reviewer_agent_id override,${cornerReviewerSql()} reviewer
      FROM rooms corner JOIN rooms parent ON parent.id=corner.parent_id
      JOIN corner_facts fact ON fact.corner_id=corner.id WHERE corner.id=$1`, [opened.cornerId]);
    expect((await reviewer()).rows).toEqual([{ override: null, reviewer: B }]);
    await setCornerReviewer(db, opened.cornerId, 'beta', A, async () => {});
    expect((await reviewer()).rows).toEqual([{ override: B, reviewer: B }]);
    expect(await daemon.execute('createCorner', request, A)).toEqual(opened);
  } finally {
    await db.query(`UPDATE rooms SET reviewer_agent_id=NULL WHERE id=$1`, [ROOM]);
  }
});

it('a self-opened assignment routes its blocker to the opener in the originating chat', async () => {
  const {cornerId} = await daemon.execute('createCorner',{...await input(),implementer:'alpha'},A);
  const block = await daemon.execute('message',{roomId:cornerId,type:'blocked',text:'Which branch?'},A);
  expect((await db.query('SELECT agent_id,room_id FROM agent_commands WHERE id=$1',[block.id])).rows)
    .toEqual([{agent_id:A,room_id:ROOM}]);
});
