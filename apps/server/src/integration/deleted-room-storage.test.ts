import type { DaemonBootstrapResult } from '@beeline/api-contract/daemon';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { MACHINE_SOCKET_PROTOCOL } from '../daemon-live.js';
import { PostgresLiveListener } from '../postgres-live.js';
import { AGENT, HUMAN, ROOM, WORKSPACE, monolithFixture } from '../test-fixtures/test-support-monolith.js';
import { PgliteListenClient } from '../test-support-postgres-live.test-support.js';

const fixture = monolithFixture();
const OTHER = 'd'.repeat(64);

it.each(['deleteRoom', 'leaveRoom'])('%s commits hard deletion and informs only member daemons', async operation => {
  const { database, live } = fixture;
  await database.query(`INSERT INTO identities(id,kind,name) VALUES($1,'agent','Other agent')`, [OTHER]);
  await database.query(`INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)`, [OTHER, HUMAN]);
  await database.query(`INSERT INTO memberships(workspace_id,identity_id,role) VALUES($1,$2,'member')`, [WORKSPACE, OTHER]);
  const credentials = await fixture.auth.createDaemonExchange(OTHER);
  const otherToken = (await fixture.auth.exchangeDaemonToken(credentials.exchangeToken))!.daemonToken;

  const created = await fixture.operation('createRoom', { workspaceId: WORKSPACE, name: 'deleted-storage', visibility: 'invite-only' });
  expect(created.status, await created.clone().text()).toBe(200);
  const { id: roomId } = await created.json() as { id: string };
  const joined = await fixture.operation('addRoomMember', { roomId, memberId: AGENT });
  expect(joined.status, await joined.text()).toBe(200);
  const child = await fixture.operation('createHumanCorner', { roomId, title: 'deleted-child' });
  expect(child.status, await child.clone().text()).toBe(200);
  const { id: cornerId } = await child.json() as { id: string };

  const listener = new PostgresLiveListener(database, live, () => new PgliteListenClient(database));
  void listener.run();
  const socket = new WebSocket(`${fixture.origin.replace('http', 'ws')}/v1/phone/live`, [MACHINE_SOCKET_PROTOCOL]);
  const frames: Record<string, unknown>[] = [];
  socket.on('message', raw => frames.push(JSON.parse(raw.toString())));
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    for (const [agentId, token] of [[AGENT, fixture.daemonToken], [OTHER, otherToken]])
      socket.send(JSON.stringify({ type: 'register', agentId, token }));
    await vi.waitFor(() => {
      expect(listener.projectionHealth().connected).toBe(true);
      expect(frames.filter(frame => frame.type === 'registered').map(frame => frame.agentId))
        .toEqual(expect.arrayContaining([AGENT, OTHER]));
    });

    if (operation === 'leaveRoom') {
      expect((await fixture.operation('leaveRoom', { roomId })).status).toBe(400);
      expect(frames.some(frame => frame.type === 'rooms-changed' && frame.archived)).toBe(false);
    }
    expect((await fixture.operation(operation, { roomId, ...(operation === 'leaveRoom' ? { confirmDelete: true } : {}) })).status).toBe(204);
    const facts = [roomId, cornerId].map(id => ({ roomId: id, workspaceId: WORKSPACE, archived: true }));
    await vi.waitFor(() => expect(frames.filter(frame => frame.type === 'rooms-changed' && frame.archived))
      .toEqual(expect.arrayContaining(facts.map(({ roomId }) => expect.objectContaining({
        roomId, agentId: AGENT, archived: true, removed: true,
      })))));

    for (const { roomId } of facts) expect((await fixture.request(`/v1/phone/rooms/${roomId}`)).status).toBe(404);
    const { chats } = await (await fixture.request(`/v1/phone/workspaces/${WORKSPACE}/chats`)).json() as { chats: { room: { id: string } }[] };
    expect(chats.some(chat => chat.room.id === roomId)).toBe(false);
    const bootstrap = async (token: string) =>
      await (await fixture.daemonOperation('getDaemonBootstrap', {}, token)).json() as DaemonBootstrapResult;
    const member = await bootstrap(fixture.daemonToken);
    expect(member.storageRooms).toEqual(expect.arrayContaining(facts));
    expect(member.rooms.some(room => room.roomId === roomId)).toBe(false);
    const unrelated = await bootstrap(otherToken);
    expect(unrelated.storageRooms?.some(room => room.roomId === roomId || room.roomId === cornerId)).toBe(false);
    expect(frames.some(frame => frame.agentId === OTHER && frame.type === 'rooms-changed' && frame.archived)).toBe(false);
    expect((await fixture.operation('createHumanCorner', { roomId: ROOM, cornerId, title: 'reuse-deleted-id' })).status).toBe(409);
  } finally {
    socket.terminate();
    await listener.stop();
  }
});
