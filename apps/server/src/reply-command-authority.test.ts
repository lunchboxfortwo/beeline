import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { callAgentTool } from '../../body/src/read-only-mcp-open-poll.js';
import { itemPrompt } from '../../body/src/place-prompt.js';
import { TokenAuth, tokenHash } from './auth.js';
import { DaemonService } from './daemon-service.js';
import * as daemonWorkbench from './daemon/workbench.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';
import { createBeelineServer } from './server.js';
import { migratedDatabase } from './test-support.js';

it('reads an agent’s own long reply parent and searches history through Room membership', async () => {
  const db = await migratedDatabase();
  const owner = 'a'.repeat(64), agent = 'b'.repeat(64);
  const workspace = randomUUID(), room = randomUUID();
  const token = 'bdt_reply_command_authority_proof';
  const live = new LiveHub();
  const daemon = DaemonService.fromDependencies({ ...new DaemonService(db, live).dependencies,
    institutionalMemoryShadow: { enabled: true, live: true } });
  const phone = new PhoneService(db, 'http://test');
  vi.spyOn(daemonWorkbench, 'daemonWarmConnectorIndex').mockResolvedValue();
  const server = createBeelineServer({ database: db, daemon, live, phone,
    auth: new TokenAuth(db, async () => { throw new Error('unused'); }), mediaMaximumBytes: 1 });
  try {
    await db.query(`INSERT INTO identities(id,kind,name,handle) VALUES($1,'human','Owner','owner'),($2,'agent','Ruby','ruby')`, [owner, agent]);
    await db.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)`, [agent, owner]);
    await db.query(`INSERT INTO workspaces(id,name) VALUES($1,'Beeline')`, [workspace]);
    await db.query(`INSERT INTO institutional_memory_workspace_rollouts(workspace_id,stage) VALUES($1,'live')`, [workspace]);
    await db.query(`INSERT INTO rooms(id,workspace_id,name) VALUES($1,$2,'beeline')`, [room, workspace]);
    await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role)
      VALUES($1,NULL,$3,'member'),($1,$2,$3,'member'),($1,NULL,$4,'owner'),($1,$2,$4,'owner')`, [workspace, room, agent, owner]);
    await db.query(`INSERT INTO daemon_tokens(token_hash,agent_id) VALUES($1,$2)`, [tokenHash(token), agent]);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    for (const [key, value] of Object.entries({
      BEELINE_DAEMON_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      BEELINE_DAEMON_TOKEN: token, BEELINE_DAEMON_AGENT_ID: agent,
      BEELINE_DAEMON_ROOM_ID: room,
    })) vi.stubEnv(key, value);

    const first = await phone.execute('sendRoomMessage', { roomId: room, text: '@ruby Check Sentry' }, owner);
    const initial = (await daemon.execute('getAgentCommands', { roomId: room }, agent)).commands
      .find(command => command.sourceMessageId === first.messageId)!;
    const question = 'Want me to open a thread for that?';
    const parentText = 'Sentry report: ' + 'Findings and quota details. '.repeat(32) + question;
    const parent = await daemon.execute('postRoomMessage', {
      roomId: room, requestId: initial.turnRequestId, text: parentText,
    }, agent);
    // The parent has fallen outside an ordinary newest-message window.
    await db.query(`UPDATE messages SET created_at=now()-interval '1 day' WHERE id=$1`, [parent.id]);
    await db.query(`INSERT INTO messages(id,room_id,author_id,text,presentation)
      SELECT 'github-card-'||n,$1,$2,'GitHub opened or merged a pull request','card'
      FROM generate_series(1,60) n`, [room, owner]);
    const sent = await phone.execute('sendRoomReply', {
      roomId: room, parentMessageId: parent.id, text: '@ruby yep',
    }, owner);
    const command = (await daemon.execute('getAgentCommands', { roomId: room }, agent)).commands
      .find(item => item.sourceMessageId === sent.messageId)!;
    expect(command.turnRequestId).toBe(command.id);
    expect(command.reason).toBe('human_tag');

    const linkOf = async (id: string) => {
      const { chat_seq } = (await db.query<{ chat_seq: number }>('SELECT chat_seq FROM messages WHERE id=$1', [id])).rows[0]!;
      expect(chat_seq).toBeGreaterThan(0);
      return `¶ruby-${chat_seq}`;
    };
    const parentLink = await linkOf(parent.id);
    const readParent = async (requestId?: string) => {
      const request = requestId ? { requestId } : {};
      const result = JSON.parse(await callAgentTool('read', { ...request, facet: 'message', messageId: parent.id }, 'read-parent'));
      expect(result).toMatchObject({ messageId: parent.id, body: parentText, messageLink: parentLink });
      const history = JSON.parse(await callAgentTool('search', { ...request, scope: 'history', query: 'Sentry' }, 'search-parent'));
      expect(history.results.find((hit: { messageId: string }) => hit.messageId === parent.id))
        .toMatchObject({ messageLink: parentLink });
    };
    await readParent();
    await readParent(command.turnRequestId);
    // Ruby's feedback retained the source message ID as its request ID.
    await readParent(sent.messageId);
    await daemon.execute('startAgentTurn', { roomId: room, requestId: command.id, invocationId: randomUUID() }, agent);
    const receipt = JSON.parse(await callAgentTool('message', { type: 'reply', text: 'Thread coming up.' }, 'reply-link'));
    expect(receipt.messageLink).toBe(await linkOf(receipt.messageId));
    // Finishing the queue item does not revoke subsequent reads by that turn.
    await daemon.execute('postRoomMessage', { roomId: room, requestId: command.turnRequestId, text: 'Opening the thread.' }, agent);
    await readParent();
    await readParent(command.turnRequestId);
    expect(itemPrompt(command, { names: new Map([[owner, 'Owner']]) }))
      .toContain(`In reply to Ruby: ${parentText}`);

    // Reads belong to the current member even when the context has no queue row.
    expect(await daemon.execute('getRoomMessage', {
      roomId: room, messageId: parent.id, requestId: 'missing-command',
    }, agent)).toMatchObject({ messageId: parent.id, body: parentText });
    expect((await daemon.execute('searchInstitutionalHistory', {
      roomId: room, agentId: agent, requestId: 'missing-command', query: 'Sentry',
    }, agent)).results.some(item => item.messageId === parent.id)).toBe(true);
    await db.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [room, agent]);
    await expect(callAgentTool('read', { facet: 'message', messageId: parent.id }, 'non-member-read'))
      .rejects.toThrow(/403: daemon chat access denied/);
    await expect(callAgentTool('search', { scope: 'history', query: 'Sentry' }, 'non-member-search'))
      .rejects.toThrow(/403: daemon chat access denied/);
    await expect(daemon.execute('getRoomMessage', {
      roomId: room, messageId: parent.id, requestId: 'missing-command',
    }, agent)).rejects.toThrow(/access denied/);
    await expect(daemon.execute('searchInstitutionalHistory', {
      roomId: room, agentId: agent, requestId: 'missing-command', query: 'Sentry',
    }, agent)).rejects.toThrow(/access denied/);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await db.close();
  }
}, 60_000);
