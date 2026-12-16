import { createServer, createHmac, randomUUID, AddressInfo, mkdtemp, rm, join, describe, expect, it, WebSocket, WebSocketServer, shareChromiumPage, waitForComputerHandback, SYSTEM_IDENTITY_ID, systemLine, createAgentCommand, startQueuedTurn, readAgentCommands, DaemonService, createBeelineServer, readRoomViewMessage, assembleTurnPrompt, computerViewToken, createComputerSession, endComputerSession, getComputerSession, refreshComputerSession, scheduleSquireChannelExpiry, squireChannels, squireExpiryConfig, startStrictSquireGateway, trustedComputerShareUpstream, HUMAN, OTHER, AGENT, WORKSPACE, ROOM, testSquire, opened, next, nextType, until, fixtureScope1, type TokenAuth, type DaemonApiClient } from './test-support-computer-session.test-support.js';

describe('computer session handoff', () => {
const scope1 = fixtureScope1();

  it('returns only the owned browser source when ending or retrying a card', async () => {
    const sessionId = 'squire-repl-browser';
    const upstreamUrl = `https://share.trycloudflare.com/s/${'a'.repeat(43)}/`;
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId, upstreamUrl,
    });
    const daemon = new DaemonService(scope1.database, scope1.live);
    const end = (id: string) => daemon.execute('endComputerSession', { roomId: ROOM, sessionId: id }, AGENT);
    expect((await end('unmatched-session')).receipt).toBeUndefined();
    const ended = await end(sessionId);
    expect(ended).toMatchObject({ receipt: 'squire' });
    expect(JSON.stringify(ended)).not.toContain(upstreamUrl);
    expect(await getComputerSession(scope1.database, share.id)).toMatchObject({ status: 'ended' });
    expect(await end(sessionId)).toMatchObject({ receipt: 'squire' });
  });


  it('Reproduction 2026-10-20: public links open Beeline and token failures explain access', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'public-link', upstreamUrl: 'body:',
    });
    const publicPage = await fetch(`${scope1.origin}/s/${share.id}/`);
    expect(publicPage.status).toBe(200);
    const html = await publicPage.text();
    expect(html).toContain(`https://web.usebeeline.app/beeline/browser-share?id=${share.id}`);
    expect(html).toContain(`beeline://beeline/browser-share?id=${share.id}`);
    expect(html).not.toContain(ROOM);
    const unknown = await fetch(`${scope1.origin}/s/${'z'.repeat(43)}/`);
    expect(unknown.status).toBe(200);
    expect(await unknown.text()).toContain('Open Beeline and sign in');
    const invalid = await fetch(`${scope1.origin}/s/${share.id}/?access=invalid`);
    expect(invalid.status).toBe(403);
    expect(await invalid.text()).toContain('You do not have access');
    const row = (await getComputerSession(scope1.database, share.id))!;
    const expires = Date.now() - 1000;
    const signature = createHmac('sha256', row.view_secret!).update(`${share.id}.${HUMAN}.${expires}`).digest('hex');
    const expired = await fetch(`${scope1.origin}/s/${share.id}/?access=${HUMAN}.${expires}.${signature}`);
    expect(expired.status).toBe(403);
    expect(await expired.text()).toContain('has expired');
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const allowed = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain('Page.screencastFrame');
    const otherAccess = await computerViewToken(scope1.database, share.id, OTHER);
    await scope1.database.query(`UPDATE memberships SET removed_at=now() WHERE room_id=$1 AND identity_id=$2`, [ROOM, OTHER]);
    try {
      const refused = await fetch(`${scope1.origin}/s/${share.id}/?access=${otherAccess}`);
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain('You do not have access');
    } finally {
      await scope1.database.query(`UPDATE memberships SET removed_at=NULL WHERE room_id=$1 AND identity_id=$2`, [ROOM, OTHER]);
    }
    await endComputerSession(scope1.database, scope1.live, row);
    const ended = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
    expect(ended.status).toBe(410);
    expect(await ended.text()).toContain('has ended');
  });


  it('Reproduction SHARE-CARD-DM-1: delivers the committed card directly to an open owner DM', async () => {
    const dm = '33333333-3333-4333-8333-333333333339';
    await scope1.database.query(`INSERT INTO rooms(id,workspace_id,name,direct_participants)
      VALUES($1,$2,'Direct message',$3::jsonb)`, [dm, WORKSPACE, JSON.stringify([HUMAN, AGENT])]);
    for (const member of [HUMAN, AGENT]) await scope1.database.query(
      `INSERT INTO memberships(workspace_id,room_id,identity_id,role) VALUES($1,$2,$3,'member')`, [WORKSPACE, dm, member]);
    const mounted = createBeelineServer({ database: scope1.database, live: scope1.live, phone: scope1.phone,
      auth: { authenticatePhone: async (token: string) => token === 'owner' ? HUMAN : OTHER } as unknown as TokenAuth,
      daemon: new DaemonService(scope1.database, scope1.live), mediaMaximumBytes: 1024 });
    await new Promise<void>((resolve) => mounted.listen(0, '127.0.0.1', resolve));
    const port = (mounted.address() as AddressInfo).port;
    const owner = new WebSocket(`ws://127.0.0.1:${port}/v1/phone/live`, ['bearer.owner']);
    const outsider = new WebSocket(`ws://127.0.0.1:${port}/v1/phone/live`, ['bearer.outsider']);
    const received: Array<Record<string, any>> = [];
    const forbidden: Array<Record<string, any>> = [];
    owner.on('message', raw => received.push(JSON.parse(raw.toString())));
    outsider.on('message', raw => forbidden.push(JSON.parse(raw.toString())));
    try {
      await Promise.all([opened(owner), opened(outsider)]);
      const subscribed = nextType(owner, 'subscribed');
      owner.send(JSON.stringify({ type: 'subscribe', roomIds: [dm] }));
      outsider.send(JSON.stringify({ type: 'subscribe', roomIds: [dm] }));
      await subscribed;
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: dm, agentId: AGENT, sessionId: 'dm-card-delivery', upstreamUrl: 'body:', title: 'Shared browser',
      });
      // No LISTEN bridge and no covering Room read: the publishing service
      // must deliver the card itself to an already-open transcript.
      for (let attempt = 0; attempt < 100 && !received.some(frame => frame.type === 'message-delta'); attempt++)
        await new Promise(resolve => setTimeout(resolve, 10));
      const delta = received.find(frame => frame.type === 'message-delta');
      expect(delta?.message.id).toBe(share.messageId);
      expect(readRoomViewMessage(delta?.message)?.computerSession).toMatchObject({ id: share.id, status: 'live' });
      expect(forbidden.some(frame => frame.type === 'message-delta')).toBe(false);
      expect((await scope1.phone.readRoom(dm, HUMAN))?.messages.find(message => message.id === share.messageId)?.computerSession)
        .toMatchObject({ id: share.id, status: 'live' });
    } finally {
      owner.terminate(); outsider.terminate();
      await new Promise<void>(resolve => mounted.close(() => resolve()));
      await scope1.database.query('DELETE FROM rooms WHERE id=$1', [dm]);
    }
  });


  it('keeps passive viewer context for the next agent read without a wake or human transcript line', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'passive-view', upstreamUrl: 'body:',
    });
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
    await opened(viewer); viewer.close();
    await new Promise<void>(resolve => viewer.once('close', resolve));
    await until(async () => (await scope1.database.query(`SELECT 1 FROM messages WHERE
      system_event->'payload'->>'sessionId'=$1 AND system_event->'payload'->>'activity'='viewer-closed'`, [share.id])).rowCount ? true : undefined);
    const commands = await scope1.database.query(`SELECT 1 FROM agent_commands command JOIN messages source
      ON source.id=command.source_message_id WHERE source.system_event->'payload'->>'sessionId'=$1`, [share.id]);
    expect(commands.rowCount).toBe(0);
    const conversation = await new DaemonService(scope1.database, scope1.live).execute('getRoomConversation', { roomId: ROOM }, AGENT);
    const context = conversation.items.filter(item =>
      (item.systemEvent?.payload as { sessionId?: string } | undefined)?.sessionId === share.id);
    expect(context.map(item => item.body)).toEqual(['Human opened the shared browser', 'Human closed the shared browser view']);
    expect(context.every(item => item.type === 'activity')).toBe(true);
    for (const item of context) expect(await scope1.phone.readLiveDelta(ROOM, HUMAN, {
      type: 'message', messageId: item.id,
    })).toBeNull();
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.some(message =>
      message.systemEvent?.kind === 'computer-session-activity')).toBe(false);
    await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
  });


  it('posts a live card, relays frames and only the controller input, then ends the card', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'chromium-page-1', upstreamUrl: 'body:', title: 'Dashboard',
    });
    const row = await getComputerSession(scope1.database, share.id);
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    expect(access).toBeTruthy();
    expect(row?.status).toBe('live');
    const card = await scope1.database.query<{ card: { status: string; url: string } }>(
      'SELECT card FROM messages WHERE id=$1', [row!.message_id]);
    expect(card.rows[0]?.card).toMatchObject({ status: 'live', url: share.url });
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((message) => message.id === row!.message_id)?.computerSession)
      .toMatchObject({ id: share.id, status: 'live', url: share.url });
    expect((await fetch(`${scope1.origin}/s/${share.id}`)).status).toBe(200);
    const page = await fetch(`${scope1.origin}/s/${share.id}?access=${access}`);
    expect(page.status).toBe(200);
    const viewerHtml = await page.text();
    expect(viewerHtml).toContain('Page.screencastFrame');
    expect(viewerHtml).toContain('viewer-snapshot-request');
    expect(viewerHtml).toContain('computer-snapshot');
    const source = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/source`);
    await opened(source);
    const frame = JSON.stringify({ method: 'Page.screencastFrame', params: { data: 'abc', sessionId: 1 } });
    source.send(frame); // A static tab can send its first frame before the phone opens it.
    let viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
    const receivedFrame = next(viewer);
    await opened(viewer);
    const waiter = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/wait?since=0`);
    await opened(waiter);
    expect(await receivedFrame).toBe(frame);
    viewer.close(); // A transport drop is not a deliberate handback.
    await new Promise<void>((resolve) => viewer.once('close', resolve));
    expect((await (await fetch(`${scope1.origin}/s/${share.id}/status?access=${access}`)).json()).status).toBe('live');
    viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
    const reconnectFrame = next(viewer);
    await opened(viewer);
    expect(await reconnectFrame).toBe(frame);
    await until(async () => (await scope1.database.query(`SELECT 1 FROM messages
      WHERE system_event->'payload'->>'sessionId'=$1
      AND system_event->'payload'->>'activity'='viewer-closed'`, [share.id])).rowCount ? true : undefined);
    expect((await scope1.database.query(`SELECT 1 FROM agent_commands command JOIN messages source ON source.id=command.source_message_id
      WHERE source.system_event->'payload'->>'sessionId'=$1`, [share.id])).rowCount).toBe(0);
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.some(message =>
      message.systemEvent?.kind === 'computer-session-activity')).toBe(false);

    await new Promise<void>((resolve) => setTimeout(resolve, 5_100));
    expect((await getComputerSession(scope1.database, share.id))?.handoff_count).toBe(0);
    const pausedFrames: string[] = [];
    viewer.on('message', (data) => pausedFrames.push(data.toString()));
    viewer.send(JSON.stringify({ type: 'pause-view' }));
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    source.send(frame);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(pausedFrames).toEqual([]);
    const resumedFrame = next(viewer);
    viewer.send(JSON.stringify({ type: 'resume-view' }));
    source.send(frame);
    expect(await resumedFrame).toBe(frame);
    const takeover = next(source);
    viewer.send(JSON.stringify({ type: 'takeover' }));
    expect(JSON.parse(await takeover)).toEqual({ type: 'takeover' });
    const click = next(source);
    viewer.send(JSON.stringify({ id: 1, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 12 } }));
    expect(JSON.parse(await click).method).toBe('Input.dispatchMouseEvent');
    const release = next(source);
    const handback = nextType(waiter, 'handoff');
    viewer.send(JSON.stringify({ type: 'leave' }));
    viewer.close();
    expect(JSON.parse(await release)).toEqual({ type: 'release' });
    await new Promise<void>((resolve) => setTimeout(resolve, 5_100));
    expect((await getComputerSession(scope1.database, share.id))?.handoff_count).toBe(0);
    viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
    await opened(viewer);
    await scope1.phone.execute('handbackComputerSession', { id: share.id }, HUMAN);
    expect(await handback).toMatchObject({ type: 'handoff', note: 'Human handed the browser back' });
    const activity = await until(async () => {
      const result = await scope1.database.query<{ id: string; system_event: { payload: { activity: string } } }>(
        `SELECT id,system_event FROM messages WHERE room_id=$1
         AND system_event->>'kind'='computer-session-activity' ORDER BY created_at`, [ROOM],
      );
      return result.rows.some((event) => event.system_event.payload.activity === 'handback') ? result.rows : undefined;
    });
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.some(message =>
      message.systemEvent?.kind === 'computer-session-activity')).toBe(false);
    expect(activity.map((event) => event.system_event.payload.activity))
      .toEqual(expect.arrayContaining(['viewer-opened', 'viewer-closed', 'takeover', 'input', 'handback']));
    expect((await scope1.database.query(
      `SELECT id FROM agent_commands WHERE source_message_id=$1 AND agent_id=$2`,
      [activity.find((event) => event.system_event.payload.activity === 'handback')!.id, AGENT],
    )).rowCount).toBe(0);
    viewer.close();
    expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');
    source.close();
    await new Promise<void>((resolve) => source.once('close', resolve));
    // The close handler writes the ended card asynchronously after the socket closes.
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((message) => message.id === row!.message_id)?.computerSession?.status)
      .toBe('ended');
    const ended = await fetch(`${scope1.origin}/s/${share.id}?access=${access}`);
    expect(ended.status).toBe(410);
    expect((await fetch(`${scope1.origin}/s/${share.id}/last.jpg`)).status).toBe(404);
  }, 60_000);


  it('keeps the card readable while refusing a reader who cannot steer the agent', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'restricted-browser', upstreamUrl: 'body:',
    });
    await scope1.database.query(`UPDATE agents SET access_policy='{"type":"creator"}'::jsonb WHERE agent_id=$1`, [AGENT]);
    try {
      const room = await scope1.phone.readRoom(ROOM, OTHER);
      expect(room?.messages.some((message) => message.computerSession?.id === share.id)).toBe(true);
      await expect(scope1.phone.execute('openComputerSession', { id: share.id }, OTHER)).rejects.toThrow('access denied');
      await expect(scope1.phone.execute('handbackComputerSession', { id: share.id }, OTHER)).rejects.toThrow('access denied');
      expect(await computerViewToken(scope1.database, share.id, OTHER)).toBeNull();
      expect((await fetch(`${scope1.origin}/s/${share.id}`)).status).toBe(200);
      expect((await fetch(`${scope1.origin}/s/${share.id}/status`)).status).toBe(403);
      const { access } = await scope1.phone.execute('openComputerSession', { id: share.id }, HUMAN);
      expect((await fetch(`${scope1.origin}/s/${share.id}?access=${access}`)).status).toBe(200);
      const refused = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws`);
      await new Promise<void>((resolve) => { refused.once('error', () => resolve()); });
      const allowed = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
      await opened(allowed);
      allowed.close();
      await new Promise<void>((resolve) => allowed.once('close', resolve));
      await scope1.database.query(`UPDATE agents SET access_policy='{"type":"allowlist","allow":[]}'::jsonb WHERE agent_id=$1`, [AGENT]);
      expect((await fetch(`${scope1.origin}/s/${share.id}?access=${access}`)).status).toBe(403);
      expect((await fetch(`${scope1.origin}/s/${share.id}/status?access=${access}`)).status).toBe(403);
      const revoked = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
      await new Promise<void>((resolve) => { revoked.once('error', () => resolve()); });
      await scope1.database.query(`UPDATE agents SET access_policy='{"type":"everyone"}'::jsonb WHERE agent_id=$1`, [AGENT]);
      await scope1.database.query(`UPDATE memberships SET removed_at=now() WHERE room_id IS NULL AND identity_id=$1`, [OTHER]);
      expect(await computerViewToken(scope1.database, share.id, OTHER)).toBeNull();
    } finally {
      await scope1.database.query(`UPDATE memberships SET removed_at=NULL WHERE room_id IS NULL AND identity_id=$1`, [OTHER]);
      await scope1.database.query(`UPDATE agents SET access_policy='{"type":"everyone"}'::jsonb WHERE agent_id=$1`, [AGENT]);
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  });


  it('proxies Squire page and stream without exposing its bearer URL, then hands back and expires', async () => {
    const token = 's'.repeat(43);
    let expired = false;
    let failOnce = true;
    const squire = createServer((request, response) => {
      if (request.url !== `/s/${token}/`) { response.writeHead(404).end(); return; }
      if (expired) { response.writeHead(410).end(); return; }
      if (failOnce) { failOnce = false; response.writeHead(503).end(); return; }
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><head><meta name="viewport" content="width=device-width,initial-scale=1,shrink-to-fit=yes"></head><body><div id="bar"></div><script>const socket = new WebSocket(new URL("stream", location.href));</script></body>');
    });
    const upstreamSockets = new WebSocketServer({ noServer: true });
    squire.on('upgrade', (request, socket, head) => {
      if (request.url !== `/s/${token}/stream`) { socket.destroy(); return; }
      upstreamSockets.handleUpgrade(request, socket, head, (client) => upstreamSockets.emit('connection', client, request));
    });
    await new Promise<void>((resolve) => squire.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(squire.address() as AddressInfo).port}/s/${token}/`;
    let upstream: WebSocket | undefined;
    upstreamSockets.on('connection', (socket) => { upstream ??= socket; });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-operate-1', upstreamUrl, title: 'Squire tab',
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN);
      const loading = await (await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).text();
      expect(loading).toContain('Try again');
      expect(loading).toContain('location.replace(next.href)');
      expect(loading).toContain('event.isTrusted');expect(loading).not.toContain('setTimeout');
      const html = await (await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).text();
      expect(html).not.toContain(upstreamUrl);
      expect(html).not.toContain(token);
      expect(html).toContain('new URL("stream" + location.search, location.href)');
      expect(html).toContain('function viewerLayout(');
      // The viewer owns the gesture: no document zoom and no upstream viewport.
      expect(html).toContain('maximum-scale=1,user-scalable=no');
      expect(html).toContain('html,body{background:var(--beeline-canvas,Canvas)!important;touch-action:none!important');
      expect(html).not.toContain('shrink-to-fit=yes');
      expect(html).not.toContain('beeline-handback');
      expect(html).not.toContain('beeline-end');
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(viewer);
      await until(async () => upstream);
      const frame = JSON.stringify({ type: 'frame', data: Buffer.from('frame').toString('base64') });
      const received = next(viewer);
      upstream!.send(frame);
      expect(await received).toBe(frame);
      const secondViewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      const cachedFrame = next(secondViewer);
      await opened(secondViewer);
      expect(await cachedFrame).toBe(frame);
      secondViewer.close();
      await new Promise<void>((resolve) => secondViewer.once('close', resolve));
      expect((await getComputerSession(scope1.database, share.id))?.handoff_count).toBe(0);
      const waiter = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/wait?since=0`);
      await opened(waiter);
      const input = next(upstream!);
      viewer.send(JSON.stringify({ type: 'text', text: 'human' }));
      expect(JSON.parse(await input)).toEqual({ type: 'text', text: 'human' });
      upstream!.send(JSON.stringify({ type: 'control', state: 'human' }));
      const handback = nextType(waiter, 'handoff');
      upstream!.send(JSON.stringify({ type: 'control', state: 'agent' }));
      viewer.send(JSON.stringify({ type: 'handback' }));
      expect(await handback).toMatchObject({ type: 'handoff' });
      const endedNotice = next(viewer);
      expired = true;
      upstream!.close(1000, 'session ended');
      expect(JSON.parse(await endedNotice)).toEqual({ type: 'ended' });
      await until(async () => (await getComputerSession(scope1.database, share.id))?.status === 'ended' ? true : undefined);
      expect((await fetch(`${scope1.origin}/s/${share.id}?access=${access}`)).status).toBe(410);
      expect((await fetch(`${scope1.origin}/s/${share.id}/last.jpg`)).status).toBe(404);
    } finally {
      for (const client of upstreamSockets.clients) client.close();
      await new Promise<void>((resolve) => upstreamSockets.close(() => resolve()));
      await new Promise<void>((resolve) => squire.close(() => resolve()));
    }
  }, 60_000);


  for (const navigation of [{ url: 'https://httpbin.org/post?custname=private' }, { origin: 'https://httpbin.org' }]) {
  }


  it('rejects share upstreams outside the trusted Squire tunnel hosts', async () => {
    const token = 'r'.repeat(43);
    for (const upstreamUrl of [
      'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.1/', 'http://[fdaa::1]/', 'http://x.internal/',
      'http://169.254.169.254/', 'https://127.0.0.1/', 'https://[fdaa::1]/', 'https://localhost/',
      'https://db.internal/', 'https://printer.local/', 'https://evil.example/', 'https://trycloudflare.com/',
      'https://faketrycloudflare.com/', `http://share.trycloudflare.com/s/${token}/`,
      `https://user:pass@share.trycloudflare.com/s/${token}/`, 'not a url',
    ]) {
      await expect(createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: `rejected-${upstreamUrl}`, upstreamUrl,
      }), upstreamUrl).rejects.toThrow('computer share URL is invalid');
    }
    const trusted = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'trusted-tunnel',
      upstreamUrl: `https://quiet-river-1.trycloudflare.com/s/${token}/`,
    });
    expect((await getComputerSession(scope1.database, trusted.id))?.upstream_url).toBe(`https://quiet-river-1.trycloudflare.com/s/${token}/`);
    expect((await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'trusted-body', upstreamUrl: 'body:',
    })).id).toBeTruthy();
    expect(trustedComputerShareUpstream(new URL(`https://share.squire.example/s/${token}/`))).toBe(false);
    expect(trustedComputerShareUpstream(new URL(`https://quiet-river-1.trycloudflare.com/s/${token}/`))).toBe(true);
    await scope1.database.query(`UPDATE computer_sessions SET status='ended' WHERE source_session_id IN ('trusted-tunnel','trusted-body')`);
  });


  it('appends every shared-computer observation even while an earlier item is being answered', async () => {
    const share=await createComputerSession(scope1.database,scope1.live,{
      roomId:ROOM,agentId:AGENT,sessionId:'activity-burst',upstreamUrl:'body:',
    });
    const observe=(name:string)=>systemLine(scope1.database,{
      roomId:ROOM,authorId:SYSTEM_IDENTITY_ID,subject:{kind:'system',name:'A person'},
      verb:'used',object:`the shared browser ${name}`,kind:'computer-session-activity',
      payload:{sessionId:share.id,activity:name},wakes:[AGENT],
    });
    const opened=await observe('viewer-opened');
    const initial=(await readAgentCommands(scope1.database,AGENT,ROOM)).commands;
    const first=initial.find(item=>item.sourceMessageId===opened.id)!;
    await startQueuedTurn(scope1.database,ROOM,AGENT,first.id);
    const pointer=await observe('pointer');
    const navigation=await observe('navigation '+ 'x'.repeat(17000));
    const rows=(await readAgentCommands(scope1.database,AGENT,ROOM)).commands
      .filter(item=>(item.source.systemEvent?.payload as {sessionId?:string})?.sessionId===share.id);
    expect(rows.map(item=>item.sourceMessageId)).toEqual([opened.id,pointer.id,navigation.id]);
    expect(rows[0]!.source.body).toBe(first.source.body);
    expect(rows[2]!.source.body).toContain('x'.repeat(17000));
    const daemon=new DaemonService(scope1.database,scope1.live,scope1.origin);
    for(const item of rows)await daemon.execute('postRoomMessage',{
      roomId:ROOM,requestId:item.id,text:`Observation answered: ${item.sourceMessageId}`,
    },AGENT);
    expect((await readAgentCommands(scope1.database,AGENT,ROOM)).commands
      .filter(item=>rows.some(row=>row.id===item.id))).toEqual([]);
    await endComputerSession(scope1.database,scope1.live,(await getComputerSession(scope1.database,share.id))!);
  });


  it('replays authorized HTML to the source machine that owns the preview cache', async () => {
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'machine-cache', upstreamUrl: 'body:',
    });
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const previous = process.env.FLY_MACHINE_ID;
    try {
      await scope1.database.query(`UPDATE computer_sessions SET relay_instance_id='source-machine' WHERE id=$1`, [share.id]);
      process.env.FLY_MACHINE_ID = 'other-machine';
      const denied = await fetch(`${scope1.origin}/s/${share.id}/`, { redirect: 'manual' });
      expect(denied.status).toBe(200);
      expect(denied.headers.get('fly-replay')).toBeNull();
      const replay = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`, { redirect: 'manual' });
      expect(replay.status).toBe(307);
      expect(replay.headers.get('fly-replay')).toBe('instance=source-machine');
    } finally {
      if (previous === undefined) delete process.env.FLY_MACHINE_ID;
      else process.env.FLY_MACHINE_ID = previous;
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    }
  });


  it('keeps one Squire tunnel and cached HTML/frame through five full-view reopenings beside a preview', async () => {
    let htmlReads = 0;
    const frame = JSON.stringify({ type: 'frame', data: Buffer.from('warm preview').toString('base64') });
    const squire = createServer((_request, response) => {
      htmlReads++;
      response.end('<!doctype html><head></head><body><script>const socket=new WebSocket(new URL("stream", location.href));</script></body>');
    });
    const streams = new WebSocketServer({ noServer: true });
    let tunnels = 0;
    let source: WebSocket | undefined;
    squire.on('upgrade', (request, socket, head) => streams.handleUpgrade(request, socket, head, (client) => {
      tunnels++;
      source = client;
      client.on('message', data => {
        const message = JSON.parse(data.toString());
        client.send(JSON.stringify({ type: 'control', state: message.type === 'release' ? 'agent' : 'human' }));
      });
      client.send(frame);
    }));
    await new Promise<void>((resolve) => squire.listen(0, '127.0.0.1', resolve));
    const share = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'warm-squire',
      upstreamUrl: `http://127.0.0.1:${(squire.address() as AddressInfo).port}/s/warm/`,
    }, testSquire);
    const access = await computerViewToken(scope1.database, share.id, HUMAN);
    const url = `${scope1.origin}/s/${share.id}/?access=${access}`;
    await fetch(url + '&preview=1');
    const preview = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}&preview=1`);
    const ready = next(preview);
    await opened(preview);
    expect(await ready).toBe(frame);
    try {
      for (let sample = 0; sample < 5; sample++) {
        const html = await fetch(url);
        expect(html.headers.get('server-timing')).toContain('cached');
        expect(await html.text()).toContain(`atob('${Buffer.from(frame).toString('base64')}')`);
        const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
        const cached = next(viewer);
        await opened(viewer);
        expect(await Promise.race([cached, new Promise((r) => setTimeout(() => r('no cached frame'), 1000))])).toBe(frame);
        const liveFrame = next(viewer);
        source!.send(frame);
        expect(await liveFrame).toBe(frame);
        const input = next(source!);
        viewer.send(JSON.stringify({ type: 'text', text: `sample ${sample}` }));
        expect(JSON.parse(await input)).toEqual({ type: 'text', text: `sample ${sample}` });
        viewer.close();
        await new Promise<void>((resolve) => viewer.once('close', resolve));
      }
      expect(tunnels).toBe(1);
      expect(htmlReads).toBe(1);
      // The upstream web canvas sends pointer; touch is the phone path.
      const pointerViewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(pointerViewer);
      const pointer = next(source!);
      pointerViewer.send(JSON.stringify({ type: 'pointer', phase: 'down', x: 0.5, y: 0.5 }));
      expect(JSON.parse(await pointer)).toMatchObject({ type: 'pointer' });
      await until(async () => (await scope1.database.query(
        `SELECT 1 FROM computer_session_events WHERE session_id=$1 AND name='input' AND detail='pointer'`, [share.id],
      )).rowCount ? true : undefined);
      const release = next(source!);
      pointerViewer.close();
      await new Promise<void>((resolve) => pointerViewer.once('close', resolve));
      expect(JSON.parse(await release)).toEqual({ type: 'release' });
      const blockedInput: string[] = [];
      source!.on('message', (data) => blockedInput.push(data.toString()));
      preview.send(JSON.stringify({ type: 'text', text: 'preview cannot control' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(blockedInput).toEqual([]);
      const warmViewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}&warm=1`);
      await opened(warmViewer);
      warmViewer.send(JSON.stringify({ type: 'text', text: 'hidden viewer' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(blockedInput).toEqual([]);
      warmViewer.send(JSON.stringify({ type: 'viewer-mode', interactive: true }));
      warmViewer.send(JSON.stringify({ type: 'text', text: 'visible viewer' }));
      await until(async () => blockedInput.length ? true : undefined);
      expect(JSON.parse(blockedInput[0]!)).toEqual({ type: 'text', text: 'visible viewer' });
      warmViewer.send(JSON.stringify({ type: 'viewer-mode', interactive: false }));
      warmViewer.send(JSON.stringify({ type: 'text', text: 'closed viewer' }));
      await until(async () => blockedInput.length >= 2 ? true : undefined);
      expect(blockedInput.map(value => JSON.parse(value))).toEqual([
        { type: 'text', text: 'visible viewer' }, { type: 'release' },
      ]);
      warmViewer.close();
      await new Promise<void>((resolve) => warmViewer.once('close', resolve));
      expect(tunnels).toBe(1);
    } finally {
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
      preview.close();
      for (const client of streams.clients) client.close();
      await new Promise<void>((resolve) => streams.close(() => resolve()));
      await new Promise<void>((resolve) => squire.close(() => resolve()));
    }
  });


  it('waits without a helper expiry timer until the server ends the share', async () => {
    const share=await createComputerSession(scope1.database,scope1.live,{roomId:ROOM,agentId:AGENT,sessionId:'squire-expiry',upstreamUrl:'body:'});
    const pending=waitForComputerHandback({serverBaseUrl:scope1.origin,shareId:share.id,daemonToken:'test-token',expiresAt:Date.now()+100});
    await endComputerSession(scope1.database,scope1.live,(await getComputerSession(scope1.database,share.id))!);
    expect(await pending).toEqual({type:'ended',events:[]});
  });


  it('delivers a screenshot when Chromium accepts screencast but emits no frames', async () => {
    const debuggerServer = createServer();
    const debuggerSockets = new WebSocketServer({ noServer: true });
    debuggerServer.on('upgrade', (request, socket, head) =>
      debuggerSockets.handleUpgrade(request, socket, head, (client) => debuggerSockets.emit('connection', client, request)));
    debuggerSockets.on('connection', (socket) => socket.on('message', (data) => {
      const command = JSON.parse(data.toString()) as { id: number; method: string };
      if (command.method === 'Page.captureScreenshot')
        socket.send(JSON.stringify({ id: command.id, result: { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') } }));
      else socket.send(JSON.stringify({ id: command.id, result: {} }));
    }));
    await new Promise<void>((resolve) => debuggerServer.listen(0, '127.0.0.1', resolve));
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'silent-cdp', upstreamUrl: 'body:',
      });
      const port = (debuggerServer.address() as AddressInfo).port;
      await shareChromiumPage({ page: { id: 'silent-cdp', type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/` },
        serverBaseUrl: scope1.origin, shareId: share.id, daemonToken: 'test-token', onEnded: async () => {} });
      const access = await computerViewToken(scope1.database, share.id, HUMAN);
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/ws?access=${access}`);
      const message = next(viewer);
      await opened(viewer);
      expect(JSON.parse(await message)).toMatchObject({ method: 'Page.screencastFrame', params: { data: '/9j/2Q==' } });
      viewer.close();
      for (const client of debuggerSockets.clients) client.close();
      await until(async () => (await getComputerSession(scope1.database, share.id))?.status === 'ended' ? true : undefined);
    } finally {
      for (const client of debuggerSockets.clients) client.close();
      await new Promise<void>((resolve) => debuggerSockets.close(() => resolve()));
      await new Promise<void>((resolve) => debuggerServer.close(() => resolve()));
    }
  });


  it('ends expired sessions on token mint, status read, and viewer load', async () => {
    const expiredShare = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'expired-on-open', upstreamUrl: 'body:',
      expiresAt: Date.now() - 1_000,
    });
    expect(await computerViewToken(scope1.database, expiredShare.id, HUMAN, scope1.live)).toBeNull();
    expect((await getComputerSession(scope1.database, expiredShare.id))?.status).toBe('ended');
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === expiredShare.messageId)?.computerSession?.status).toBe('ended');

    const expiringShare = await createComputerSession(scope1.database, scope1.live, {
      roomId: ROOM, agentId: AGENT, sessionId: 'expired-after-token', upstreamUrl: 'body:',
      expiresAt: Date.now() + 60_000,
    });
    const access = await computerViewToken(scope1.database, expiringShare.id, HUMAN, scope1.live);
    expect(access).toBeTruthy();
    await scope1.database.query(`UPDATE computer_sessions SET expires_at=now()-interval '1 second' WHERE id=$1`, [expiringShare.id]);
    const statusReply = await fetch(`${scope1.origin}/s/${expiringShare.id}/status?access=${access}`);
    expect(statusReply.status).toBe(200);
    expect(await statusReply.json()).toEqual({ status: 'ended' });
    expect((await getComputerSession(scope1.database, expiringShare.id))?.status).toBe('ended');
    expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === expiringShare.messageId)?.computerSession?.status).toBe('ended');
    const pageReply = await fetch(`${scope1.origin}/s/${expiringShare.id}/?access=${access}`);
    expect(pageReply.status).toBe(410);
    expect(await pageReply.text()).toContain("type:'computer-ended'");
  });


  it('ends Squire sessions on upstream 404/410, dead legacy 530 tunnels, and failed WS upgrades while signaling unavailable on retry', async () => {
    let mode: '503' | '410' | '530' | 'html-then-dead-ws' = '503';
    let wsDead = false;
    const squire = createServer((_request, response) => {
      if (mode === '503') { response.writeHead(503).end(); return; }
      if (mode === '410') { response.writeHead(410).end(); return; }
      if (mode === '530') { response.writeHead(530).end(); return; }
      if (wsDead) { response.writeHead(410).end(); return; }
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><head></head><body><div id="bar"></div><script>const socket=new WebSocket(new URL("stream", location.href));</script></body>');
    });
    squire.on('upgrade', (_request, socket) => {
      socket.write('HTTP/1.1 410 Gone\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
    });
    await new Promise<void>((resolve) => squire.listen(0, '127.0.0.1', resolve));
    const upstreamUrl = `http://127.0.0.1:${(squire.address() as AddressInfo).port}/s/${'d'.repeat(43)}/`;
    try {
      const retryShare = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-503-then-410', upstreamUrl,
        expiresAt: Date.now() + 60_000,
      }, testSquire);
      const retryAccess = await computerViewToken(scope1.database, retryShare.id, HUMAN, scope1.live);
      const retryReply = await fetch(`${scope1.origin}/s/${retryShare.id}/?access=${retryAccess}`);
      expect(retryReply.status).toBe(200);
      const retryHtml = await retryReply.text();
      expect(retryHtml).toContain('Try again');
      expect(retryHtml).toContain(`type:'computer-unavailable',id:'${retryShare.id}'`);
      expect((await getComputerSession(scope1.database, retryShare.id))?.status).toBe('live');

      mode = '410';
      const goneReply = await fetch(`${scope1.origin}/s/${retryShare.id}/?access=${retryAccess}`);
      expect(goneReply.status).toBe(410);
      expect(await goneReply.text()).toContain(`type:'computer-ended',id:'${retryShare.id}'`);
      expect((await getComputerSession(scope1.database, retryShare.id))?.status).toBe('ended');
      expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === retryShare.messageId)?.computerSession?.status).toBe('ended');

      mode = '530';
      const legacyShare = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-legacy-530', upstreamUrl,
      }, testSquire);
      const legacyAccess = await computerViewToken(scope1.database, legacyShare.id, HUMAN, scope1.live);
      const legacyReply = await fetch(`${scope1.origin}/s/${legacyShare.id}/?access=${legacyAccess}`);
      expect(legacyReply.status).toBe(410);
      expect((await getComputerSession(scope1.database, legacyShare.id))?.status).toBe('ended');

      mode = 'html-then-dead-ws';
      const wsShare = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-ws-410', upstreamUrl,
        expiresAt: Date.now() + 60_000,
      }, testSquire);
      const wsAccess = await computerViewToken(scope1.database, wsShare.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${wsShare.id}/?access=${wsAccess}`)).status).toBe(200);
      wsDead = true;
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${wsShare.id}/stream?access=${wsAccess}`);
      const endedNotice = next(viewer);
      await opened(viewer);
      expect(JSON.parse(await endedNotice)).toEqual({ type: 'ended' });
      await until(async () => (await getComputerSession(scope1.database, wsShare.id))?.status === 'ended' ? true : undefined);
      expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === wsShare.messageId)?.computerSession?.status).toBe('ended');
    } finally {
      await new Promise<void>((resolve) => squire.close(() => resolve()));
    }
  });


  it('Reproduction repro-squire-share-unavailable: proxies strict Squire 1.4.x single-use cookie, Origin/Cookie WS auth, viewport params, and reconnects without false 410', async () => {
    const cookieSecret = 'secret-squire-session-141';
    const gateway = await startStrictSquireGateway({ token: 'q'.repeat(43), cookieSecret });
    const unrecognized = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><head></head><body><div>Not a Squire viewer</div></body>');
    });
    await new Promise<void>((resolve) => unrecognized.listen(0, '127.0.0.1', resolve));
    try {
      // Unrecognized HTML still falls back to retry instead of serving raw HTML.
      const badShare = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-unrecognized-html',
        upstreamUrl: `http://127.0.0.1:${(unrecognized.address() as AddressInfo).port}/s/${'u'.repeat(43)}/`,
      }, testSquire);
      const badAccess = await computerViewToken(scope1.database, badShare.id, HUMAN, scope1.live);
      const badHtml = await (await fetch(`${scope1.origin}/s/${badShare.id}/?access=${badAccess}`)).text();
      expect(badHtml).toContain('Try again');
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, badShare.id))!);

      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-141-strict', upstreamUrl: gateway.url, title: 'Squire 1.4.x',
        expiresAt: Date.now() + 60_000,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);

      // Concurrent initial HTML loads must only redeem the single-use ticket once.
      const [firstReply, secondReply] = await Promise.all([
        fetch(`${scope1.origin}/s/${share.id}/?access=${access}&preview=1`),
        fetch(`${scope1.origin}/s/${share.id}/?access=${access}`),
      ]);
      expect(firstReply.status).toBe(200);
      expect(secondReply.status).toBe(200);
      expect(gateway.htmlReads).toBe(1);
      expect(gateway.uncookiedReplayCount).toBe(0);

      // Preview viewer connects with viewport params + Beeline params.
      const preview = new WebSocket(
        `${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?w=1280&h=800&dpr=2&m=1&kb=1&frameInput=1&access=${access}&preview=1&warm=1`,
      );
      await opened(preview);
      await until(async () => gateway.upstreams[0]);
      expect(gateway.upgradeLog).toHaveLength(1);
      expect(gateway.upgradeLog[0]?.origin).toBe(gateway.origin);
      expect(gateway.upgradeLog[0]?.cookie).toBe(`ts_share_session=${cookieSecret}`);
      const firstUpstreamParams = new URL(gateway.upgradeLog[0]!.url, gateway.origin).searchParams;
      expect(Object.fromEntries(firstUpstreamParams.entries())).toEqual({
        w: '1280', h: '800', dpr: '2', m: '1', kb: '1', frameInput: '1',
      });
      expect(firstUpstreamParams.has('access')).toBe(false);
      expect(firstUpstreamParams.has('preview')).toBe(false);
      expect(firstUpstreamParams.has('warm')).toBe(false);

      const frame1 = JSON.stringify({ type: 'frame', data: Buffer.from('frame-1').toString('base64') });
      const previewFrame = next(preview);
      gateway.upstreams[0]!.send(frame1);
      expect(await previewFrame).toBe(frame1);

      // Preview closes so viewers drop to zero; cached HTML & cookie must survive.
      preview.close();
      await new Promise<void>((resolve) => preview.once('close', resolve));
      await until(async () => gateway.upstreams[0]!.readyState === WebSocket.CLOSED ? true : undefined);

      const reopenHtml = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      expect(reopenHtml.status).toBe(200);
      expect(reopenHtml.headers.get('server-timing')).toContain('cached');
      expect(gateway.htmlReads).toBe(1);

      // Full viewer opens after zero-viewer gap and sends interactive input.
      const viewer = new WebSocket(
        `${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?w=1024&h=768&dpr=1&m=0&kb=1&frameInput=1&access=${access}&reconnected=1`,
      );
      const cachedFrame = next(viewer);
      await opened(viewer);
      expect(await cachedFrame).toBe(frame1);
      await until(async () => gateway.upstreams[1]);
      expect(gateway.upgradeLog).toHaveLength(2);
      expect(gateway.upgradeLog[1]?.origin).toBe(gateway.origin);
      expect(gateway.upgradeLog[1]?.cookie).toBe(`ts_share_session=${cookieSecret}`);
      const secondUpstreamParams = new URL(gateway.upgradeLog[1]!.url, gateway.origin).searchParams;
      expect(Object.fromEntries(secondUpstreamParams.entries())).toEqual({
        w: '1024', h: '768', dpr: '1', m: '0', kb: '1', frameInput: '1',
      });
      expect(secondUpstreamParams.has('access')).toBe(false);
      expect(secondUpstreamParams.has('reconnected')).toBe(false);

      const receivedInput = next(gateway.upstreams[1]!);
      viewer.send(JSON.stringify({ type: 'text', text: 'live input' }));
      expect(JSON.parse(await receivedInput)).toEqual({ type: 'text', text: 'live input' });

      // Transient upstream drop: status-check fetch MUST include Cookie so Squire returns 200 (not 410) and share stays live.
      const viewerClosed = new Promise<void>((resolve) => viewer.once('close', resolve));
      gateway.upstreams[1]!.close(1011, 'transient tunnel drop');
      await viewerClosed;
      expect(gateway.uncookiedReplayCount).toBe(0);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');

      // Reconnecting after transient drop succeeds with the preserved cookie.
      const reconnected = new WebSocket(
        `${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?w=1024&h=768&dpr=1&m=0&kb=1&frameInput=1&access=${access}&reconnected=1`,
      );
      await opened(reconnected);
      await until(async () => gateway.upstreams[2]);
      const frame2 = JSON.stringify({ type: 'frame', data: Buffer.from('frame-2').toString('base64') });
      const liveAfterDrop = next(reconnected);
      gateway.upstreams[2]!.send(frame2);
      expect(await liveAfterDrop).toBe(frame2);

      // Actual share end on Squire (410 even with valid cookie) ends the Beeline session.
      gateway.setEnded(true);
      const endedNotice = next(reconnected);
      gateway.upstreams[2]!.close(1000, 'session ended');
      expect(JSON.parse(await endedNotice)).toEqual({ type: 'ended' });
      await until(async () => (await getComputerSession(scope1.database, share.id))?.status === 'ended' ? true : undefined);
      expect(squireChannels.has(share.id)).toBe(false);
      expect(gateway.uncookiedReplayCount).toBe(0);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve) => unrecognized.close(() => resolve()));
    }
  }, 60_000);


  it('evicts abandoned Squire channel cache when the share expires without another request', async () => {
    const gateway = await startStrictSquireGateway({
      token: 'e'.repeat(43),
      cookieSecret: 'evict-expiry-cookie',
      frameOnConnect: Buffer.from('abandoned-frame').toString('base64'),
    });
    const refreshedGateway = await startStrictSquireGateway({
      token: 'f'.repeat(43),
      cookieSecret: 'refresh-expiry-cookie',
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-abandoned-expiry',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 450,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      const firstFrame = next(viewer);
      await opened(viewer);
      await firstFrame;
      expect(squireChannels.get(share.id)).toMatchObject({ upstreamCookie: 'ts_share_session=evict-expiry-cookie' });
      expect(squireChannels.get(share.id)?.html).toBeTruthy();
      expect(squireChannels.get(share.id)?.lastFrame).toBeTruthy();

      // Disconnect the last viewer and make no further requests; expiry must evict the cache.
      viewer.close();
      await new Promise<void>((resolve) => viewer.once('close', resolve));
      await until(async () => gateway.upstreams[0]?.readyState === WebSocket.CLOSED ? true : undefined);
      expect(squireChannels.has(share.id)).toBe(true);
      await until(async () => !squireChannels.has(share.id) ? true : undefined, 5_000);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
      expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === share.messageId)?.computerSession?.status).toBe('ended');

      // Extending expiry keeps the cache past the original deadline, then evicts at the new expiry.
      const extendedShare = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-refreshed-expiry',
        upstreamUrl: refreshedGateway.url, expiresAt: Date.now() + 250,
      }, testSquire);
      const extendedAccess = await computerViewToken(scope1.database, extendedShare.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${extendedShare.id}/?access=${extendedAccess}`)).status).toBe(200);
      await refreshComputerSession(scope1.database, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-refreshed-expiry',
        upstreamUrl: refreshedGateway.url, expiresAt: Date.now() + 800,
      });
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(squireChannels.has(extendedShare.id)).toBe(true);
      expect((await getComputerSession(scope1.database, extendedShare.id))?.status).toBe('live');
      await until(async () => !squireChannels.has(extendedShare.id) ? true : undefined, 5_000);
      expect((await getComputerSession(scope1.database, extendedShare.id))?.status).toBe('ended');
    } finally {
      await gateway.close();
      await refreshedGateway.close();
    }
  }, 30_000);


  it('closes a replacement Squire upstream socket when its last viewer leaves during a pending status check', async () => {
    let statusCheckStarted!: () => void;
    const statusCheckPending = new Promise<void>((resolve) => { statusCheckStarted = resolve; });
    let releaseStatusCheck!: () => void;
    const statusCheckGate = new Promise<void>((resolve) => { releaseStatusCheck = resolve; });
    const gateway = await startStrictSquireGateway({
      token: 'h'.repeat(43),
      cookieSecret: 'pending-status-cookie',
      holdStatusCheck: () => {
        statusCheckStarted();
        return statusCheckGate;
      },
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-pending-status-reconnect',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 60_000,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      expect((await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`)).status).toBe(200);

      // Viewer A attaches to the first upstream tunnel; drop it so its status check stays pending.
      const viewerA = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(viewerA);
      await until(async () => gateway.upstreams[0]);
      const viewerAClosed = new Promise<void>((resolve) => viewerA.once('close', resolve));
      gateway.upstreams[0]!.close(1011, 'transient drop');
      await statusCheckPending;

      // While status check is held open, Viewer B connects on a replacement tunnel and disconnects.
      const viewerB = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      await opened(viewerB);
      await until(async () => gateway.upstreams[1]);
      viewerB.close();
      await new Promise<void>((resolve) => viewerB.once('close', resolve));

      // Replacement upstream must close immediately even while Viewer A is still awaiting status check.
      await until(async () => gateway.upstreams[1]!.readyState === WebSocket.CLOSED ? true : undefined, 5_000);
      expect(squireChannels.get(share.id)?.upstreams.size).toBe(0);

      // Release status check: Viewer A closes cleanly, share stays live, zero upstream sockets remain.
      releaseStatusCheck();
      await viewerAClosed;
      await until(async () => squireChannels.get(share.id)?.viewers.size === 0 ? true : undefined, 5_000);
      expect(squireChannels.get(share.id)?.upstreams.size).toBe(0);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');

      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
      expect(squireChannels.has(share.id)).toBe(false);
    } finally {
      releaseStatusCheck();
      await gateway.close();
    }
  }, 30_000);


  it('does not race an idle probe against the first ticket redemption after an initial HTML failure', async () => {
    const previousIdleMs = squireExpiryConfig.idleMs;
    squireExpiryConfig.idleMs = 60;
    let holdStarted!: () => void;
    const holdPending = new Promise<void>((resolve) => { holdStarted = resolve; });
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => { releaseHold = resolve; });
    const framePayload = Buffer.from('redeemed-once-frame').toString('base64');
    const gateway = await startStrictSquireGateway({
      token: 'q'.repeat(43),
      cookieSecret: 'no-race-redemption-cookie',
      frameOnConnect: framePayload,
      onHtmlRequest: async (readCount) => {
        if (readCount === 1) return 502;
        if (readCount === 2) { holdStarted(); await holdGate; }
        return undefined;
      },
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-redemption-race',
        upstreamUrl: gateway.url,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);

      // Initial HTML load fails transiently; no background uncookied probe may fire while idle.
      const retryReply = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      expect(retryReply.status).toBe(200);
      expect(await retryReply.text()).toContain('computer-unavailable');
      expect(squireChannels.has(share.id)).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(gateway.htmlReads).toBe(1);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('live');

      // Viewer opens and upstream holds the redemption past idleMs while an idle timer also runs.
      const viewerLoad1 = fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      await holdPending;
      scheduleSquireChannelExpiry(scope1.database, scope1.live, share.id, null);
      const viewerLoad2 = fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(gateway.htmlReads).toBe(2);
      releaseHold();

      expect((await viewerLoad1).status).toBe(200);
      expect((await viewerLoad2).status).toBe(200);
      expect(gateway.uncookiedReplayCount).toBe(0);
      const viewer = new WebSocket(`${scope1.origin.replace('http:', 'ws:')}/s/${share.id}/stream?access=${access}`);
      const frame = next(viewer);
      await opened(viewer);
      expect(JSON.parse(await frame)).toEqual({ type: 'frame', data: framePayload });
      viewer.close();
      await new Promise<void>((resolve) => viewer.once('close', resolve));
      await endComputerSession(scope1.database, scope1.live, (await getComputerSession(scope1.database, share.id))!);
    } finally {
      releaseHold();
      squireExpiryConfig.idleMs = previousIdleMs;
      await gateway.close();
    }
  }, 30_000);

  it('ends a timed share after a transient first HTML failure without another viewer request', async () => {
    const gateway = await startStrictSquireGateway({
      token: 's'.repeat(43),
      cookieSecret: 'timed-first-fail-cookie',
      onHtmlRequest: () => 502,
    });
    try {
      const share = await createComputerSession(scope1.database, scope1.live, {
        roomId: ROOM, agentId: AGENT, sessionId: 'squire-timed-first-fail',
        upstreamUrl: gateway.url, expiresAt: Date.now() + 250,
      }, testSquire);
      const access = await computerViewToken(scope1.database, share.id, HUMAN, scope1.live);
      const reply = await fetch(`${scope1.origin}/s/${share.id}/?access=${access}`);
      expect(reply.status).toBe(200);
      expect(await reply.text()).toContain('computer-unavailable');
      await until(async () => !squireChannels.has(share.id) ? true : undefined, 5_000);
      expect((await getComputerSession(scope1.database, share.id))?.status).toBe('ended');
      expect((await scope1.phone.readRoom(ROOM, HUMAN))?.messages.find((m) => m.id === share.messageId)?.computerSession?.status).toBe('ended');
    } finally {
      await gateway.close();
    }
  }, 30_000);
});
