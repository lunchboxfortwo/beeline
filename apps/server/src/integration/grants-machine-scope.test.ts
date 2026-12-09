import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readGrantRequest } from '@beeline/api-contract/agent-grant-views';
import { GrantCommandRunner } from '../../../body/src/grant-runner.js';
import { createAgentCommand, type CommandRow } from '../agent-command.js';
import { createAgentSubscription } from '../agent-subscriptions.js';
import { GitHubOperations } from '../github-operations.js';
import type { GitHubAppClient, GitHubOAuthClient } from '../auth/github.js';
import { archiveCorner } from '../corner-lifecycle.js';
import { DATABASE_SCHEMA_AGENT_GRANT_SCOPE } from '../daemon/grant-lists.js';
import { MACHINE_AUTHORITY_CHAIN_LIMIT, revokeReplacedMachineGrants } from '../daemon/machine-grants.js';
import { recordSavedWakeCommand } from '../scheduled-command-authority.js';
import { AgentScheduleLoop } from '../agent-schedules.js';
import { insertCornerFacts } from '../test-support.js';
import { startQueuedTurn } from '../test-fixtures/queued-turn.test-support.js';
import { monolithFixture, HUMAN, AGENT, WORKSPACE, ROOM } from '../test-fixtures/test-support-monolith.js';

const THREAD = '44444444-4444-4444-8444-444444444411';
const OTHER_THREAD = '44444444-4444-4444-8444-444444444412';
// The helper's live machine socket: machine approvals trust only the paired machine it proved.
const CONN = { connectionId: 'connection-a', epoch: 1 };
const CONN_B = { connectionId: 'connection-b', epoch: 2 };
// The chat's own sandboxed policy where bwrap is installed (the body suite's hosts), else the thread policy.
const CHAT_POLICY = existsSync('/usr/bin/bwrap') ? { surface: 'room', bwrapPath: '/usr/bin/bwrap' } : { surface: 'corner' };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function script(path: string, contents: string) {
  return { path, contents, sha256: sha(contents), bytes: Buffer.byteLength(contents) };
}

type Card = { grants: Array<Record<string, unknown>> };

