import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { ActiveToolStep, HelperOverlayDemand, HelperOverlayFrame } from '@beeline/api-contract/helper-overlay';
import { visibleLiveOverlays, type LiveOverlay } from '@beeline/buzz-client';
import { AcpClient, agentTurnSteps } from '../../body/src/acp.js';
import type { DaemonApiClient } from '../../body/src/daemon-api-client.js';
import { LiveTurnSteps } from '../../body/src/live-turn-steps.js';
import { AgentTurnStream } from '../../body/src/turn-stream.js';
import type { TokenAuth } from './auth.js';
import { COMMAND_COMPLETION_CHANNEL, notifyCommandCompletion } from './command-completion.js';
import { ConnectionPresence } from './connection-presence.js';
import { DaemonService } from './daemon-service.js';
import { applyHelperOverlay, subscribeHelperOverlayDemand } from './helper-overlay.js';
import { LiveHub } from './live.js';
import { PhoneService } from './phone-service.js';
import { createBeelineServer } from './server.js';
import { migratedDatabase } from './test-support.js';

const author = 'a'.repeat(64), viewer = 'b'.repeat(64), agent = 'c'.repeat(64);
const source = 'd'.repeat(64), command = 'e'.repeat(64), turn = 'f'.repeat(64);
const workspace = '11111111-1111-4111-8111-111111111111';
const parent = '22222222-2222-4222-8222-222222222222';
const thread = '33333333-3333-4333-8333-333333333333';
const owner = { connectionId: 'proof-helper', epoch: 1 };

