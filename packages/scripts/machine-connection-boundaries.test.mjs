import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  inspectMachineConnectionSource,
  machineConnectionSites,
  judgeMachineSites,
  checkMachineConnections,
  mechanicalServerSinkMove,
} from './machine-connection-boundaries.mjs';

test('new helper timers fail, including aliases, promises, native deadlines, and generated child code', () => {
  for (const source of [
    'setTimeout(tick,1)',
    'setInterval(tick,1)',
    'globalThis["setTimeout"](tick,1)',
    'const later=setTimeout;later(tick,1)',
    'const {setTimeout:later}=globalThis;later(tick,1)',
    'schedule(setTimeout)',
    'socket.setTimeout(1,tick)',
    'import {setTimeout as pause} from "node:timers/promises";await pause(1)',
    'await import("node:timers/promises").then(timers=>timers.setTimeout(1))',
    'await AbortSignal.timeout(1)',
    'setImmediate(function again(){setImmediate(again)})',
    'export const child=`setInterval(tick,1)`',
  ])
    assert.ok(
      inspectMachineConnectionSource('apps/body/src/planted.ts', source).some((error) =>
        error.includes('timer'),
      ),
      source,
    );
  assert.deepEqual(
    inspectMachineConnectionSource('apps/body/src/event-owner.ts', 'socket.once("close",onClose)'),
    [],
  );
});

test('a second machine connection trigger cannot hide behind aliases or the trusted owner file', () => {
  for (const source of [
    'api.link.reconnectNow()',
    'const reconnect=machine.link.reconnectNow;reconnect()',
    'const {send}=api.link;send(frame)',
    'api.link["terminate"]()',
    'import {LiveLink as Other} from "./live-link.js";new Other(options)',
    'new WebSocket("wss://example.test/v1/phone/live")',
  ])
    assert.ok(inspectMachineConnectionSource('apps/body/src/planted.ts', source).length, source);
  assert.ok(
    inspectMachineConnectionSource(
      'apps/body/src/live-link.ts',
      'class LiveLink { extra(){this.#connect()} }',
    ).length,
  );
  const sites = machineConnectionSites(
    'apps/body/src/live-link.ts',
    'class LiveLink { extra(){this.#socket.send(frame)} }',
  );
  assert.ok(judgeMachineSites(sites, {}).length);
});

test('registration failures and request failures cannot evict a server machine', () => {
  assert.ok(
    inspectMachineConnectionSource(
      'apps/server/src/daemon-live.ts',
      'class DaemonAgentSession { failed(){this.evict("read failed")} }',
    ).length,
  );
});

test('sink inventory may only shrink', () => {
  const id = 'apps/body/src/live-link.ts::send::send';
  assert.ok(
    judgeMachineSites(
      new Map([[id, 2]]),
      { [id]: { count: 2, reason: 'new' } },
      { [id]: { count: 1, reason: 'old' } },
    ).length,
  );
});

