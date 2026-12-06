import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { archiveCorner } from '../corner-lifecycle.js';
import { insertCornerFacts } from '../test-support.js';
import { monolithFixture, HUMAN, AGENT, WORKSPACE, ROOM } from '../test-fixtures/test-support-monolith.js';

const THREAD = '44444444-4444-4444-8444-444444444401';
const SIBLING = '44444444-4444-4444-8444-444444444402';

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
      `UPDATE agents SET yolo_mode=false,machine_id='machine-a',machine_name='squire' WHERE agent_id=$1`, [AGENT]);
    await openThread(THREAD, 'appimage-smoke');
    await openThread(SIBLING, 'other-work');
  };
  const ask = async (fields: Record<string, unknown>, token?: string) => {
    const response = await fixture.daemonOperation('requestAgentGrant', {
      roomId: THREAD, requestId: 'thread-turn', reason: 'smoke test the AppImage', kind: 'command', ...fields,
    }, token);
    expect(response.status).toBe(200);
    return (await response.json()) as { grantId: string; status: string; auto: boolean; messageId?: string };
  };
  const turnGrants = async (roomId: string, requestId: string, token?: string) =>
    ((await (await fixture.daemonOperation('listTurnAgentGrants', { roomId, requestId }, token)).json()) as {
      grants: Array<{ grantId: string; scope?: string }>;
    }).grants;
  const cards = async () => (await fixture.database.query<{ count: number }>(
    `SELECT count(*)::int count FROM messages WHERE card_type='grant-request'`)).rows[0]!.count;
  const decide = (grantId: string, decision: string) =>
    fixture.operation('decideAgentGrant', { grantId, decision });
  const grantStatus = async (grantId: string) => (await fixture.database.query<{ status: string; scope: string }>(
    `SELECT status,scope FROM agent_grants WHERE id::text=$1`, [grantId])).rows[0]!;

  // The four AppImage cards: each retry changed the script, so exact approvals never matched.
  const smoke = script('smoke.py', 'print("launch")\n');
  const retries = [
    { target: 'python3 smoke.py --appimage dist/Beeline.AppImage', script: script('smoke.py', 'print("launch --no-sandbox")\n') },
    { target: 'python3 smoke2.py', script: script('smoke2.py', 'print("wait for window")\n') },
    { target: 'bash smoke.sh', script: script('smoke.sh', 'echo screenshot\n') },
  ];
  const approveThread = async () => {
    const first = await ask({ target: 'python3 smoke.py', script: smoke });
    expect(first).toMatchObject({ status: 'pending', auto: false });
    expect((await decide(first.grantId, 'thread')).status).toBe(200);
    return first;
  };

  it('Reproduction thread-grant-1: one "This thread" card covers later changed argv and changed scripts', async () => {
    await setup();
    const first = await ask({ target: 'python3 smoke.py', script: smoke });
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
    for (const retry of retries)
      expect(await ask(retry)).toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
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
    for (const fields of [{ target: 'python3 smoke.py', script: smoke }, retries[0]!]) {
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
    expect(await ask({ ...retries[0]!, requestId: source })).toMatchObject({ status: 'pending', auto: false });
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
    const again = await ask({ ...retries[0]!, requestId: 'reviewer-turn' }, token);
    expect(again.grantId).not.toBe(first.grantId);
    expect(again.auto).toBe(false);
    expect((await turnGrants(THREAD, 'reviewer-turn', token)).map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('an agent that moved to another machine loses the approval', async () => {
    await setup();
    const first = await approveThread();
    await fixture.database.query(`UPDATE agents SET machine_id='machine-b' WHERE agent_id=$1`, [AGENT]);
    expect(await ask(retries[0]!)).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(THREAD, 'thread-turn')).map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('is not offered or accepted without a machine ID, outside a thread, or for a non-command grant', async () => {
    await setup();
    await fixture.database.query(`UPDATE agents SET machine_id=NULL WHERE agent_id=$1`, [AGENT]);
    const noMachine = await ask({ target: 'python3 smoke.py', script: smoke });
    const card = (await fixture.database.query<{ card: { grants: Array<Record<string, unknown>> } }>(
      `SELECT card FROM messages WHERE card_type='grant-request' AND room_id=$1`, [THREAD])).rows[0]!.card;
    expect(card.grants[0]!.thread).toBeUndefined();
    const refusedMachine = await decide(noMachine.grantId, 'thread');
    expect(refusedMachine.status).not.toBe(200);
    expect(JSON.stringify(await refusedMachine.json())).toContain('needs the machine');
    expect((await grantStatus(noMachine.grantId)).status).toBe('pending');
    await fixture.database.query(`UPDATE agents SET machine_id='machine-a' WHERE agent_id=$1`, [AGENT]);
    const inChat = await ask({ target: 'python3 smoke.py', script: smoke, roomId: ROOM, requestId: 'chat-turn' });
    const refusedChat = await decide(inChat.grantId, 'thread');
    expect(refusedChat.status).not.toBe(200);
    expect(JSON.stringify(await refusedChat.json())).toContain('needs a request from a thread');
    const host = await ask({ kind: 'host', target: 'do@100.126.74.60' });
    const refusedHost = await decide(host.grantId, 'thread');
    expect(refusedHost.status).not.toBe(200);
    expect(JSON.stringify(await refusedHost.json())).toContain('covers commands only');
    expect((await grantStatus(host.grantId)).status).toBe('pending');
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
    const first = await ask({ target: 'python3 smoke.py', script: smoke });
    await archiveCorner(fixture.database, THREAD);
    const late = await decide(first.grantId, 'thread');
    expect(late.status).not.toBe(200);
    expect(JSON.stringify(await late.json())).toContain('thread is closed');
    expect((await grantStatus(first.grantId)).status).toBe('pending');
  });

  it('a decision racing the close never leaves a live approval', async () => {
    await setup();
    const first = await ask({ target: 'python3 smoke.py', script: smoke });
    const [decided] = await Promise.all([decide(first.grantId, 'thread'), archiveCorner(fixture.database, THREAD)]);
    const row = await grantStatus(first.grantId);
    if (decided.status === 200) expect(row).toEqual({ status: 'revoked', scope: 'thread' });
    else {
      expect(JSON.stringify(await decided.json())).toContain('thread is closed');
      expect(row.status).toBe('pending');
    }
  });

  it('ends when the thread closes and when the owner revokes it', async () => {
    await setup();
    const first = await approveThread();
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).toBe(200);
    expect(await ask(retries[0]!)).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(THREAD, 'thread-turn')).map(grant => grant.grantId)).not.toContain(first.grantId);

    const second = await ask({ target: 'python3 smoke2.py', script: retries[1]!.script, requestId: 'thread-turn-2' });
    expect((await decide(second.grantId, 'thread')).status).toBe(200);
    await archiveCorner(fixture.database, THREAD);
    expect(await grantStatus(second.grantId)).toEqual({ status: 'revoked', scope: 'thread' });
  });

  it('settles one pending card and lets the other pending ask reuse the thread row', async () => {
    await setup();
    const first = await ask({ target: 'python3 smoke.py', script: smoke });
    const other = await ask(retries[2]!);
    expect(other.messageId).toBe(first.messageId);
    expect((await decide(first.grantId, 'thread')).status).toBe(200);
    expect(await ask(retries[2]!)).toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
  });
});
