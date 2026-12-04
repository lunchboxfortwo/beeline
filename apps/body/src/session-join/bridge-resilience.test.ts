import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { createServer as httpServer, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { waitForProcessExit } from '../process-exit.js';
import { ensureBridge, notifyBridgeSessions, refreshJoinedSessionBridge } from './bridge.js';
import { readState, updateState } from './store.js';
import { recoveryCliBundleArgs } from '../../../../packages/scripts/recovery-cli-bundle.mjs';

const artifacts = mkdtempSync(join(tmpdir(), 'bridge-resilience-build-'));
const good = join(artifacts, 'good.mjs'), broken = join(artifacts, 'broken.mjs');
const fakeClock = join(artifacts, 'fake-clock.mjs');
beforeAll(() => {
  const args = recoveryCliBundleArgs(resolve('src/recovery-cli.ts'), good);
  execFileSync('npx', args, { stdio: 'pipe' });
  execFileSync('npx', recoveryCliBundleArgs(resolve('src/recovery-cli.ts'), broken)
    .filter((arg: string) => !arg.startsWith('--banner:')), { stdio: 'pipe' });
  writeFileSync(fakeClock, `import { mock } from 'node:test';
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      if (init?.method === 'POST' && new URL(url).pathname === '/mcp' &&
          JSON.parse(init.body).method === 'server/discover')
        process.send(Date.now());
      return fetch(url, init);
    };
    process.on('message', (elapsed) => {
      mock.timers.tick(elapsed);
      setImmediate(() => process.send('advanced'));
    });`);
}, 30_000);
afterAll(() => rmSync(artifacts, { recursive: true, force: true }));

const tenMinutes = 10 * 60_000;
const oneDay = 24 * 60 * 60_000;
type ReconnectBridge = {
  attempts: number[];
  streams: ServerResponse[];
  waitForLog: (text: string, count?: number) => Promise<void>;
  advance: (elapsed: number) => Promise<void>;
  deliver: (stream: ServerResponse, id: string) => Promise<void>;
  replaceBindingDuringFlush: (whileFlushing: () => Promise<void>) => Promise<void>;
  stop: () => Promise<void>;
};

async function withReconnectBridge(failures: number[], check: (bridge: ReconnectBridge) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'bridge-reconnect-'));
  const dir = join(home, 'beeline-sessions');
  const claudeConfig = join(home, '.claude');
  const socket = join(home, 'claude.sock');
  const logPath = join(dir, 'bridge.log');
  const messages: string[] = [];
  const streams: ServerResponse[] = [];
  const attempts: number[] = [];
  let requests = 0;
  let pendingSetup: ServerResponse | undefined;
  const http = httpServer((request, response) => {
    // Keep the real transport independent of mocked idle-socket timers.
    response.setHeader('connection', 'close');
    if (request.method === 'POST') {
      response.setHeader('content-type', 'application/json');
      let body = '';
      request.setEncoding('utf8').on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        if (JSON.parse(body).params?.name === 'setup_delivery') pendingSetup = response;
        else response.end(JSON.stringify({ result: { capabilities: { memberStreamV1: true } } }));
      });
      return;
    }
    if (failures.includes(++requests)) {
      request.socket.destroy();
      return;
    }
    streams.push(response);
    response.setHeader('content-type', 'application/x-ndjson');
    response.flushHeaders();
  });
  const receiver = createServer((peer) => {
    let text = '';
    peer.on('data', (chunk) => { text += chunk; });
    peer.on('end', () => { messages.push(JSON.parse(text).message.content); });
  });
  let child: ChildProcess | undefined;
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    receiver.listen(socket);
    await once(receiver, 'listening');
    const { port } = http.address() as { port: number };
    const key = `claude-code:${home}`;
    await updateState(dir, (state) => {
      state.sessions = [{ key, agent: 'claude-code', cwd: home, name: 'Claude',
        server: `http://127.0.0.1:${port}`, clientId: 'synthetic', accessToken: 'synthetic',
        cursor: '0', deliveredWakes: [], sessionId: 'reconnect', pid: process.pid,
        joinedAt: '', deliveryGeneration: 'bound-reconnect', deliveryMechanism: 'local' }];
    });
    mkdirSync(join(claudeConfig, 'sessions'), { recursive: true });
    writeFileSync(join(claudeConfig, 'sessions', `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId: 'reconnect', cwd: home, messagingSocketPath: socket,
    }));
    const running = spawn(process.execPath, ['--import', fakeClock, good, 'session', 'bridge'], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'),
        XDG_STATE_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig, BEELINE_SESSION_BUNDLE: good },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    child = running;
    const clock = new EventEmitter();
    running.on('message', (message) => {
      if (typeof message === 'number') attempts.push(message);
      else if (message === 'advanced') clock.emit('advanced');
    });
    await vi.waitFor(() => expect(streams).toHaveLength(1), { timeout: 3_000 });
    await check({
      attempts,
      streams,
      async waitForLog(text, count = 1) {
        await vi.waitFor(() => {
          expect(readFileSync(logPath, 'utf8').split(text).length - 1).toBeGreaterThanOrEqual(count);
        }, { timeout: 3_000 });
      },
      async advance(elapsed) {
        const advanced = once(clock, 'advanced', { signal: AbortSignal.timeout(3_000) });
        running.send(elapsed);
        await advanced;
      },
      async deliver(stream, id) {
        stream.write(JSON.stringify({ v: 1, type: 'delivery', deliveryId: `wake:${id}`,
          mentions: [], mentionCursor: '0', wakes: [{ id, address: 'synthetic-room',
            reason: 'supervision', text: id, createdAt: new Date().toISOString() }] }) + '\n');
        await vi.waitFor(() => expect(messages.some((message) => message.includes(id))).toBe(true));
      },
      async replaceBindingDuringFlush(whileFlushing) {
        // Clearing the delivery generation makes the serving loop wait for setup_delivery.
        await updateState(dir, ({ sessions }) => { delete sessions[0]!.deliveryGeneration; });
        await notifyBridgeSessions(dir);
        await vi.waitFor(() => expect(pendingSetup).toBeDefined());
        await updateState(dir, ({ sessions }) => { sessions[0]!.accessToken = 'replacement'; });
        try {
          await whileFlushing();
        } finally {
          const text = JSON.stringify({ data: { delivery: { generation: 'bound-replacement' } } });
          pendingSetup!.end(JSON.stringify({ result: { content: [{ type: 'text', text }] } }));
        }
      },
      async stop() {
        const exit = once(running, 'exit', { signal: AbortSignal.timeout(3_000) });
        running.kill('SIGTERM');
        expect(await exit).toEqual([0, null]);
      },
    });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      await exit;
    }
    for (const stream of streams) stream.destroy();
    http.closeAllConnections();
    await new Promise<void>((done) => http.close(() => done()));
    await new Promise<void>((done) => receiver.close(() => done()));
    rmSync(home, { recursive: true, force: true });
  }
}

it('resumes Claude delivery at the ten-minute retry and resets the attempt count on a frame', async () => {
  await withReconnectBridge([2], async ({ attempts, streams, waitForLog, advance, deliver }) => {
    await deliver(streams[0]!, 'before-drop');
    streams[0]!.destroy();
    await waitForLog('fetch failed');
    expect(attempts).toEqual([0, 0]);
    await advance(tenMinutes - 1);
    expect(attempts).toHaveLength(2);
    await advance(1);
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(attempts).toEqual([0, 0, tenMinutes]);
    expect(streams[1]!.destroyed).toBe(false);
    await deliver(streams[1]!, 'after-reconnect');
    await waitForLog('member stream reopened');

    streams[1]!.destroy();
    await vi.waitFor(() => expect(streams).toHaveLength(3));
    expect(attempts).toEqual([0, 0, tenMinutes, tenMinutes]);
    await deliver(streams[2]!, 'after-second-drop');
  });
});

it('tries a final reconnect one day after the second failure and then stops', async () => {
  await withReconnectBridge([2, 4], async ({ attempts, streams, waitForLog, advance, deliver }) => {
    await deliver(streams[0]!, 'before-exhaustion');
    streams[0]!.destroy();
    await waitForLog('fetch failed');
    expect(attempts).toEqual([0, 0]);
    await advance(tenMinutes);
    await vi.waitFor(() => expect(streams).toHaveLength(2));
    expect(attempts).toEqual([0, 0, tenMinutes]);
    // Successful headers alone do not reset the attempt count.
    const beforeSecondFailure = 60_000;
    await advance(beforeSecondFailure);
    streams[1]!.end();
    await waitForLog('member stream ended');
    await advance(oneDay - 1);
    expect(attempts).toHaveLength(3);
    await advance(1);
    await waitForLog('member stream retry limit reached');
    expect(attempts).toEqual([0, 0, tenMinutes, tenMinutes + beforeSecondFailure + oneDay]);
    await advance(2 * oneDay);
    expect(attempts).toHaveLength(4);
  });
});

it('cancels the pending member stream retry on SIGTERM', async () => {
  await withReconnectBridge([2], async ({ attempts, streams, waitForLog, advance, deliver, stop }) => {
    await deliver(streams[0]!, 'before-shutdown');
    streams[0]!.destroy();
    await waitForLog('fetch failed');
    await advance(tenMinutes - 1);
    await stop();
    expect(attempts).toEqual([0, 0]);
    await waitForLog('stopped: handoff or shutdown');
  });
});

it('gives a replacement binding a fresh retry count when the old final retry fires during flush', async () => {
  await withReconnectBridge([2, 3, 4], async ({ attempts, streams, waitForLog, advance, deliver, replaceBindingDuringFlush }) => {
    await deliver(streams[0]!, 'before-binding-change');
    streams[0]!.destroy();
    await waitForLog('fetch failed');
    await advance(tenMinutes);
    await waitForLog('fetch failed', 2);
    await advance(oneDay - 1);
    await replaceBindingDuringFlush(async () => {
      await advance(1);
      expect(attempts).toHaveLength(3);
    });

    // The replacement's first connection fails too. It must still get an immediate retry.
    await vi.waitFor(() => expect(streams).toHaveLength(2), { timeout: 3_000 });
    expect(streams[1]!.req.headers.authorization).toBe('Bearer replacement');
    expect(attempts).toEqual([0, 0, tenMinutes, tenMinutes + oneDay, tenMinutes + oneDay]);
    await deliver(streams[1]!, 'after-binding-change');
  });
});

const cases = [
  { dead: false, bad: false, hook: false }, { dead: false, bad: true, hook: false },
  { dead: true, bad: false, hook: false }, { dead: true, bad: true, hook: false },
  { dead: false, bad: false, hook: true },
];
for (const { dead, bad, hook } of cases) {
  it(`${dead ? 'dead' : 'serving'} bridge survives a ${bad ? 'node:assert-broken' : 'good'} ${hook ? 'SessionStart entry' : 'release'} with exactly-once wake delivery`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'bridge-resilience-'));
    const dir = join(home, 'beeline-sessions'); mkdirSync(dir);
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude') };
    const events = new EventEmitter();
    const streams: ServerResponse[] = [];
    const frames: object[] = [];
    const messages: string[] = [];
    let holdCandidate = false;
    let upgrading = false, lostStreamCoverage = false;
    const http = httpServer((request, response) => {
      if (request.method === 'POST') {
        request.resume(); response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ result: { capabilities: { memberStreamV1: true } } })); return;
      }
      streams.push(response);
      response.once('close', () => {
        if (upgrading && !dead && !streams.some(stream => !stream.destroyed && stream.headersSent)) lostStreamCoverage = true;
      });
      response.setHeader('content-type', 'application/x-ndjson');
      if (!holdCandidate) {
        response.flushHeaders();
        for (const frame of frames) response.write(JSON.stringify(frame) + '\n');
      }
      events.emit('stream');
    });
    http.listen(0, '127.0.0.1'); await once(http, 'listening');
    const address = http.address() as { port: number };
    const socket = join(home, 'claude.sock');
    const receiver = createServer(peer => {
      let text = ''; peer.on('data', chunk => { text += chunk; });
      peer.on('end', () => { messages.push(JSON.parse(text).message.content); events.emit('delivery'); });
    });
    receiver.listen(socket); await once(receiver, 'listening');
    const key = `claude-code:${home}`;
    await updateState(dir, state => { state.sessions = [{ key, agent: 'claude-code', cwd: home, name: 'Claude',
      server: `http://127.0.0.1:${address.port}`, clientId: 'synthetic', refreshToken: 'synthetic',
      accessToken: 'synthetic', accessExpiresAt: Date.now() + 3_600_000, cursor: '0', deliveredWakes: [],
      sessionId: 'resilience', pid: process.pid, joinedAt: '', deliveryGeneration: 'bound-resilience', deliveryMechanism: 'local' }]; });
    mkdirSync(join(env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });
    writeFileSync(join(env.CLAUDE_CONFIG_DIR, 'sessions', `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId: 'resilience', cwd: home, messagingSocketPath: socket,
    }));
    const pid = () => Number(readFileSync(join(dir, 'bridge.pid'), 'utf8'));
    const deliver = (id: number) => {
      const frame = { v: 1, type: 'delivery', deliveryId: `wake:${id}`, mentions: [], mentionCursor: '0',
        wakes: [{ id: `wake-${id}`, address: 'synthetic-room', reason: 'supervision', text: `proof-wake-${id}`, createdAt: new Date().toISOString() }] };
      frames.push(frame);
      for (const stream of streams) if (!stream.destroyed && stream.headersSent) stream.write(JSON.stringify(frame) + '\n');
    };
    const received = async (id: number) => {
      while (!messages.some(message => message.includes(`proof-wake-${id}`))) await once(events, 'delivery');
    };
    let hookProcess: ChildProcess | undefined;
    try {
      await refreshJoinedSessionBridge(good, env);
      await ensureBridge(dir, { node: process.execPath, bundle: join(dir, 'usebeeline.mjs') }, env);
      const old = pid();
      const retained = readFileSync(join(dir, 'usebeeline.mjs'));
      deliver(1); await received(1);
      if (dead) { process.kill(old); await waitForProcessExit(old); }
      const next = join(home, 'release.mjs');
      writeFileSync(next, bad ? readFileSync(broken) : Buffer.concat([retained, Buffer.from('\n// new release\n')]));
      holdCandidate = !bad;
      const connected = once(events, 'stream');
      upgrading = true;
      let refresh: Promise<void>;
      if (hook) {
        hookProcess = spawn(process.execPath, [next, 'session', 'hook', 'claude-code', 'session-start'], {
          env, stdio: ['pipe', 'ignore', 'inherit'],
        });
        hookProcess.stdin!.end('{}');
        refresh = once(hookProcess, 'exit').then(([code]) => { expect(code).toBe(0); });
      } else refresh = refreshJoinedSessionBridge(next, env);
      // Observe failure immediately so the deliberate rejection cannot escape.
      const result = refresh.then(() => undefined, error => error as Error);
      if (!bad) {
        await connected;
        expect(readFileSync(join(dir, 'usebeeline.mjs')).equals(retained)).toBe(true);
        if (!dead) expect(pid()).toBe(old);
        // While candidate startup is held, the old bridge still serves. When
        // dead, this wake is retained by the server and caught up on activation.
        deliver(2);
        if (!dead) { await received(2); expect(pid()).toBe(old); }
        const candidate = streams.at(-1)!;
        candidate.flushHeaders();
        // Replay duplicates deliberately: both connections saw this boundary.
        for (const frame of frames) candidate.write(JSON.stringify(frame) + '\n');
      }
      const failure = await result;
      if (bad) {
        expect(failure?.message).toMatch(/exited before read/);
        const log = readFileSync(join(dir, 'bridge.log'), 'utf8');
        expect(log).toContain('Dynamic require of "node:assert" is not supported');
        expect(readFileSync(join(dir, 'usebeeline.mjs')).equals(retained)).toBe(true);
        if (!dead) expect(pid()).toBe(old);
        expect(log).toContain('bridge upgrade failed:');
      } else {
        expect(failure).toBeUndefined(); expect(pid()).not.toBe(old);
        await received(2);
        expect(readFileSync(join(dir, 'usebeeline.mjs')).equals(readFileSync(next))).toBe(true);
      }
      deliver(3); await received(3);
      upgrading = false;
      expect(lostStreamCoverage).toBe(false);
      expect(readState(dir).sessions[0]?.deliveredWakes).toEqual(bad ? ['wake-1', 'wake-3'] : ['wake-1', 'wake-2', 'wake-3']);
      for (const id of bad ? [1, 3] : [1, 2, 3]) expect(messages.filter(message => message.includes(`proof-wake-${id}`))).toHaveLength(1);
      console.log(`PROOF ${dead ? 'dead' : 'serving'} + ${bad ? 'broken' : hook ? 'SessionStart' : 'good'}: wakes delivered exactly once; ${bad ? 'retained bundle preserved; failure logged' : 'new bundle owns bridge; handoff wake delivered'}`);
    } finally {
      upgrading = false;
      if (hookProcess && hookProcess.exitCode === null && hookProcess.signalCode === null) {
        const ended = once(hookProcess, 'exit'); hookProcess.kill(); await ended;
      }
      try { const current = pid(); process.kill(current); await waitForProcessExit(current); } catch { /* already exited */ }
      for (const stream of streams) stream.destroy();
      http.closeAllConnections();
      await new Promise<void>(done => http.close(() => done()));
      await new Promise<void>(done => receiver.close(() => done()));
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
}