test('the real tree checker rejects a planted second reconnect and timer', () => {
  const root = mkdtempSync(path.join(process.cwd(), '.machine-guard-'));
  try {
    mkdirSync(path.join(root, 'apps/body/src'), { recursive: true });
    mkdirSync(path.join(root, 'docs/architecture'), { recursive: true });
    writeFileSync(path.join(root, 'docs/architecture/machine-connection-sinks.json'), '{}');
    writeFileSync(path.join(root, 'apps/body/src/planted.ts'), 'export const innocent=true;');
    assert.deepEqual(checkMachineConnections(root), []);
    writeFileSync(
      path.join(root, 'apps/body/src/planted.ts'),
      'export function secondConnection(api){api.link.reconnectNow();setTimeout(()=>api.link.reconnectNow(),1)}',
    );
    const errors = checkMachineConnections(root);
    assert.ok(errors.some((error) => error.includes('timer')));
    assert.ok(errors.some((error) => error.includes('reconnect')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the sole warm countdown is pinned to AgentRunner.armIdle', () => {
  const file = 'apps/body/src/agent-runner.ts';
  assert.deepEqual(
    inspectMachineConnectionSource(file, 'class AgentRunner { armIdle(){setTimeout(stop,60000)} }'),
    [],
  );
  assert.ok(
    inspectMachineConnectionSource(
      file,
      'class AgentRunner { armIdle(){setTimeout(stop,60000);setTimeout(other,10)} }',
    ).length,
  );
  assert.ok(
    inspectMachineConnectionSource(file, 'class AgentRunner { extra(){setTimeout(stop,60000)} }')
      .length,
  );
});

test('the member stream retry delay has one timer in the session bridge', () => {
  const file = 'apps/body/src/session-join/bridge.ts';
  const retry = 'function scheduleMemberStreamRetry(signal, retry) { setTimeout(retry, 3000); }';
  assert.deepEqual(inspectMachineConnectionSource(file, retry), []);
  for (const source of [
    'function scheduleMemberStreamRetry() { setTimeout(retry, 3000); setTimeout(retry, 3000); }',
    `${retry} function extra() { setTimeout(retry, 3000); }`,
    `function outer() { ${retry} }`,
  ])
    assert.ok(inspectMachineConnectionSource(file, source).some((error) => error.includes('timer')));
  assert.ok(inspectMachineConnectionSource('apps/body/src/planted.ts', retry).length);
});

test('the granted-command limit is pinned to one timer in grantCommandLimit (D3)', () => {
  const file = 'apps/body/src/grant-runner.ts';
  const limit = 'function grantCommandLimit(ms, kill) { return setTimeout(kill, ms); }';
  assert.deepEqual(inspectMachineConnectionSource(file, limit), []);
  for (const source of [
    'function grantCommandLimit(ms, kill) { setTimeout(warn, 1); return setTimeout(kill, ms); }',
    `${limit} function retry() { setTimeout(run, 1000); }`,
    'class Runner { grantCommandLimit(ms, kill) { return setTimeout(kill, ms); } }',
    'function outer() { function grantCommandLimit(ms, kill) { return setTimeout(kill, ms); } }',
  ])
    assert.ok(inspectMachineConnectionSource(file, source).length, source);
  assert.ok(inspectMachineConnectionSource('apps/body/src/other.ts', limit).length);
});

test('the machine heartbeat is pinned to one interval in LiveLink', () => {
  const file = 'apps/body/src/live-link.ts';
  const heartbeat = 'class LiveLink { #connect() { setInterval(probe, 15000); } }';
  assert.deepEqual(inspectMachineConnectionSource(file, heartbeat), []);
  for (const source of [
    heartbeat.replace('setInterval', 'setTimeout'),
    heartbeat.replace('#connect', 'extra'),
    heartbeat.replace('LiveLink', 'Other'),
    heartbeat.replace('setInterval', 'globalThis.setInterval'),
    heartbeat.replace('setInterval(probe, 15000);', 'setInterval(probe, 15000); setInterval(extra, 1);'),
  ])
    assert.ok(inspectMachineConnectionSource(file, source).length, source);
});

test('an update attempt owns no timeout', () => {
  const file = 'apps/body/src/managed-update.ts';
  assert.ok(
    inspectMachineConnectionSource(
      file,
      'class ReleaseTransaction { begin(){setTimeout(abandon,180000)} }',
    ).length,
  );
  assert.ok(
    inspectMachineConnectionSource(
      file,
      'class ReleaseTransaction { idleChanged(){setTimeout(retry,180000)} }',
    ).length,
  );
});

test('server shutdown sinks follow only an unchanged mechanical owner move', () => {
  const before =
    'export function createBeelineServer(){ for(const client of webSockets.clients) client.terminate(); webSockets.close(); }';
  assert.equal(mechanicalServerSinkMove(before, before), true);
  assert.equal(
    mechanicalServerSinkMove(before, before.replace('webSockets.close()', 'other.close()')),
    false,
  );
  assert.equal(
    mechanicalServerSinkMove(
      before,
      before.replace('webSockets.close()', 'webSockets.close(); webSockets.close()'),
    ),
    false,
  );
  assert.equal(
    mechanicalServerSinkMove(before, before.replace('createBeelineServer', 'extra')),
    false,
  );
  const id = 'apps/server/src/server-create-beeline-server.ts::createBeelineServer::close';
  const inventory = { [id]: { count: 1, reason: 'shutdown' } };
  const baseline = {
    'apps/server/src/server.ts::createBeelineServer::close': { count: 1, reason: 'shutdown' },
  };
  assert.ok(judgeMachineSites(new Map([[id, 1]]), inventory, baseline).length);
  assert.deepEqual(judgeMachineSites(new Map([[id, 1]]), inventory, baseline, true), []);
  assert.ok(
    judgeMachineSites(
      new Map([[id, 2]]),
      { [id]: { count: 2, reason: 'shutdown' } },
      baseline,
      true,
    ).length,
  );
});

test('former local observers own no progress or expiry timers', () => {
  for (const [file, owner] of [
    ['machine-control.ts', 'askMachine'],
    ['kernel-lock.ts', 'withKernelLock'],
    ['update-progress.ts', 'progress'],
    ['wait.ts', 'ask'],
    ['update-download.ts', 'downloadBytes'],
    ['managed-update.ts', 'begin'],
  ]) {
    const source = `function ${owner}(){setInterval(progress,5000);setTimeout(expire,30000)}`;
    assert.ok(inspectMachineConnectionSource('apps/body/src/' + file, source).length);
  }
});