it.each([['chat', parent], ['thread', thread]])('THREAD-DRAFT-1: a second %s viewer receives tool state and public prose before the turn ends', async (_surface, roomId) => {
  const db = await migratedDatabase();
  const live = new LiveHub();
  const presence = new ConnectionPresence(db, live, { instanceId: 'proof-server' });
  const daemon = new DaemonService(db, live);
  const phone = new PhoneService(db, 'http://local.test', undefined, undefined, live);
  const auth = { authenticatePhone: async () => viewer } as unknown as TokenAuth;
  const server = createBeelineServer({ database: db, phone, live, auth, daemon, connectionPresence: presence });
  const release = await db.client.listen(COMMAND_COMPLETION_CHANNEL, notifyCommandCompletion);
  const frames: { type: string; turnId?: string; text?: string; overlayV1?: Pick<HelperOverlayFrame, 'activeTool' | 'viewingRevision'> }[] = [];
  const trace: { event: string; id: string; at: number }[] = [];
  const children = new Set<ChildProcess>();
  const holdCommand = (id: string, silent: boolean) => {
    const child = spawn(process.execPath, ['-e', silent ? 'process.stdin.resume()' : `
      process.stdout.write('starting\\n');
      process.stdin.resume();
      process.stdin.on('end', () => process.stdout.write('finished\\n'));
    `], { stdio: ['pipe', 'ignore', 'ignore'] });
    children.add(child);
    const exited = once(child, 'exit');
    return async () => {
      child.stdin.end();
      expect((await exited)[0]).toBe(0);
      children.delete(child);
      trace.push({ event: 'command-exit', id, at: Date.now() });
    };
  };
  let socket: WebSocket | undefined;
  let stream: AgentTurnStream | undefined;
  try {
    await db.query(`INSERT INTO identities(id,kind,name) VALUES($1,'human','Writer'),($2,'human','Watcher'),($3,'agent','Ruby')`, [author, viewer, agent]);
    await db.query(`INSERT INTO workspaces(id,name) VALUES($1,'Overlay proof')`, [workspace]);
    await db.query(`INSERT INTO rooms(id,workspace_id,parent_id,name,created_by)
      VALUES($1,$3,NULL,'Overlay chat',$4),($2,$3,$1,'Overlay thread',$4)`, [parent, thread, workspace, author]);
    for (const member of [author, viewer, agent])
      await db.query(`INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,NULL,$3,'member'),($1,$2,$3,'member')`,
        [workspace, parent, member]);
    await db.query(`INSERT INTO messages(id,room_id,author_id,text) VALUES($1,$2,$3,'Overlay proof')`, [source, roomId, author]);
    await db.query(`INSERT INTO agent_commands(id,room_id,agent_id,source_message_id,turn_request_id,action,reason,root_command_id,root_source_message_id,agent_depth)
      VALUES($1,$2,$3,$4,$5,'input','mention',$1,$4,0)`, [command, roomId, agent, source, turn]);
    await db.query(`INSERT INTO agent_turns(room_id,agent_id,request_id,status,started_at) VALUES($1,$2,$3,'working',now())`, [roomId, agent, turn]);
    await presence.start();
    await db.query(`INSERT INTO agent_connections(agent_id,connection_id,epoch,instance_id) VALUES($1,$2,$3,$4)`,
      [agent, owner.connectionId, owner.epoch, presence.instanceId]);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/v1/phone/live`, ['bearer.' + viewer]);
    socket.on('message', wire => {
      const frame = JSON.parse(String(wire)) as (typeof frames)[number];
      frames.push(frame);
      if (frame.type === 'draft') trace.push({ event: frame.type, id: frame.turnId!, at: Date.now() });
    });
    await once(socket, 'open');
    const send = (frame: object) => socket!.send(JSON.stringify(frame));
    // Route focus can arrive before its surface subscription on an open socket.
    trace.push({ event: 'viewing', id: roomId, at: Date.now() });
    send({ type: 'viewing', roomId, viewing: true });
    send({ type: 'ping' });
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'pong')).toBe(true));
    let firstBaselineRevision: number | undefined;
    const api = {
      channel: {
        overlay: {
          enabled: () => true,
          subscribe: (roomId: string, receive: (demand: HelperOverlayDemand) => void) =>
            subscribeHelperOverlayDemand(db, roomId, demand => {
              if (demand.viewing) trace.push({ event: 'overlay-demand', id: roomId, at: Date.now() });
              receive(demand);
            }),
          send: async (frame: unknown) => {
            const { ack, event } = await applyHelperOverlay(db, agent, owner, frame);
            if (event?.overlayV1.activeTool) firstBaselineRevision ??= event.overlayV1.viewingRevision;
            if (event) live.publish(event);
            return ack;
          },
        },
      },
      execute: (name: 'postAgentActivity', input: Parameters<DaemonService['execute']>[1]) =>
        daemon.execute(name, input as never, agent),
    } as unknown as DaemonApiClient;
    stream = new AgentTurnStream({ api, agentId: agent, roomId, requestId: turn, commandId: command, label: 'proof' });
    const flushed = new LiveTurnSteps(api, { agentId: agent, roomId, requestId: turn });
    const client = new AcpClient({ agentCommand: 'fixture', agentEnv: {} });
    const observed = (kind: string, outcome?: ActiveToolStep['outcome'], progress?: number) =>
      frames.some(frame => frame.overlayV1?.activeTool?.kind === kind &&
        frame.overlayV1.activeTool.outcome === outcome && frame.overlayV1.activeTool.progress === progress);
    const emit = (sessionUpdate: string, toolCallId: string, fields: object = {}) => {
      trace.push({ event: sessionUpdate, id: toolCallId, at: Date.now() });
      client.emit('session/update', { sessionId: 'fixture', update: { sessionUpdate, toolCallId, ...fields } });
    };
    vi.spyOn(client, 'request').mockImplementation(async () => {
      emit('tool_call', 'build', { kind: 'build', status: 'in_progress', rawInput: { command: 'npm run build' } });
      const finishBuild = holdCommand('build', false);
      // The first baseline is accepted, but the phone has not subscribed.
      await vi.waitFor(() => expect(firstBaselineRevision).toBeDefined());
      expect(frames.some(frame => frame.type === 'draft')).toBe(false);
      send({ type: 'subscribe', roomId });
      await vi.waitFor(() => expect(observed('build')).toBe(true));
      const visibleBaseline = frames.find(frame => frame.overlayV1?.activeTool?.kind === 'build');
      expect(visibleBaseline?.overlayV1?.viewingRevision).toBeGreaterThan(firstBaselineRevision!);
      // The redacted command reaches viewers, as it does on the saved step; output and thoughts never do.
      expect(visibleBaseline?.overlayV1?.activeTool?.command).toBe('npm run build');
      emit('tool_call_update', 'build', { rawOutput: 'planted-stdout', _meta: { 'beeline/roomSafeProgress': 50 } });
      await vi.waitFor(() => expect(observed('build', undefined, 50)).toBe(true));
      emit('agent_thought_chunk', 'thought', { content: { type: 'text', text: 'planted-thought' } });
      await finishBuild();
      emit('tool_call_update', 'build', { status: 'completed' });
      await vi.waitFor(() => expect(observed('build', 'success')).toBe(true));
      emit('tool_call', 'silent', { kind: 'execute', status: 'in_progress' });
      const finishSilent = holdCommand('silent', true);
      await vi.waitFor(() => expect(observed('command')).toBe(true));
      await finishSilent();
      emit('tool_call_update', 'silent', { status: 'completed' });
      await vi.waitFor(() => expect(observed('command', 'success')).toBe(true));
      const stepRows = (await phone.readRoom(roomId, viewer))!.messages.filter(message => message.presentation === 'activity');
      expect(stepRows.length).toBeGreaterThan(0);
      const saved = (await db.query<{ id: string }>(`SELECT id FROM messages WHERE room_id=$1 AND request_id=$2 AND presentation='activity'`, [roomId, turn])).rows;
      const finished = frames.flatMap(frame => frame.overlayV1?.activeTool?.outcome ? [frame.overlayV1.activeTool.id] : []);
      expect(saved.map(row => row.id).sort()).toEqual(finished.sort());
      for (const [index, text] of ['The checks ', 'are ready.'].entries()) {
        emit('agent_message_chunk', `prose-${index}`, { content: { type: 'text', text } });
        const expected = index ? 'The checks are ready.' : text.trim();
        await vi.waitFor(() => expect(frames.some(frame => frame.text === expected)).toBe(true));
        const draft: LiveOverlay = { kind: 'draft', key: 'proof', stableId: 'proof', agentPubkey: agent,
          requestId: turn, text: expected, closed: false, createdAt: 1 };
        expect(visibleLiveOverlays([draft], stepRows)).toEqual([draft]);
      }
      return { stopReason: 'end_turn' };
    });
    const answer = await client.sessionPrompt('fixture', 'Run the timed proof.', stream.onChunk, undefined, (calls, progress) => {
      stream!.onToolCalls(calls, progress);
      flushed.onToolCalls(calls);
    });
    trace.push({ event: 'end_turn', id: turn, at: Date.now() });
    expect(await flushed.remaining(agentTurnSteps(answer.updates))).toEqual([]);
    expect(frames.filter(frame => frame.type === 'draft').map(frame => JSON.stringify(frame)).join('')).not.toContain('planted-');
    const output = await db.query('SELECT body FROM live_outputs WHERE room_id=$1', [roomId]);
    expect(JSON.stringify(output.rows)).not.toContain('planted-');
  } finally {
    if (process.env.BEELINE_TRACE_ACTIVE_TURN === '1') console.log(JSON.stringify(trace));
    for (const child of children) child.kill();
    await stream?.retract();
    socket?.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await release();
    await db.close();
  }
}, 20000);
