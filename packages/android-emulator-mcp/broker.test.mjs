import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { broker } from './broker.mjs';
import { frame, readBytes, readFrame } from './adb.mjs';

test('stdio clients lease isolated devices and release clean lanes', { timeout: 15000 }, async t => {
  const serials = ['emulator-5554', 'emulator-5556'];
  const forwards = new Map();
  const reverses = new Set();
  const adbClient = process.env.TEST_ADB_CLIENT;
  const run = promisify(execFile);
  const version = adbClient ? (await run(adbClient, ['version'])).stdout.match(/version 1\.0\.(\d+)/)?.[1] : '41';
  assert.ok(version);
  let online = true;
  async function handle(socket) {
    const service = await readFrame(socket);
    if (service === 'host:version') {
      socket.end(Buffer.concat([Buffer.from('OKAY'), frame(Number(version).toString(16).padStart(4, '0'))]));
    } else if (serials.some(serial => service === 'host-serial:' + serial + ':features')) {
      socket.end(Buffer.concat([Buffer.from('OKAY'), frame('')]));
    } else if (service.startsWith('host:devices')) {
      const listing = online ? serials.map(s => s + '\tdevice').concat('emulator-5558\toffline', 'phone\tdevice').join('\n') : '';
      socket.end(Buffer.concat([Buffer.from('OKAY'), frame(listing)]));
    } else if (service === 'host:list-forward') {
      socket.end(Buffer.concat([Buffer.from('OKAY'), frame([...forwards].map(([s, f]) => s + ' ' + f + ' tcp:8000').join('\n'))]));
    } else if (service.includes(':killforward:')) {
      const [, serial, , ...endpoint] = service.split(':');
      assert.equal(forwards.get(serial), endpoint.join(':'));
      forwards.delete(serial);
      socket.end('OKAYOKAY');
    } else {
      const serial = service.split(':').at(-1);
      assert.ok(serials.includes(serial), service);
      socket.write('OKAY');
      if (service.startsWith('host:tport:serial:')) socket.write(Buffer.alloc(8));
      else assert.equal(service, 'host:transport:' + serial);
      const deviceService = await readFrame(socket);
      if (deviceService === 'reverse:killforward-all') {
        reverses.delete(serial);
        socket.end('OKAYOKAY');
      } else if (deviceService.startsWith('reverse:forward:')) {
        reverses.add(serial);
        socket.end('OKAYOKAY');
      } else {
        assert.ok(['shell:id', 'exec:id'].includes(deviceService), deviceService);
        socket.end('OKAY' + serial);
      }
    }
  }
  const adb = createServer(socket => handle(socket).catch(error => { socket.destroy(); throw error; }));
  adb.listen(0, '127.0.0.1');
  await once(adb, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'lease-'));
  const path = join(dir, 'broker.sock');
  const coordinator = broker(adb.address().port, 800);
  coordinator.listen(path);
  await once(coordinator, 'listening');
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    coordinator.close();
    adb.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function connect() {
    const client = new Client({ name: 'fixture', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL('./server.mjs', import.meta.url))],
      env: { EMULATOR_BROKER_SOCKET: path },
    }));
    clients.push(client);
    const call = async name => JSON.parse((await client.callTool({ name, arguments: {} })).content[0].text);
    call.closeClient = () => client.close();
    return call;
  }
  const [first, second, third] = await Promise.all([connect(), connect(), connect()]);
  const [a, b] = await Promise.all([first('lease'), second('lease')]);
  assert.deepEqual(new Set([a.serial, b.serial]), new Set(serials));
  assert.deepEqual(await first('lease'), a);
  assert.equal(a.env.ADB_SERVER_SOCKET, 'tcp:127.0.0.1:' + a.adbPort);
  assert.deepEqual(await third('lease'), { status: 'busy', active: 2 });
  for (const lease of [a, b]) {
    if (adbClient) {
      const { stdout } = await run(adbClient, ['devices'], { env: { ...process.env, ...lease.env } });
      assert.ok(stdout.includes(lease.serial + '\tdevice'));
      assert.ok(!stdout.includes(serials.find(serial => serial !== lease.serial)));
      const env = { ...process.env, ...lease.env };
      const identity = await run(adbClient, ['exec-out', 'id'], { env });
      assert.equal(identity.stdout, lease.serial);
      await run(adbClient, ['reverse', 'tcp:8081', 'tcp:8081'], { env });
      assert.ok(reverses.has(lease.serial));
    }
    for (const service of ['host:devices', 'host:devices-l']) {
      const socket = createConnection(lease.adbPort, '127.0.0.1');
      socket.write(frame(service));
      assert.equal((await readBytes(socket, 4)).toString(), 'OKAY');
      assert.equal(await readFrame(socket), lease.serial + '\tdevice\n');
      socket.destroy();
    }
    for (const selector of ['host:transport-any', 'host:tport:any']) {
      const socket = createConnection(lease.adbPort, '127.0.0.1');
      socket.write(Buffer.concat([frame(selector), frame('shell:id')]));
      assert.equal((await readBytes(socket, 4)).toString(), 'OKAY');
      if (selector.includes('tport')) await readBytes(socket, 8);
      assert.equal((await readBytes(socket, 4)).toString(), 'OKAY');
      assert.equal((await readBytes(socket, lease.serial.length)).toString(), lease.serial);
      socket.destroy();
    }
    const other = serials.find(s => s !== lease.serial);
    for (const denied of ['host:transport:' + other, 'host:tport:serial:' + other, 'host-serial:' + other + ':get-state', 'host:kill']) {
      const socket = createConnection(lease.adbPort, '127.0.0.1');
      socket.write(frame(denied));
      assert.equal((await readBytes(socket, 4)).toString(), 'FAIL');
      socket.destroy();
    }
  }
  forwards.set(a.serial, 'tcp:1234');
  forwards.set(b.serial, 'tcp:1235');
  reverses.add(a.serial).add(b.serial);
  assert.equal((await first('release')).status, 'released');
  assert.deepEqual([...forwards.keys()], [b.serial]);
  assert.deepEqual([...reverses], [b.serial]);
  assert.equal((await third('lease')).serial, a.serial);
  // Closing the stdio connection tears down its Unix control connection.
  await second.closeClient();
  for (let attempt = 0; attempt < 30 && reverses.has(b.serial); attempt++) await delay(10);
  assert.equal(reverses.has(b.serial), false);
  reverses.add(a.serial);
  await delay(1700);
  assert.equal(reverses.size, 0);
  assert.deepEqual(await first('status'), { status: 'ok', active: 0, available: 2 });
  online = false;
  assert.deepEqual(await first('lease'), { status: 'unavailable', active: 0 });
});
