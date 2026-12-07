import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { AddressInfo } from 'node:net';
import { ConnectionPresence } from '../connection-presence.js';
import { MACHINE_SOCKET_PROTOCOL } from '../daemon-live.js';
import { createBeelineServer } from '../server.js';
import { insertCornerFacts } from '../test-support.js';
import { monolithFixture, HUMAN, AGENT, WORKSPACE, ROOM } from '../test-fixtures/test-support-monolith.js';

const THREAD = '44444444-4444-4444-8444-444444444411';
type Frame = Record<string, unknown>;

function script(path: string, contents: string) {
  return { path, contents, sha256: createHash('sha256').update(contents).digest('hex'), bytes: Buffer.byteLength(contents) };
}

describe('monolith integration: "This thread" approvals over the live machine socket', () => {
  const fixture = monolithFixture();
  const sockets: WebSocket[] = [];
  const servers: Array<ReturnType<typeof createBeelineServer>> = [];
  let socketOrigin = '';
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  });

  /** The fixture's service behind a server that records live connections, as production does. */
  async function machineServer() {
    const connectionPresence = new ConnectionPresence(fixture.database, fixture.live);
    await connectionPresence.start();
    const server = createBeelineServer({
      database: fixture.database, auth: fixture.auth, phone: fixture.phone, daemon: fixture.daemonService,
      live: fixture.live, mediaMaximumBytes: 1024, connectionPresence,
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    socketOrigin = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const machineA = generateKeyPairSync('ed25519'), machineB = generateKeyPairSync('ed25519');
  const spki = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).toString('base64');

  /** One helper machine socket with this agent registered on it, proving `machine`'s key when given. */
  async function helper(machine?: { publicKey: KeyObject; privateKey: KeyObject }) {
    const socket = new WebSocket(`${socketOrigin}/v1/phone/live`, [MACHINE_SOCKET_PROTOCOL]);
    sockets.push(socket);
    const frames: Frame[] = [];
    socket.on('message', raw => frames.push(JSON.parse(raw.toString()) as Frame));
    await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
    const next = async (match: (frame: Frame) => boolean) => {
      let found: Frame | undefined;
      await vi.waitFor(() => { found = frames.find(match); expect(found).toBeDefined(); }, { timeout: 5_000 });
      frames.splice(frames.indexOf(found!), 1);
      return found!;
    };
    const hello = await next(frame => frame.type === 'hello');
    socket.send(JSON.stringify({ type: 'register', agentId: AGENT, token: fixture.daemonToken, daemonOperationsV1: true }));
    await next(frame => frame.type === 'registered' && frame.agentId === AGENT);
    // The helper's machine report signs this socket's challenge with the machine key.
    const machineProof = machine ? { publicKey: spki(machine.publicKey),
      signature: sign(null, Buffer.from(`beeline-machine-proof-v1\n${String(hello.machineChallenge)}`), machine.privateKey).toString('base64') } : undefined;
    let sequence = 0;
    const op = async (operation: string, input: Record<string, unknown>) => {
      const requestId = `${operation}-${++sequence}-${Math.random()}`;
      socket.send(JSON.stringify({ type: 'daemon-operation', agentId: AGENT, requestId, operation, input }));
      const frame = await next(item => item.requestId === requestId);
      if (frame.error) throw new Error(String(frame.error));
      return { requestId, result: frame.result as Record<string, unknown> };
    };
    const report = (machineId: string) => op('postAgentMachineReport', {
      machineId, machineName: machineId === 'machine-a' ? 'squire' : 'laptop', ...(machineProof ? { machineProof } : {}) });
    const ask = async (target: string, contents: string) => (await op('requestAgentGrant', {
      roomId: THREAD, requestId: 'socket-turn', kind: 'command', target, reason: 'smoke test', action: 'Smoke test',
      purpose: 'smoke test the AppImage', script: script(target.split(' ')[1]!, contents),
    })).result as { grantId: string; status: string; auto: boolean };
    const live = async () => ((await op('listTurnAgentGrants', { roomId: THREAD, requestId: 'socket-turn' })).result as {
      grants: Array<{ grantId: string; scope?: string }> }).grants.map(grant => grant.grantId);
    return { socket, next, op, report, ask, live, send: (frame: Frame) => socket.send(JSON.stringify(frame)) };
  }

  it('reauthorizes request reuse and the runner lookup on every delivery across sessions, reconnect and revoke', async () => {
    await fixture.database.query(
      `UPDATE agents SET yolo_mode=false,registered_machine_id='machine-a',registered_machine_key=$2 WHERE agent_id=$1`,
      [AGENT, spki(machineA.publicKey)]);
    await fixture.database.query(`INSERT INTO rooms(id,workspace_id,parent_id,name,created_by) VALUES($1,$2,$3,'appimage-smoke',$4)`,
      [THREAD, WORKSPACE, ROOM, HUMAN]);
    await insertCornerFacts(fixture.database, { cornerId: THREAD, ownerAgentId: AGENT });
    await machineServer();
    // The turn exists before the helper's socket calls name it.
    await fixture.daemonOperation('listTurnAgentGrants', { roomId: THREAD, requestId: 'socket-turn' });

    const first = await helper(machineA);
    await first.report('machine-a');
    const asked = await first.ask('node smoke.js', 'console.log(1)\n');
    expect(asked).toMatchObject({ status: 'pending', auto: false });
    expect((await fixture.operation('decideAgentGrant', { grantId: asked.grantId, decision: 'thread' })).status).toBe(200);
    expect(await first.ask('node smoke2.js', 'console.log(2)\n')).toMatchObject({ grantId: asked.grantId, auto: true });
    const listed = await first.op('listTurnAgentGrants', { roomId: THREAD, requestId: 'socket-turn' });
    expect((listed.result.grants as Array<{ grantId: string }>).map(grant => grant.grantId)).toContain(asked.grantId);

    // A second machine with the same agent token takes over and claims the paired machine's ID.
    const second = await helper(machineB);
    expect(await second.live()).not.toContain(asked.grantId);
    await second.report('machine-a');
    expect(await second.live()).not.toContain(asked.grantId);
    expect(await second.ask('node smoke3.js', 'console.log(3)\n')).toMatchObject({ status: 'pending', auto: false });
    // Presenting the paired public key without its private half fails the signature check.
    const forged = await helper({ publicKey: machineA.publicKey, privateKey: machineB.privateKey });
    await forged.report('machine-a');
    expect(await forged.live()).not.toContain(asked.grantId);
    expect(await forged.ask('node smoke3.js', 'console.log(3)\n')).toMatchObject({ status: 'pending', auto: false });
    // The paired key signing a report that names a different machine ID neither offers, reuses nor runs.
    const mismatched = await helper(machineA);
    await mismatched.report('machine-x');
    expect(await mismatched.live()).not.toContain(asked.grantId);
    const unoffered = await mismatched.ask('node smoke6.js', 'console.log(6)\n');
    expect(unoffered).toMatchObject({ status: 'pending', auto: false });
    const entry = (await fixture.database.query<{ entry: Record<string, unknown> }>(
      `SELECT entry FROM messages, jsonb_array_elements(card->'grants') entry
       WHERE card_type='grant-request' AND entry->>'grantId'=$1`, [unoffered.grantId])).rows[0]!.entry;
    expect(entry.thread).toBeUndefined();
    // Claiming it with no proof at all fares no better.
    const unproven = await helper();
    await unproven.report('machine-a');
    expect(await unproven.live()).not.toContain(asked.grantId);
    expect(await unproven.ask('node smoke3.js', 'console.log(3)\n')).toMatchObject({ status: 'pending', auto: false });
    // Its report never moves the machine the owner paired.
    expect((await fixture.database.query(`SELECT registered_machine_id FROM agents WHERE agent_id=$1`, [AGENT])).rows)
      .toEqual([{ registered_machine_id: 'machine-a' }]);

    // A reconnect from the paired machine proves its key over the new socket and regains it.
    const third = await helper(machineA);
    await third.report('machine-a');
    expect(await third.live()).toContain(asked.grantId);
    expect(await third.ask('node smoke4.js', 'console.log(4)\n')).toMatchObject({ grantId: asked.grantId, auto: true });
    // An earlier session's grant answer is never replayed from storage.
    third.send({ type: 'request-result', agentId: AGENT, requestId: listed.requestId });
    expect(await third.next(frame => frame.requestId === listed.requestId)).toMatchObject({ type: 'request-missing' });

    expect((await fixture.operation('revokeAgentGrant', { grantId: asked.grantId })).status).toBe(200);
    expect(await third.live()).not.toContain(asked.grantId);
    expect(await third.ask('node smoke5.js', 'console.log(5)\n')).toMatchObject({ status: 'pending', auto: false });
  });

  it('keeps the machine name and its proof from one report when signed and unsigned reports overlap', async () => {
    await fixture.database.query(
      `UPDATE agents SET registered_machine_id='machine-a',registered_machine_key=$2 WHERE agent_id=$1`,
      [AGENT, spki(machineA.publicKey)]);
    await machineServer();
    const machine = await helper(machineA);
    const signed = machine.report('machine-a');
    for (let round = 0; round < 8; round++) {
      // Fire both without waiting, so the socket handles them concurrently.
      const pair = [machine.report('machine-a'),
        machine.op('postAgentMachineReport', { machineId: 'machine-a', machineName: `unsigned-${round}` })];
      await Promise.all(pair);
      const row = (await fixture.database.query<{ machine_name: string; verified_machine_key: string | null }>(
        `SELECT machine_name,verified_machine_key FROM agent_connections WHERE agent_id=$1`, [AGENT])).rows[0]!;
      // Whichever report wrote last decides both: a proof never sits beside an unsigned report's name.
      if (row.verified_machine_key) expect(row.machine_name).toBe('squire');
      else expect(row.machine_name).toBe(`unsigned-${round}`);
    }
    await signed;
  });
});
