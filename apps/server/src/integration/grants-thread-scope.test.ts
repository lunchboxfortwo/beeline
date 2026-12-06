import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GrantCommandRunner } from '../../../body/src/grant-runner.js';
import { archiveCorner } from '../corner-lifecycle.js';
import { DATABASE_SCHEMA_AGENT_GRANT_SCOPE } from '../daemon/grant-lists.js';
import { insertCornerFacts } from '../test-support.js';
import { monolithFixture, HUMAN, AGENT, WORKSPACE, ROOM } from '../test-fixtures/test-support-monolith.js';

const THREAD = '44444444-4444-4444-8444-444444444401';
const SIBLING = '44444444-4444-4444-8444-444444444402';
// The helper's live machine socket: thread approvals trust only the machine it reported over itself.
const CONN = { connectionId: 'connection-a', epoch: 1 };
const CONN_B = { connectionId: 'connection-b', epoch: 2 };

function script(path: string, contents: string) {
  return { path, contents, sha256: createHash('sha256').update(contents).digest('hex'), bytes: Buffer.byteLength(contents) };
}

describe('monolith integration: "This thread" command approvals', () => {
  const fixture = monolithFixture();

  const openThread = async (id: string, name: string) => {
    await fixture.database.query(
      `INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,$3,$4,$5)`,
      [id, WORKSPACE, ROOM, name, HUMAN],
    );
    await insertCornerFacts(fixture.database, { cornerId: id, ownerAgentId: AGENT });
  };
  const setup = async () => {
    await fixture.database.query(
      `UPDATE agents SET yolo_mode=false,machine_id='machine-a',machine_name='squire',registered_machine_id='machine-a',
         registered_machine_key='key:machine-a' WHERE agent_id=$1`, [AGENT]);
    await connect(CONN, 'machine-a', 'squire');
    await openThread(THREAD, 'appimage-smoke');
    await openThread(SIBLING, 'other-work');
  };
  /** A new helper connection replaces the agent's live one, as a reconnect or a second machine does. */
  const connect = async (connection: typeof CONN, machineId: string | null, machineName: string | null) => {
    await fixture.database.query(
      `INSERT INTO agent_connections(agent_id,epoch,connection_id,instance_id,machine_id,machine_name)
       VALUES($1,$2,$3,'instance',$4,$5) ON CONFLICT(agent_id) DO UPDATE SET epoch=EXCLUDED.epoch,
         connection_id=EXCLUDED.connection_id,released_at=NULL,machine_id=EXCLUDED.machine_id,machine_name=EXCLUDED.machine_name`,
      [AGENT, connection.epoch, connection.connectionId, null, null]);
    // The helper reports its machine over that connection, as the daemon does on every socket open.
    if (machineId) expect((await fixture.daemonOperation('postAgentMachineReport',
      { machineId, ...(machineName ? { machineName } : {}) }, undefined, connection)).status).toBe(200);
    // Stands in for that machine's socket proving its own key (the socket suite signs a real challenge).
    if (machineId) await fixture.database.query(
      `UPDATE agent_connections SET verified_machine_key=$2 WHERE agent_id=$1`, [AGENT, `key:${machineId}`]);
  };
  const ask = async (fields: Record<string, unknown>, token?: string, connection: typeof CONN | null = CONN) => {
    const response = await fixture.daemonOperation('requestAgentGrant', {
      roomId: THREAD, requestId: 'thread-turn', reason: 'smoke test the AppImage', kind: 'command', ...fields,
    }, token, connection ?? undefined);
    if (response.status !== 200) throw new Error(JSON.stringify(await response.json()));
    return (await response.json()) as { grantId: string; status: string; auto: boolean; messageId?: string };
  };
  const turnGrants = async (roomId: string, requestId: string, token?: string, connection: typeof CONN | null = CONN) =>
    ((await (await fixture.daemonOperation('listTurnAgentGrants', { roomId, requestId }, token, connection ?? undefined)).json()) as {
      grants: Array<{ grantId: string; scope?: string }>;
    }).grants;
  const cards = async () => (await fixture.database.query<{ count: number }>(
    `SELECT count(*)::int count FROM messages WHERE card_type='grant-request'`)).rows[0]!.count;
  const decide = (grantId: string, decision: string) =>
    fixture.operation('decideAgentGrant', { grantId, decision });
  const grantStatus = async (grantId: string) => (await fixture.database.query<{ status: string; scope: string }>(
    `SELECT status,scope FROM agent_grants WHERE id::text=$1`, [grantId])).rows[0]!;

  // The four AppImage cards: each retry changed the script, so exact approvals never matched.
  const smoke = script('smoke.js', 'console.log("launch")\n');
  const retries = [
    { target: 'node smoke.js --appimage', argv: ['node', 'smoke.js', '--appimage'], script: script('smoke.js', 'console.log("launch --no-sandbox")\n') },
    { target: 'node smoke2.js', argv: ['node', 'smoke2.js'], script: script('smoke2.js', 'console.log("wait for window")\n') },
    { target: 'node smoke3.js', argv: ['node', 'smoke3.js'], script: script('smoke3.js', 'console.log("screenshot")\n') },
  ];
  const askFor = (retry: (typeof retries)[number]) => ({ target: retry.target, script: retry.script });
  const approveThread = async () => {
    const first = await ask({ target: 'node smoke.js', script: smoke });
    expect(first).toMatchObject({ status: 'pending', auto: false });
    expect((await decide(first.grantId, 'thread')).status).toBe(200);
    return first;
  };

  it('Reproduction thread-grant-1: one "This thread" card covers later changed argv and changed scripts', async () => {
    await setup();
    const first = await ask({ target: 'node smoke.js', script: smoke });
    expect(first).toMatchObject({ status: 'pending', auto: false });
    const pending = (await fixture.database.query<{ card: { grants: Array<Record<string, unknown>> } }>(
      `SELECT card FROM messages WHERE card_type='grant-request' AND room_id=$1`, [THREAD])).rows[0]!.card;
    // The card offers the choice and names the thread and machine.
    expect(pending.grants[0]).toMatchObject({ thread: 'appimage-smoke', machine: 'squire', status: 'pending' });
    expect((await decide(first.grantId, 'thread')).status).toBe(200);
    expect(await grantStatus(first.grantId)).toEqual({ status: 'approved', scope: 'thread' });
    const settled = (await fixture.database.query<{ card: { grants: Array<Record<string, unknown>> } }>(
      `SELECT card FROM messages WHERE card_type='grant-request' AND room_id=$1`, [THREAD])).rows[0]!.card;
    expect(settled.grants[0]).toMatchObject({ status: 'approved', scope: 'thread' });
    // The phone reads the settled scope.
    const room = await (await fixture.request(`/v1/phone/rooms/${THREAD}`)).json() as {
      messages: Array<{ grantRequest?: { grants: Array<{ scope?: string }> } }>;
    };
    expect(room.messages.find(message => message.grantRequest)?.grantRequest?.grants[0]?.scope).toBe('thread');
    expect(await cards()).toBe(1);
    // The daemon's runner asks the same service, over the same connection, before each run.
    const cwd = await mkdtemp(join(tmpdir(), 'thread-grant-replay-'));
    try {
      const runner = new GrantCommandRunner({
        agentId: AGENT,
        env: { PATH: process.env.PATH, HOME: cwd },
        api: { execute: async (operation: string, input: unknown) =>
          (await fixture.daemonOperation(operation, input, undefined, CONN)).json() } as never,
      });
      runner.register(THREAD, {
        workspaceId: WORKSPACE, cwd, turn: () => ({ requestId: 'thread-turn' }), writePolicy: () => ({ surface: 'corner' }),
      } as never);
      for (const retry of retries) {
        expect(await ask(askFor(retry))).toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
        await writeFile(join(cwd, retry.script.path), retry.script.contents);
        expect(await runner.run({ roomId: THREAD, argv: retry.argv }))
          .toMatchObject({ exitCode: 0, output: retry.script.contents.match(/"(.*)"/)![1] + '\n' });
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    expect(await cards()).toBe(1);
    expect(await turnGrants(THREAD, 'thread-turn')).toEqual(expect.arrayContaining([
      expect.objectContaining({ grantId: first.grantId, scope: 'thread' }),
    ]));
  });

  it.each([
    ['parent chat', ROOM], ['sibling thread', SIBLING],
  ] as const)('a thread approval never reaches the %s, with original or changed argv', async (_label, roomId) => {
    await setup();
    const first = await approveThread();
    for (const fields of [{ target: 'node smoke.js', script: smoke }, askFor(retries[0]!)]) {
      const again = await ask({ ...fields, roomId, requestId: `elsewhere-${roomId}` });
      expect(again).toMatchObject({ status: 'pending', auto: false });
      expect(again.grantId).not.toBe(first.grantId);
    }
    expect((await turnGrants(roomId, `elsewhere-${roomId}`)).map(grant => grant.grantId)).not.toContain(first.grantId);
    // No general list carries it either.
    const general = await (await fixture.daemonOperation('listAgentGrants', { roomId: THREAD })).json() as { grants: Array<{ grantId: string }> };
    expect(general.grants.map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('a different requester in the same thread does not ride the approval', async () => {
    await setup();
    const first = await approveThread();
    const memberId = createHash('sha256').update('github:thread-member').digest('hex');
    await fixture.phoneToken('thread-member');
    await fixture.operation('addWorkspaceMember', { workspaceId: WORKSPACE, memberId, role: 'member' });
    await fixture.operation('addRoomMember', { roomId: ROOM, memberId });
    const source = createHash('sha256').update('member-ask').digest('hex');
    await fixture.database.query(
      `INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@bee run the smoke test')`, [source, THREAD, memberId]);
    expect(await ask({ ...askFor(retries[0]!), requestId: source })).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(THREAD, source)).map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('another agent in the same thread (a reviewer) does not ride the approval', async () => {
    await setup();
    const first = await approveThread();
    const reviewer = 'e'.repeat(64);
    await fixture.database.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Reviewer','reviewer')`, [reviewer]);
    await fixture.database.query(`INSERT INTO agents(agent_id,owner_id,machine_id) VALUES($1,$2,'machine-a')`, [reviewer, HUMAN]);
    await fixture.database.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`,
      [WORKSPACE, reviewer, ROOM]);
    const token = (await fixture.auth.exchangeDaemonToken((await fixture.auth.createDaemonExchange(reviewer)).exchangeToken))!.daemonToken;
    const again = await ask({ ...askFor(retries[0]!), requestId: 'reviewer-turn' }, token);
    expect(again.grantId).not.toBe(first.grantId);
    expect(again.auto).toBe(false);
    expect((await turnGrants(THREAD, 'reviewer-turn', token)).map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('binds to the machine its own connection reported, not the agent record other sessions share', async () => {
    await setup();
    const first = await approveThread();
    // Another session rewrites the shared agent record; this connection keeps its machine.
    await fixture.database.query(`UPDATE agents SET machine_id='machine-b' WHERE agent_id=$1`, [AGENT]);
    expect(await ask(askFor(retries[0]!))).toMatchObject({ grantId: first.grantId, auto: true });
    // A session on another machine takes over the agent: neither connection rides the approval.
    await connect(CONN_B, 'machine-b', 'laptop');
    await fixture.database.query(`UPDATE agents SET machine_id='machine-a' WHERE agent_id=$1`, [AGENT]);
    for (const connection of [CONN, CONN_B]) {
      expect(await ask(askFor(retries[0]!), undefined, connection)).toMatchObject({ status: 'pending', auto: false });
      expect((await turnGrants(THREAD, 'thread-turn', undefined, connection)).map(grant => grant.grantId)).not.toContain(first.grantId);
    }
    // A report over this connection cannot move authority off the machine the owner paired.
    await connect(CONN_B, 'machine-a', 'squire');
    expect(await ask(askFor(retries[0]!), undefined, CONN_B)).toMatchObject({ grantId: first.grantId, auto: true });
    await fixture.database.query(`UPDATE agents SET registered_machine_id='machine-b' WHERE agent_id=$1`, [AGENT]);
    expect(await ask(askFor(retries[0]!), undefined, CONN_B)).toMatchObject({ status: 'pending', auto: false });
    await fixture.database.query(`UPDATE agents SET registered_machine_id='machine-a' WHERE agent_id=$1`, [AGENT]);
    // A call that arrives without a live connection never matches.
    await connect(CONN, 'machine-a', 'squire');
    expect((await turnGrants(THREAD, 'thread-turn', undefined, null)).map(grant => grant.grantId)).not.toContain(first.grantId);
    expect(await ask(askFor(retries[0]!), undefined, null)).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(THREAD, 'thread-turn')).map(grant => grant.grantId)).toContain(first.grantId);
  });

  it('is not offered or accepted without a machine ID, outside a thread, or for a non-command grant', async () => {
    await setup();
    // A connection that reported an ID but no name: the card could not say where, so no offer.
    await connect(CONN, 'machine-a', null);
    const noName = await ask({ target: 'node smoke.js', script: smoke, requestId: 'no-name-turn' });
    await connect(CONN, null, null);
    const noMachine = await ask({ target: 'node smoke.js', script: smoke });
    const card = (await fixture.database.query<{ card: { grants: Array<Record<string, unknown>> } }>(
      `SELECT card FROM messages WHERE card_type='grant-request' AND room_id=$1`, [THREAD])).rows[0]!.card;
    expect(card.grants.map(grant => grant.thread)).toEqual([undefined, undefined]);
    expect(card.grants.map(grant => grant.grantId)).toEqual([noName.grantId, noMachine.grantId]);
    // The server holds the same line as the card: no named machine, no thread approval.
    const refusedName = await decide(noName.grantId, 'thread');
    expect(refusedName.status).not.toBe(200);
    expect(JSON.stringify(await refusedName.json())).toContain('needs the machine');
    const refusedMachine = await decide(noMachine.grantId, 'thread');
    expect(refusedMachine.status).not.toBe(200);
    expect(JSON.stringify(await refusedMachine.json())).toContain('needs the machine');
    expect((await grantStatus(noMachine.grantId)).status).toBe('pending');
    await connect(CONN, 'machine-a', 'squire');
    const inChat = await ask({ target: 'node smoke.js', script: smoke, roomId: ROOM, requestId: 'chat-turn' });
    const refusedChat = await decide(inChat.grantId, 'thread');
    expect(refusedChat.status).not.toBe(200);
    expect(JSON.stringify(await refusedChat.json())).toContain('needs a request from a thread');
    const host = await ask({ kind: 'host', target: 'do@100.126.74.60' });
    const refusedHost = await decide(host.grantId, 'thread');
    expect(refusedHost.status).not.toBe(200);
    expect(JSON.stringify(await refusedHost.json())).toContain('covers commands only');
    expect((await grantStatus(host.grantId)).status).toBe('pending');
  });

  it.each([['spaces', '   '], ['tabs', '\t\t'], ['nonbreaking spaces', '\u00a0\u00a0']])(
    'treats a machine name of %s as no name, on the card and at the decision', async (_label, blankName) => {
    await setup();
    await connect(CONN, 'machine-a', blankName);
    const blank = await ask({ target: 'node smoke.js', script: smoke });
    const card = async () => (await fixture.database.query<{ id: string; card: { grants: Array<Record<string, unknown>> } }>(
      `SELECT id,card FROM messages WHERE card_type='grant-request' AND room_id=$1`, [THREAD])).rows[0]!;
    expect((await card()).card.grants[0]!.thread).toBeUndefined();
    // A card that names the thread but only a blank machine is still refused.
    const stored = await card();
    await fixture.database.query(`UPDATE messages SET card=$2::jsonb WHERE id=$1`, [stored.id,
      JSON.stringify({ ...stored.card, grants: [{ ...stored.card.grants[0], thread: 'appimage-smoke', machine: blankName }] })]);
    const refused = await decide(blank.grantId, 'thread');
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(await refused.json())).toContain('needs the machine');
    expect((await grantStatus(blank.grantId)).status).toBe('pending');
  });

  it('never covers a secret or a credential file', async () => {
    await setup();
    const first = await approveThread();
    const secret = await ask({ target: 'fly deploy --with FLY_TOKEN' });
    expect(secret).toMatchObject({ status: 'pending', auto: false });
    expect(secret.grantId).not.toBe(first.grantId);
    const credential = await ask({ target: 'cat /home/other/.env' });
    expect(credential).toMatchObject({ status: 'pending', auto: false });
  });

  it('refuses a decision after the thread closes', async () => {
    await setup();
    const first = await ask({ target: 'node smoke.js', script: smoke });
    await archiveCorner(fixture.database, THREAD);
    const late = await decide(first.grantId, 'thread');
    expect(late.status).not.toBe(200);
    expect(JSON.stringify(await late.json())).toContain('thread is closed');
    expect((await grantStatus(first.grantId)).status).toBe('pending');
  });

  it('ends when the thread closes and when the owner revokes it', async () => {
    await setup();
    const first = await approveThread();
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).toBe(200);
    expect(await ask(askFor(retries[0]!))).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(THREAD, 'thread-turn')).map(grant => grant.grantId)).not.toContain(first.grantId);

    const second = await ask({ ...askFor(retries[1]!), requestId: 'thread-turn-2' });
    expect((await decide(second.grantId, 'thread')).status).toBe(200);
    await archiveCorner(fixture.database, THREAD);
    expect(await grantStatus(second.grantId)).toEqual({ status: 'revoked', scope: 'thread' });
  });

  it('settles one pending card and lets the other pending ask reuse the thread row', async () => {
    await setup();
    const first = await ask({ target: 'node smoke.js', script: smoke });
    const other = await ask(askFor(retries[2]!));
    expect(other.messageId).toBe(first.messageId);
    expect((await decide(first.grantId, 'thread')).status).toBe(200);
    expect(await ask(askFor(retries[2]!))).toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
  });

  it('keeps thread approvals out of the general grant history, even in their own thread', async () => {
    await setup();
    const first = await approveThread();
    const history = async (roomId: string) => ((await (await fixture.daemonOperation('listAgentGrantRequests', { roomId })).json()) as {
      grants: Array<{ grantId: string; scope?: string }> }).grants;
    for (const roomId of [ROOM, THREAD, SIBLING])
      expect((await history(roomId)).map(grant => grant.grantId)).not.toContain(first.grantId);
    // The owner's revoke still reaches it.
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).toBe(200);
  });

  it('upgrades a database whose grant rows predate the scope column', async () => {
    await setup();
    const first = await approveThread();
    await fixture.database.query(`ALTER TABLE agent_grants DROP CONSTRAINT agent_grants_scope_check;
      DROP INDEX agent_grants_thread_scope_idx;
      ALTER TABLE agent_grants DROP COLUMN scope, DROP COLUMN machine_id;
      ALTER TABLE agent_connections DROP COLUMN machine_id, DROP COLUMN machine_name;`);
    const rows = async () => (await fixture.database.query<{ id: string; scope: string; machine_id: string | null }>(
      `SELECT id::text,scope,machine_id FROM agent_grants ORDER BY id`)).rows;
    await fixture.database.query(DATABASE_SCHEMA_AGENT_GRANT_SCOPE);
    const upgraded = await rows();
    expect(upgraded.length).toBeGreaterThan(0);
    expect(upgraded.find(row => row.id === first.grantId)).toEqual({ id: first.grantId, scope: 'exact', machine_id: null });
    expect(upgraded.every(row => row.scope === 'exact' && row.machine_id === null)).toBe(true);
    // Running it again is a no-op, and the constraint still refuses a thread row without a machine.
    await fixture.database.query(DATABASE_SCHEMA_AGENT_GRANT_SCOPE);
    await expect(fixture.database.query(`UPDATE agent_grants SET scope='thread' WHERE id::text=$1`, [first.grantId]))
      .rejects.toThrow('agent_grants_scope_check');
  });
});