describe('monolith integration: Always on a command from the paired machine', () => {
  const fixture = monolithFixture();
  const db = () => fixture.database;

  const openThread = async (id: string, name: string) => {
    await db().query(`INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,$3,$4,$5)`,
      [id, WORKSPACE, ROOM, name, HUMAN]);
    await insertCornerFacts(db(), { cornerId: id, ownerAgentId: AGENT });
  };
  /** A helper socket that reports a machine and proves `key` (the socket suite signs a real challenge). */
  const connect = async (connection: typeof CONN, machineId: string, machineName: string, key = `key:${machineId}`) => {
    await db().query(
      `INSERT INTO agent_connections(agent_id,epoch,connection_id,instance_id) VALUES($1,$2,$3,'instance')
       ON CONFLICT(agent_id) DO UPDATE SET epoch=EXCLUDED.epoch,connection_id=EXCLUDED.connection_id,released_at=NULL,
         machine_id=NULL,machine_name=NULL,verified_machine_key=NULL`,
      [AGENT, connection.epoch, connection.connectionId]);
    expect((await fixture.daemonOperation('postAgentMachineReport', { machineId, machineName }, undefined, connection)).status).toBe(200);
    await db().query(`UPDATE agent_connections SET verified_machine_key=$2 WHERE agent_id=$1`, [AGENT, key]);
  };
  const pair = (machineId: string, key = `key:${machineId}`) => db().query(
    `UPDATE agents SET registered_machine_id=$2,registered_machine_key=$3 WHERE agent_id=$1`, [AGENT, machineId, key]);
  const setup = async () => {
    await db().query(`UPDATE agents SET yolo_mode=false,machine_id='machine-a',machine_name='otter-box' WHERE agent_id=$1`, [AGENT]);
    await pair('machine-a');
    await connect(CONN, 'machine-a', 'otter-box');
    await openThread(THREAD, 'sweep');
    await openThread(OTHER_THREAD, 'other-work');
  };
  const ask = async (fields: Record<string, unknown>, connection: typeof CONN | null = CONN) => {
    const response = await fixture.daemonOperation('requestAgentGrant', {
      roomId: ROOM, requestId: 'chat-turn', reason: 'sweep the release', kind: 'command', ...fields,
    }, undefined, connection ?? undefined);
    if (response.status !== 200) throw new Error(JSON.stringify(await response.json()));
    return (await response.json()) as { grantId: string; status: string; auto: boolean; messageId?: string };
  };
  const turnGrants = async (roomId: string, requestId: string, connection: typeof CONN = CONN) =>
    ((await (await fixture.daemonOperation('listTurnAgentGrants', { roomId, requestId }, undefined, connection)).json()) as {
      grants: Array<{ grantId: string; scope?: string }>;
    }).grants;
  const cards = async () => (await db().query<{ count: number }>(
    `SELECT count(*)::int count FROM messages WHERE card_type='grant-request'`)).rows[0]!.count;
  const cardEntry = async (grantId: string) => (await db().query<{ card: Card }>(
    `SELECT card FROM messages WHERE card_type='grant-request' AND card->'grants' @> $1::jsonb
     ORDER BY created_at DESC LIMIT 1`, [JSON.stringify([{ grantId }])])).rows[0]!.card.grants.find(entry => entry.grantId === grantId)!;
  const decide = (grantId: string, decision: string, token?: string) =>
    fixture.operation('decideAgentGrant', { grantId, decision }, token);
  const row = async (grantId: string) => (await db().query<{ status: string; scope: string; expires_at: Date | null }>(
    `SELECT status,scope,expires_at FROM agent_grants WHERE id::text=$1`, [grantId])).rows[0]!;
  const activeMachineRows = async () => (await db().query<{ id: string }>(
    `SELECT id::text FROM agent_grants WHERE scope='machine' AND status='approved' AND superseded_at IS NULL`)).rows.map(entry => entry.id);

  const sweep = script('sweep.js', 'console.log("sweep v1")\n');
  const edits = [
    { target: 'node sweep.js --all', argv: ['node', 'sweep.js', '--all'], script: script('sweep.js', 'console.log("sweep v2")\n') },
    { target: 'node sweep-report.js', argv: ['node', 'sweep-report.js'], script: script('sweep-report.js', 'console.log("report")\n') },
  ];
  const approveMachine = async () => {
    const first = await ask({ target: 'node sweep.js', script: sweep, ttlSeconds: 600 });
    expect(first).toMatchObject({ status: 'pending', auto: false });
    const decided = await decide(first.grantId, 'always');
    expect(decided.status, JSON.stringify(await decided.clone().json())).toBe(200);
    return first;
  };
  const memberMessage = async (roomId: string, login: string) => {
    const memberId = sha(`github:${login}`);
    await fixture.phoneToken(login);
    await fixture.operation('addWorkspaceMember', { workspaceId: WORKSPACE, memberId, role: 'member' });
    await fixture.operation('addRoomMember', { roomId: ROOM, memberId });
    const source = sha(`${login}-ask`);
    await db().query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@bee run the sweep')`, [source, roomId, memberId]);
    return source;
  };

  it('Reproduction crayon-8dec: one Always covers edited scripts and new commands in every chat and thread', async () => {
    await setup();
    const first = await ask({ target: 'node sweep.js', script: sweep, ttlSeconds: 600 });
    // The card names the proven machine and carries no retired offer.
    const pending = await cardEntry(first.grantId);
    // The card names the proven machine and says Always covers any command there.
    expect(pending).toMatchObject({ machine: 'otter-box', status: 'pending', alwaysCoversMachine: true });
    expect(pending).not.toHaveProperty('allowOnMachine');
    expect(pending).not.toHaveProperty('thread');
    expect((await decide(first.grantId, 'always')).status).toBe(200);
    // Until revoked: the request's TTL is cleared.
    expect(await row(first.grantId)).toEqual({ status: 'approved', scope: 'machine', expires_at: null });
    // The card settles as Always, as before.
    const settled = await cardEntry(first.grantId);
    expect(settled).toMatchObject({ status: 'approved' });
    expect(settled).not.toHaveProperty('scope');
    expect(await cards()).toBe(1);
    // The daemon's runner asks the same service, over the same connection, before each run.
    const cwd = await mkdtemp(join(tmpdir(), 'machine-grant-replay-'));
    try {
      const runner = new GrantCommandRunner({
        agentId: AGENT,
        env: { PATH: process.env.PATH, HOME: cwd },
        api: { execute: async (operation: string, input: unknown) =>
          (await fixture.daemonOperation(operation, input, undefined, CONN)).json() } as never,
      });
      for (const [roomId, requestId] of [[OTHER_THREAD, 'other-thread-turn'], [THREAD, 'thread-turn'], [ROOM, 'later-chat-turn']] as const) {
        runner.register(roomId, {
          workspaceId: WORKSPACE, cwd, turn: () => ({ requestId }), writePolicy: () => roomId === ROOM ? CHAT_POLICY : { surface: 'corner' },
        } as never);
        for (const edit of edits) {
          expect(await ask({ target: edit.target, script: edit.script, roomId, requestId }))
            .toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
          await writeFile(join(cwd, edit.script.path), edit.script.contents);
          const ran = await runner.run({ roomId, argv: edit.argv });
          expect([ran.exitCode, ran.output.trim()]).toEqual([0, edit.script.contents.match(/"(.*)"/)![1]]);
        }
        // A brand-new command the agent never asked for runs too.
        const fresh = await runner.run({ roomId, argv: ['node', '-e', 'console.log("new")'] });
        expect([fresh.exitCode, fresh.output.trim()]).toEqual([0, 'new']);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    expect(await cards()).toBe(1);
    // The owner's approvals view shows scope, machine and requester, and its Revoke ends it.
    const { agent: detail } = await (await fixture.operation('readAgentProfile', { workspaceId: WORKSPACE, agentId: AGENT })).json() as { agent: {
      grants: Array<{ grantId: string; scope?: string; machine?: string; status: string; requestedBy: { pubkey: string } }>;
    } };
    expect(detail.grants.find(grant => grant.grantId === first.grantId))
      .toMatchObject({ scope: 'machine', machine: 'otter-box', status: 'approved', requestedBy: { pubkey: HUMAN } });
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).toBe(200);
    expect(await ask({ ...edits[0]!, requestId: 'after-revoke' })).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(ROOM, 'after-revoke')).map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('another requester\'s Always covers that person\'s own later commands, and neither approval covers the other', async () => {
    await setup();
    const first = await approveMachine();
    const source = await memberMessage(ROOM, 'machine-member');
    const foreign = await ask({ ...edits[0]!, requestId: source });
    expect(foreign).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(ROOM, source)).map(grant => grant.grantId)).not.toContain(first.grantId);
    // The owner answers the member's card with Always.
    expect((await decide(foreign.grantId, 'always')).status).toBe(200);
    expect(await row(foreign.grantId)).toMatchObject({ status: 'approved', scope: 'machine' });
    // The member's edited script and a new script now run with no card.
    const memberTurn = sha('machine-member-later');
    await db().query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@bee run the report')`,
      [memberTurn, OTHER_THREAD, sha('github:machine-member')]);
    expect(await ask({ ...edits[1]!, roomId: OTHER_THREAD, requestId: memberTurn }))
      .toMatchObject({ grantId: foreign.grantId, status: 'approved', auto: true });
    const memberListed = (await turnGrants(OTHER_THREAD, memberTurn)).map(grant => grant.grantId);
    expect(memberListed).toContain(foreign.grantId);
    expect(memberListed).not.toContain(first.grantId);
    expect((await turnGrants(ROOM, 'chat-turn')).map(grant => grant.grantId)).not.toContain(foreign.grantId);
  });

  it.each(['machine', 'thread'])('reads an older phone\'s "%s" choice as Always', async (legacy) => {
    await setup();
    const first = await ask({ target: 'node sweep.js', script: sweep });
    expect((await decide(first.grantId, legacy)).status).toBe(200);
    expect(await row(first.grantId)).toMatchObject({ status: 'approved', scope: 'machine' });
    expect(await ask({ ...edits[1]!, requestId: 'after-legacy' })).toMatchObject({ grantId: first.grantId, auto: true });
  });

  /** A wake turn whose command inherits `parent`, as schedules and GitHub subscriptions do. */
  const wake = async (requestId: string, reason: 'schedule' | 'subscribed_event' | 'agent_tag', parent: CommandRow | undefined, author: string) => {
    const source = sha(`${requestId}-tick`);
    await db().query(`INSERT INTO messages(id,room_id,author_id,text,presentation) VALUES($1,$2,$3,'wake','activity')`,
      [source, ROOM, author]);
    await db().transaction(async (tx) => {
      const command = await createAgentCommand(tx, { roomId: ROOM, agentId: AGENT, sourceMessageId: source, id: requestId, reason,
        ...(parent ? { parent, retainDepth: true, inheritPrivatePayload: false } : {}) });
      // Queueing records the saved command the definition was verified against, as schedules and subscriptions do.
      if (reason !== 'agent_tag') await recordSavedWakeCommand(tx, command, parent);
      await startQueuedTurn(tx, ROOM, AGENT, command!.id);
    });
  };
  const savedCommand = async (requestId: string) => (await db().query<CommandRow>(
    `SELECT * FROM agent_commands WHERE agent_id=$1 AND turn_request_id=$2`, [AGENT, requestId])).rows[0]!;

  it.each(['schedule', 'subscribed_event'] as const)('a %s wake rides it only when the saved command is the owner\'s', async (reason) => {
    await setup();
    const first = await approveMachine();
    // Owner-backed: the saved command is the owner's own chat message.
    await wake(`${reason}-owner`, reason, await savedCommand('chat-turn'), AGENT);
    expect(await ask({ ...edits[0]!, requestId: `${reason}-owner` })).toMatchObject({ grantId: first.grantId, auto: true });
    expect((await turnGrants(ROOM, `${reason}-owner`)).map(grant => grant.grantId)).toContain(first.grantId);
    // Foreign-backed: another person's saved command.
    const source = await memberMessage(ROOM, `${reason}-member`);
    await ask({ ...edits[1]!, requestId: source });
    await wake(`${reason}-foreign`, reason, await savedCommand(source), AGENT);
    expect(await ask({ ...edits[0]!, requestId: `${reason}-foreign` })).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(ROOM, `${reason}-foreign`)).map(grant => grant.grantId)).not.toContain(first.grantId);
    // Unbacked: no saved command; the wake's own message is not the owner's request.
    await wake(`${reason}-unbacked`, reason, undefined, AGENT);
    expect((await turnGrants(ROOM, `${reason}-unbacked`)).map(grant => grant.grantId)).not.toContain(first.grantId);
  });

  it('a final one-shot schedule run keeps the owner\'s approval after its definition is deleted', async () => {
    await setup();
    const first = await approveMachine();
    const scheduleId = randomUUID();
    await db().query(`INSERT INTO agent_schedules(id,workspace_id,room_id,agent_id,creator_id,owner_id,cadence,message,max_runs,next_run_at,requester_command_id)
      VALUES($1,$2,$3,$4,$5,$5,'{"kind":"interval","everyMinutes":1}','Run the sweep',1,now()-interval '1 second',$6)`,
      [scheduleId, WORKSPACE, ROOM, AGENT, HUMAN, (await savedCommand('chat-turn')).id]);
    await db().query(`UPDATE agent_commands SET state='complete' WHERE agent_id=$1 AND state<>'complete'`, [AGENT]);
    await db().query('DELETE FROM agent_turns WHERE room_id=$1', [ROOM]);
    expect(await new AgentScheduleLoop(db()).runOnce()).toBe(1);
    expect((await db().query(`SELECT 1 FROM agent_schedules WHERE id=$1`, [scheduleId])).rowCount).toBe(0);
    const wake = (await db().query<CommandRow>(`SELECT * FROM agent_commands WHERE agent_id=$1 AND reason='schedule'`, [AGENT])).rows[0]!;
    await db().transaction(tx => startQueuedTurn(tx, ROOM, AGENT, wake.id));
    expect((await turnGrants(ROOM, wake.turn_request_id)).map(grant => grant.grantId)).toContain(first.grantId);
  });

  it('withholds the approval when a turn\'s continuation chain is longer than the limit', async () => {
    await setup();
    const first = await approveMachine();
    const extend = async (from: string, links: number, prefix: string) => {
      let previous = (await savedCommand(from)).id;
      for (let link = 1; link <= links; link++) {
        const id = `${prefix}-${link}`;
        await db().query(`INSERT INTO agent_commands SELECT (jsonb_populate_record(NULL::agent_commands, to_jsonb(c) || jsonb_build_object(
            'id',$2::text,'parent_command_id',$3::text,'turn_request_id',$2::text,'state','complete'))).* FROM agent_commands c WHERE c.id=$1`,
          [previous, id, previous]);
        previous = id;
      }
      await db().query(`UPDATE agent_commands SET state='pending' WHERE id=$1`, [previous]);
      await db().query('DELETE FROM agent_turns WHERE room_id=$1', [ROOM]);
      await db().transaction(tx => startQueuedTurn(tx, ROOM, AGENT, previous));
      return (await turnGrants(ROOM, previous)).map(grant => grant.grantId);
    };
    // A short continuation of the owner's turn still rides it; one past the limit cannot be traced, so it does not.
    expect(await extend('chat-turn', 3, 'short')).toContain(first.grantId);
    expect(await extend('chat-turn', MACHINE_AUTHORITY_CHAIN_LIMIT + 1, 'long')).not.toContain(first.grantId);
  });

  it('a GitHub subscription in an owner-opened thread rides it only on its own saved owner command', async () => {
    await setup();
    const first = await approveMachine();
    // The owner opens the thread, so a wake with no saved command would otherwise inherit that opening order.
    const opener = sha('owner-opening');
    await db().query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@bee sweep the release')`, [opener, THREAD, HUMAN]);
    await db().transaction(async (tx) => {
      const opening = await createAgentCommand(tx, { roomId: THREAD, agentId: AGENT, sourceMessageId: opener, id: 'thread-opening',
        reason: 'corner_objective' });
      await tx.query(`UPDATE agent_commands SET state='complete' WHERE id=$1`, [opening!.id]);
    });
    await db().query(`INSERT INTO github_installations(installation_id,owner_id,account_login,account_type,status)
      VALUES(77,$1,'owner','User','active') ON CONFLICT DO NOTHING`, [HUMAN]);
    await db().query(`INSERT INTO github_repositories(repository_id,installation_id,full_name,default_branch)
      VALUES(101,77,'owner/repo','main') ON CONFLICT DO NOTHING`);
    // Owner-backed: the owner's own turn in the thread saved it.
    await ask({ ...edits[1]!, roomId: THREAD, requestId: 'owner-thread-turn' });
    // Foreign-backed: another member's turn in the thread saved it.
    const foreign = await memberMessage(THREAD, 'subscription-member');
    await ask({ ...edits[1]!, roomId: THREAD, requestId: foreign });
    const subscribe = (event: string, requestId?: string) => createAgentSubscription(db(), AGENT, {
      title: 'Watch events', when: 'On event received', prompt: 'Handle the event.', roomId: THREAD, source: 'repository', event,
      repository: 'owner/repo', ...(requestId ? { requestId } : {}) });
    await subscribe('star.created', 'owner-thread-turn');
    await subscribe('issue.opened', foreign);
    await subscribe('release.published');
    const operations = new GitHubOperations(db(), {} as GitHubOAuthClient, {} as GitHubAppClient, 'secret');
    const fire = async (event: string, action: string, extra: Record<string, unknown>) => {
      await operations.processWebhook(event, { installation: { id: 77 }, action, repository: { full_name: 'owner/repo' },
        sender: { login: 'outside' }, ...extra }, `${event}-delivery`);
      const wake = (await db().query<{ id: string; turn_request_id: string }>(
        `SELECT command.id,command.turn_request_id FROM agent_commands command JOIN messages source ON source.id=command.source_message_id
         WHERE command.room_id=$1 AND command.reason='subscribed_event' AND source.system_event->'payload'->>'event'=$2`,
        [THREAD, `${event === 'issues' ? 'issue' : event}.${action}`])).rows[0]!;
      await db().query(`UPDATE agent_commands SET state='complete' WHERE room_id=$1 AND agent_id=$2 AND id<>$3 AND state<>'complete'`,
        [THREAD, AGENT, wake.id]);
      await db().query('DELETE FROM agent_turns WHERE room_id=$1', [THREAD]);
      await db().transaction(tx => startQueuedTurn(tx, THREAD, AGENT, wake.id));
      return (await turnGrants(THREAD, wake.turn_request_id)).map(grant => grant.grantId);
    };
    expect(await fire('star', 'created', {})).toContain(first.grantId);
    expect(await fire('issues', 'opened', { issue: { number: 7, title: 'Bug', html_url: 'https://github.com/owner/repo/issues/7' } }))
      .not.toContain(first.grantId);
    expect(await fire('release', 'published', { release: { tag_name: 'v1', name: 'v1', html_url: 'https://github.com/owner/repo/releases/v1' } }))
      .not.toContain(first.grantId);
  });

  it('an agent-only origin gets no match, even from an agent the same person owns', async () => {
    await setup();
    const first = await approveMachine();
    // Another agent of the owner's starts work on its own; its root resolves to the owner but no person asked.
    const sibling = 'e'.repeat(64);
    await db().query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'agent','Sibling','sibling')`, [sibling]);
    await db().query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)`, [sibling, HUMAN]);
    await db().query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`,
      [WORKSPACE, sibling, ROOM]);
    await wake('agent-order', 'agent_tag', undefined, sibling);
    const asked = await ask({ ...edits[0]!, requestId: 'agent-order' });
    expect(asked).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(ROOM, 'agent-order')).map(grant => grant.grantId)).not.toContain(first.grantId);
    // No person asked, so Always approves only this exact command, and that turn can run it.
    expect(await cardEntry(asked.grantId)).not.toHaveProperty('alwaysCoversMachine');
    // A card asked before this change recorded the machine on every proven ask.
    await db().query(`UPDATE agent_grants SET machine_id='machine-a',machine_key='key:machine-a' WHERE id::text=$1`, [asked.grantId]);
    expect((await decide(asked.grantId, 'always')).status).toBe(200);
    expect(await row(asked.grantId)).toMatchObject({ status: 'approved', scope: 'exact' });
    expect((await turnGrants(ROOM, 'agent-order')).map(grant => grant.grantId)).toContain(asked.grantId);
    expect(await ask({ ...edits[0]!, requestId: 'agent-order' })).toMatchObject({ grantId: asked.grantId, auto: true });
    expect(await ask({ ...edits[1]!, requestId: 'agent-order' })).toMatchObject({ status: 'pending', auto: false });
    // The real runner runs the approved command for that turn.
    const cwd = await mkdtemp(join(tmpdir(), 'agent-order-replay-'));
    try {
      const runner = new GrantCommandRunner({
        agentId: AGENT,
        env: { PATH: process.env.PATH, HOME: cwd },
        api: { execute: async (operation: string, input: unknown) =>
          (await fixture.daemonOperation(operation, input, undefined, CONN)).json() } as never,
      });
      runner.register(ROOM, { workspaceId: WORKSPACE, cwd, turn: () => ({ requestId: 'agent-order' }), writePolicy: () => CHAT_POLICY } as never);
      await writeFile(join(cwd, edits[0]!.script.path), edits[0]!.script.contents);
      const ran = await runner.run({ roomId: ROOM, argv: edits[0]!.argv });
      expect([ran.exitCode, ran.output.trim()]).toEqual([0, 'sweep v2']);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('honours the old server\'s "Allow on <machine>" verdict on a card asked before this change', async () => {
    await setup();
    const first = await ask({ target: 'node sweep.js', script: sweep });
    const card = (await db().query<{ id: string; card: Card }>(
      `SELECT id,card FROM messages WHERE card_type='grant-request' AND card->'grants' @> $1::jsonb`,
      [JSON.stringify([{ grantId: first.grantId }])])).rows[0]!;
    await db().query(`UPDATE messages SET card=$2::jsonb WHERE id=$1`, [card.id, JSON.stringify({ ...card.card,
      grants: card.card.grants.map(({ alwaysCoversMachine: _drop, ...entry }) => ({ ...entry, allowOnMachine: true })) })]);
    // The phone's reader turns that verdict into the current disclosure, so the card says what Always covers.
    const room = await (await fixture.request(`/v1/phone/rooms/${ROOM}`)).json() as { messages: Array<{ grantRequest?: unknown }> };
    expect(room.messages.flatMap(message => readGrantRequest(message.grantRequest)?.grants ?? [])
      .find(grant => grant.grantId === first.grantId)).toMatchObject({ alwaysCoversMachine: true });
    expect((await decide(first.grantId, 'machine')).status).toBe(200);
    expect(await row(first.grantId)).toMatchObject({ status: 'approved', scope: 'machine' });
  });

  const otherWorkspace = async () => {
    const workspace = randomUUID(), room = randomUUID();
    await db().query(`INSERT INTO workspaces(id,name) VALUES($1,'Other')`, [workspace]);
    await db().query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'Elsewhere')`, [room, workspace]);
    await db().query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$2,'owner'),($1,NULL,$3,'member'),($1,$4,$2,'owner'),($1,$4,$3,'member')`, [workspace, HUMAN, AGENT, room]);
    const source = sha(`ask-in-${room}`);
    await db().query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'@bee run the sweep')`, [source, room, HUMAN]);
    return { workspace, room, source };
  };

  it('an Always approved in one workspace covers the same requester in another workspace on the same machine', async () => {
    await setup();
    const first = await approveMachine();
    const other = await otherWorkspace();
    // The same exact command, then an edited script, from the same requester in workspace B: no new card.
    expect(await ask({ target: 'node sweep.js', script: sweep, roomId: other.room, requestId: other.source }))
      .toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
    expect(await ask({ ...edits[0]!, roomId: other.room, requestId: other.source }))
      .toMatchObject({ grantId: first.grantId, status: 'approved', auto: true });
    // The runner, which checks the grant's workspace against the chat's, runs it there.
    const cwd = await mkdtemp(join(tmpdir(), 'other-workspace-'));
    try {
      const runner = new GrantCommandRunner({
        agentId: AGENT,
        env: { PATH: process.env.PATH, HOME: cwd },
        api: { execute: async (operation: string, input: unknown) =>
          (await fixture.daemonOperation(operation, input, undefined, CONN)).json() } as never,
      });
      runner.register(other.room, { workspaceId: other.workspace, cwd, turn: () => ({ requestId: other.source }), writePolicy: () => CHAT_POLICY } as never);
      await writeFile(join(cwd, 'sweep.js'), sweep.contents);
      const ran = await runner.run({ roomId: other.room, argv: ['node', 'sweep.js'] });
      expect([ran.exitCode, ran.output.trim()]).toEqual([0, 'sweep v1']);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    expect(await cards()).toBe(1);
  });

  /** A machine approval saved by "Allow on <machine>" before Always reached every workspace, with its settled card. */
  const legacyMachineApproval = async (workspaceId: string, roomId: string) => {
    const id = randomUUID();
    await db().query(`INSERT INTO agent_grants(id,agent_id,workspace_id,kind,target,reason,requested_by,room_id,status,decided_by,decided_at,
        scope,machine_id,machine_key,machine_name)
      VALUES($1,$2,$3,'command','node other.js','older',$4,$5,'approved',$4,now(),'machine','machine-a','key:machine-a','otter-box')`,
      [id, AGENT, workspaceId, HUMAN, roomId]);
    await db().query(`INSERT INTO messages(id,room_id,author_id,text,card_type,card) VALUES($1,$2,$3,'',
        'grant-request',$4::jsonb)`, [sha(`legacy-card-${id}`), roomId, AGENT,
      JSON.stringify({ grants: [{ grantId: id, kind: 'command', target: 'node other.js', status: 'approved', allowOnMachine: true }] })]);
    return id;
  };
  const machineProfile = async (workspaceId: string) => ((await (await fixture.operation('readAgentProfile', { workspaceId, agentId: AGENT })).json()) as {
    agent: { grants: Array<{ grantId: string; scope?: string; status: string }> } }).agent.grants
    .filter(grant => grant.scope === 'machine' && grant.status === 'approved').map(grant => grant.grantId);

  it('keeps a saved "Allow on <machine>" approval in its own workspace until a new Always', async () => {
    await setup();
    const older = await legacyMachineApproval(WORKSPACE, ROOM);
    const other = await otherWorkspace();
    // Its own workspace: an edited script still runs with no card.
    expect(await ask({ ...edits[0]!, requestId: 'chat-turn' })).toMatchObject({ grantId: older, status: 'approved', auto: true });
    // A second workspace: a card, and that workspace's profile does not list it.
    const elsewhere = await ask({ ...edits[0]!, roomId: other.room, requestId: other.source });
    expect(elsewhere).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(other.room, other.source)).map(grant => grant.grantId)).not.toContain(older);
    expect(await machineProfile(other.workspace)).toEqual([]);
    // Always there replaces it with one approval that reaches both workspaces.
    expect((await decide(elsewhere.grantId, 'always')).status).toBe(200);
    expect(await activeMachineRows()).toEqual([elsewhere.grantId]);
    expect(await ask({ ...edits[1]!, requestId: 'chat-turn' })).toMatchObject({ grantId: elsewhere.grantId, auto: true });
    expect(await machineProfile(WORKSPACE)).toEqual([elsewhere.grantId]);
  });

  it('one Revoke, from any workspace\'s profile, ends every machine row for that agent, requester and machine', async () => {
    await setup();
    const first = await approveMachine();
    const other = await otherWorkspace();
    // An approval saved in workspace B under the old one-workspace rule, for the same tuple.
    const older = await legacyMachineApproval(other.workspace, other.room);
    // Workspace B's profile shows one control for both, and it is the approval that reaches every workspace.
    expect(await machineProfile(other.workspace)).toEqual([first.grantId]);
    expect(await machineProfile(WORKSPACE)).toEqual([first.grantId]);
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).toBe(200);
    expect(await activeMachineRows()).toEqual([]);
    expect((await row(older)).status).toBe('revoked');
    expect(await machineProfile(other.workspace)).toEqual([]);
    expect(await ask({ ...edits[0]!, roomId: other.room, requestId: other.source })).toMatchObject({ status: 'pending', auto: false });
  });

  it('shows each workspace its own saved approval of a machine, and one Revoke ends them all', async () => {
    await setup();
    const other = await otherWorkspace();
    const here = await legacyMachineApproval(WORKSPACE, ROOM);
    const there = await legacyMachineApproval(other.workspace, other.room);
    expect(await machineProfile(WORKSPACE)).toEqual([here]);
    expect(await machineProfile(other.workspace)).toEqual([there]);
    expect((await fixture.operation('revokeAgentGrant', { grantId: here })).status).toBe(200);
    expect(await activeMachineRows()).toEqual([]);
    expect(await machineProfile(other.workspace)).toEqual([]);
  });

  it('a Revoke from a stale profile leaves a newer approval in place', async () => {
    await setup();
    const first = await approveMachine();
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).toBe(200);
    const again = await ask({ ...edits[0]!, requestId: 'after-revoke' });
    expect((await decide(again.grantId, 'always')).status).toBe(200);
    // The stale profile still shows the first approval's Revoke.
    expect((await fixture.operation('revokeAgentGrant', { grantId: first.grantId })).status).not.toBe(200);
    expect(await activeMachineRows()).toEqual([again.grantId]);
    expect(await ask({ ...edits[1]!, requestId: 'covered' })).toMatchObject({ grantId: again.grantId, auto: true });
  });

  it('reaches the machine when the proven machine reported no display name', async () => {
    await setup();
    // Another connection's last report named the agent's machine; this proven connection named none.
    await db().query(`UPDATE agent_connections SET machine_name=NULL WHERE agent_id=$1`, [AGENT]);
    const first = await ask({ target: 'node sweep.js', script: sweep });
    const entry = await cardEntry(first.grantId);
    expect(entry).toMatchObject({ alwaysCoversMachine: true });
    expect(entry).not.toHaveProperty('machine');
    expect((await decide(first.grantId, 'always')).status).toBe(200);
    expect(await row(first.grantId)).toMatchObject({ status: 'approved', scope: 'machine' });
    // A later, different script on the same proven machine runs with no new card.
    const cwd = await mkdtemp(join(tmpdir(), 'unnamed-machine-'));
    try {
      const runner = new GrantCommandRunner({
        agentId: AGENT,
        env: { PATH: process.env.PATH, HOME: cwd },
        api: { execute: async (operation: string, input: unknown) =>
          (await fixture.daemonOperation(operation, input, undefined, CONN)).json() } as never,
      });
      runner.register(ROOM, { workspaceId: WORKSPACE, cwd, turn: () => ({ requestId: 'chat-turn' }), writePolicy: () => CHAT_POLICY } as never);
      expect(await ask({ ...edits[1]! })).toMatchObject({ grantId: first.grantId, auto: true });
      await writeFile(join(cwd, edits[1]!.script.path), edits[1]!.script.contents);
      const ran = await runner.run({ roomId: ROOM, argv: edits[1]!.argv });
      expect([ran.exitCode, ran.output.trim()]).toEqual([0, 'report']);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
    expect(await cards()).toBe(1);
  });

  it('stops reusing a person\'s standing approval of a secret or credential file saved before this change', async () => {
    await setup();
    const saved = async (kind: string, target: string) => {
      const id = randomUUID();
      await db().query(`INSERT INTO agent_grants(id,agent_id,workspace_id,kind,target,reason,requested_by,room_id,status,decided_by,decided_at)
        VALUES($1,$2,$3,$4,$5,'saved before',$6,$7,'approved',$6,now())`, [id, AGENT, WORKSPACE, kind, target, HUMAN, ROOM]);
      return id;
    };
    const credential = await saved('command', 'cat /home/other/.env');
    const secret = await saved('secret', 'FLY_TOKEN');
    const plain = await saved('command', 'npm test');
    const listed = (await turnGrants(ROOM, 'chat-turn')).map(grant => grant.grantId);
    expect(listed).not.toContain(credential);
    expect(listed).not.toContain(secret);
    expect(listed).toContain(plain);
    const again = await ask({ target: 'cat /home/other/.env', requestId: 'chat-turn' });
    expect(again).toMatchObject({ status: 'pending', auto: false });
    expect(again.grantId).not.toBe(credential);
  });

  it('binds to the paired machine ID and key: reconnects keep it, a new ID or a new key end it', async () => {
    await setup();
    const first = await approveMachine();
    // A reconnect on the same machine and key keeps it.
    await connect(CONN_B, 'machine-a', 'otter-box');
    expect(await ask({ ...edits[0]!, requestId: 'reconnected' }, CONN_B)).toMatchObject({ grantId: first.grantId, auto: true });
    // A different machine reusing the same name does not ride it.
    await pair('machine-b');
    await connect(CONN, 'machine-b', 'otter-box');
    expect(await ask({ ...edits[0]!, requestId: 'same-name' })).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(ROOM, 'same-name')).map(grant => grant.grantId)).not.toContain(first.grantId);
    // The same machine ID re-paired with a new key does not ride it, and pairing revokes it.
    await pair('machine-a', 'key:replaced');
    await connect(CONN_B, 'machine-a', 'otter-box', 'key:replaced');
    expect(await ask({ ...edits[0]!, requestId: 'new-key' }, CONN_B)).toMatchObject({ status: 'pending', auto: false });
    expect((await turnGrants(ROOM, 'new-key', CONN_B)).map(grant => grant.grantId)).not.toContain(first.grantId);
    await revokeReplacedMachineGrants(db(), AGENT);
    expect((await row(first.grantId)).status).toBe('revoked');
  });

  it('names each machine from its own connection and keeps one machine\'s approval off another', async () => {
    await setup();
    const first = await approveMachine();
    expect(await cardEntry(first.grantId)).toMatchObject({ machine: 'otter-box', status: 'approved' });
    // The agent moves to a second machine with its own ID, key and name.
    await pair('machine-c');
    await connect(CONN_B, 'machine-c', 'birch-desk');
    const second = await ask({ ...edits[0]!, requestId: 'second-machine' }, CONN_B);
    expect(second).toMatchObject({ status: 'pending', auto: false });
    expect(await cardEntry(second.grantId)).toMatchObject({ machine: 'birch-desk' });
    expect((await decide(second.grantId, 'always')).status).toBe(200);
    const bound = (await db().query<{ id: string; machine_id: string; machine_key: string; machine_name: string }>(
      `SELECT id::text,machine_id,machine_key,machine_name FROM agent_grants WHERE scope='machine' ORDER BY created_at`)).rows;
    expect(bound).toEqual([
      { id: first.grantId, machine_id: 'machine-a', machine_key: 'key:machine-a', machine_name: 'otter-box' },
      { id: second.grantId, machine_id: 'machine-c', machine_key: 'key:machine-c', machine_name: 'birch-desk' },
    ]);
    // Only the second machine's approval reaches a turn on that machine.
    const listed = (await turnGrants(ROOM, 'second-machine', CONN_B)).map(grant => grant.grantId);
    expect(listed).toContain(second.grantId);
    expect(listed).not.toContain(first.grantId);
  });

  it('approves only the exact command without a proven machine, or after the key is replaced', async () => {
    await setup();
    // A connection that did not prove the paired key.
    await connect(CONN, 'machine-a', 'otter-box', 'key:wrong');
    const unproven = await ask({ target: 'node sweep.js', script: sweep, requestId: 'unproven' });
    expect((await decide(unproven.grantId, 'always')).status).toBe(200);
    expect(await row(unproven.grantId)).toMatchObject({ status: 'approved', scope: 'exact' });
    // Asked from the proven machine, then the machine is re-paired with a new key before the tap.
    await connect(CONN, 'machine-a', 'otter-box');
    const asked = await ask({ ...edits[1]!, requestId: 'asked' });
    await pair('machine-a', 'key:replaced');
    expect((await decide(asked.grantId, 'always')).status).toBe(200);
    expect(await row(asked.grantId)).toMatchObject({ status: 'approved', scope: 'exact' });
    expect(await activeMachineRows()).toEqual([]);
  });

  it('two taps leave one approval, one revoke ends it, and a fresh command shows a card', async () => {
    await setup();
    const first = await ask({ target: 'node sweep.js', script: sweep });
    const second = await ask({ ...edits[1]!, requestId: 'second-turn' });
    expect(second.grantId).not.toBe(first.grantId);
    const [a, b] = await Promise.all([decide(first.grantId, 'always'), decide(second.grantId, 'always')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const active = await activeMachineRows();
    expect(active).toHaveLength(1);
    expect((await fixture.operation('revokeAgentGrant', { grantId: active[0]! })).status).toBe(200);
    expect(await activeMachineRows()).toEqual([]);
    expect(await ask({ ...edits[0]!, requestId: 'fresh' })).toMatchObject({ status: 'pending', auto: false });
  });

  it('keeps the first approval active across a later tap, so Revoke from a profile loaded between them ends it', async () => {
    await setup();
    const first = await ask({ target: 'node sweep.js', script: sweep });
    const second = await ask({ ...edits[1]!, requestId: 'second-turn' });
    expect((await decide(first.grantId, 'always')).status).toBe(200);
    const profile = async () => ((await (await fixture.operation('readAgentProfile', { workspaceId: WORKSPACE, agentId: AGENT })).json()) as {
      agent: { grants: Array<{ grantId: string; scope?: string; status: string }> } }).agent.grants
      .filter(grant => grant.scope === 'machine' && grant.status === 'approved').map(grant => grant.grantId);
    const between = await profile();
    expect(between).toEqual([first.grantId]);
    expect((await decide(second.grantId, 'always')).status).toBe(200);
    // Both cards read as allowed; the first row stays the one active approval and the only one listed.
    expect(await cardEntry(second.grantId)).toMatchObject({ status: 'approved' });
    expect(await activeMachineRows()).toEqual([first.grantId]);
    expect(await profile()).toEqual([first.grantId]);
    expect(await ask({ ...edits[0]!, requestId: 'covered' })).toMatchObject({ grantId: first.grantId, auto: true });
    expect((await fixture.operation('revokeAgentGrant', { grantId: between[0]! })).status).toBe(200);
    expect(await activeMachineRows()).toEqual([]);
    expect((await turnGrants(ROOM, 'chat-turn')).filter(grant => grant.scope === 'machine')).toEqual([]);
    expect(await ask({ ...edits[0]!, requestId: 'fresh' })).toMatchObject({ status: 'pending', auto: false });
  });

  it('never covers a secret or a credential file; Always on one covers that ask only', async () => {
    await setup();
    const first = await approveMachine();
    for (const target of ['fly deploy --with FLY_TOKEN', 'cat /home/other/.env']) {
      const requestId = `credential-${target.length}`;
      const ask2 = await ask({ target, requestId });
      expect(ask2).toMatchObject({ status: 'pending', auto: false });
      expect(ask2.grantId).not.toBe(first.grantId);
      expect(await cardEntry(ask2.grantId)).not.toHaveProperty('alwaysCoversMachine');
      expect((await decide(ask2.grantId, 'always')).status).toBe(200);
      expect(await row(ask2.grantId)).toMatchObject({ status: 'once', scope: 'exact' });
      // The run spends it; the next identical attempt shows a fresh card.
      expect((await fixture.daemonOperation('consumeAgentGrant', { grantId: ask2.grantId }, undefined, CONN)).status).toBe(200);
      const again = await ask({ target, requestId });
      expect(again).toMatchObject({ status: 'pending', auto: false });
      expect(again.grantId).not.toBe(ask2.grantId);
    }
    expect(await activeMachineRows()).toEqual([first.grantId]);
  });

  it('upgrades a database with a live "This thread" grant: the thread row keeps working and closes with its thread', async () => {
    await setup();
    const thread = await ask({ target: 'node sweep.js', script: sweep, roomId: THREAD, requestId: 'thread-turn' });
    // A row approved through the retired "This thread" choice.
    await db().query(`UPDATE agent_grants SET status='approved',scope='thread',decided_by=$2,decided_at=now() WHERE id::text=$1`,
      [thread.grantId, HUMAN]);
    // The installed schema before this change: the old CHECK, no key or name columns, no unique index.
    await db().query(`ALTER TABLE agent_grants DROP CONSTRAINT agent_grants_scope_check;
      DROP INDEX agent_grants_machine_scope_one;
      ALTER TABLE agent_grants DROP COLUMN machine_key, DROP COLUMN machine_name;
      ALTER TABLE agent_grants ADD CONSTRAINT agent_grants_scope_check
        CHECK (scope IN ('exact','thread') AND (scope='exact' OR (kind='command' AND machine_id IS NOT NULL)));`);
    await db().query(DATABASE_SCHEMA_AGENT_GRANT_SCOPE);
    await db().query(DATABASE_SCHEMA_AGENT_GRANT_SCOPE);
    expect(await row(thread.grantId)).toMatchObject({ status: 'approved', scope: 'thread' });
    expect((await turnGrants(THREAD, 'thread-turn')).map(grant => grant.grantId)).toContain(thread.grantId);
    // The new constraint admits a machine row only with a key and no expiry.
    await expect(db().query(`UPDATE agent_grants SET scope='machine' WHERE id::text=$1`, [thread.grantId]))
      .rejects.toThrow('agent_grants_scope_check');
    // A machine approval works on the upgraded schema.
    await approveMachine();
    // The thread row still ends when its thread closes.
    await archiveCorner(db(), THREAD);
    expect((await row(thread.grantId)).status).toBe('revoked');
  });
});
