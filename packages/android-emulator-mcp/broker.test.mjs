import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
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
  const dir = await mkdtemp(join(tmpdir(), 'lease-'));
  const serviceDir = join(dir, 'private');
  await mkdir(serviceDir, { mode: 0o700 });
  const raw = join(serviceDir, 'adb.sock');
  adb.listen(raw);
  await once(adb, 'listening');
  const path = join(serviceDir, 'control.sock');
  const coordinator = broker(raw, 2000);
  coordinator.listen(path);
  await once(coordinator, 'listening');
  const agentId = '1'.repeat(64);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const gatewayEnv = {
    EMULATOR_BROKER_SOCKET: path, EMULATOR_AGENT_IDS: agentId,
    BEELINE_RESOURCE_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
  const gatewayPath = join(dir, 'public.sock');
  const entry = fileURLToPath(new URL('./server.mjs', import.meta.url));
  const gateway = createServer(peer => {
    const child = spawn(process.execPath, [entry], { env: gatewayEnv, stdio: [peer, peer, 'inherit'] });
    peer.destroy();
    child.on('error', error => assert.fail(error.message));
  });
  gateway.listen(gatewayPath);
  await once(gateway, 'listening');
  const isolate = process.env.TEST_EMULATOR_ISOLATION === '1';
  // In a root-run disposable fixture, apply the production directory permissions
  // to a different client UID. The unprivileged variant uses a private mount.
  const splitUid = isolate && process.getuid() === 0;
  const agent = splitUid ? ['setpriv', '--reuid=65534', '--regid=65534', '--clear-groups', '--']
    : ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
        '--unshare-pid', '--tmpfs', serviceDir, '--'];
  if (splitUid) {
    await chmod(dir, 0o755);
    await chmod(gatewayPath, 0o666);
  }
  const runAsAgent = (cmd, args, options) => isolate
    ? run(agent[0], [...agent.slice(1), cmd, ...args], options) : run(cmd, args, options);
  if (isolate) {
    for (const address of [raw, path]) {
      await runAsAgent(process.execPath, ['--input-type=module', '-e',
        `import {createConnection} from 'node:net';
        const peer = createConnection(process.argv[1]);
        peer.on('connect', () => { peer.destroy(); process.exitCode = 1; });
        peer.on('error', error => { if (!['ENOENT', 'EACCES'].includes(error.code)) throw error; });`, address]);
    }
  }
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(c => c.close()));
    gateway.close();
    coordinator.close();
    adb.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function connect() {
    const client = new Client({ name: 'fixture', version: '1' });
    const relay = ['socat', 'STDIO', 'UNIX-CONNECT:' + gatewayPath];
    const transport = isolate ? [...agent, ...relay] : [process.execPath, entry];
    await client.connect(new StdioClientTransport({
      command: transport[0], args: transport.slice(1), env: isolate ? {} : gatewayEnv,
    }));
    clients.push(client);
    const challenge = client.getServerCapabilities().experimental.beelineResourceReceipt.challenge;
    const issue = (operation, fields) => {
      const claim = { protocol: 'beeline-resource-call-v1', agentId, target: 'android-emulator', operation,
        challenge, expires: Date.now() + 30000, id: randomUUID(), ...fields };
      const payload = Buffer.from(JSON.stringify(claim)).toString('base64url');
      return payload + '.' + sign(null, Buffer.from(payload), privateKey).toString('base64url');
    };
    const invoke = (name, receipt) => client.callTool({ name, arguments: {}, _meta: { beelineResourceReceipt: receipt } });
    const call = async name => JSON.parse((await invoke(name, issue(name))).content[0].text);
    call.invoke = invoke;
    call.issue = issue;
    call.closeClient = () => client.close();
    return call;
  }
  const [first, second, third] = await Promise.all([connect(), connect(), connect()]);
  for (const invalid of [undefined, 'invalid', first.issue('status'), second.issue('lease'),
    first.issue('lease', { target: 'other-resource' }),
    first.issue('lease', { expires: Date.now() - 1 }), first.issue('lease', { agentId: '2'.repeat(64) })]) {
    await assert.rejects(first.invoke('lease', invalid), /current resource grant/);
  }
  const singleUse = first.issue('status');
  assert.equal((await first.invoke('status', singleUse)).isError, undefined);
  await assert.rejects(first.invoke('status', singleUse), /current resource grant/);
  const [a, b] = await Promise.all([first('lease'), second('lease')]);
  assert.deepEqual(new Set([a.serial, b.serial]), new Set(serials));
  assert.deepEqual(await first('lease'), a);
  assert.equal(a.env.ADB_SERVER_SOCKET, 'tcp:127.0.0.1:' + a.adbPort);
  assert.deepEqual(await third('lease'), { status: 'busy', active: 2 });
  for (const lease of [a, b]) {
    if (adbClient) {
      const { stdout } = await runAsAgent(adbClient, ['devices'], { env: { ...process.env, ...lease.env } });
      assert.ok(stdout.includes(lease.serial + '\tdevice'));
      assert.ok(!stdout.includes(serials.find(serial => serial !== lease.serial)));
      const env = { ...process.env, ...lease.env };
      const identity = await runAsAgent(adbClient, ['exec-out', 'id'], { env });
      assert.equal(identity.stdout, lease.serial);
      await runAsAgent(adbClient, ['reverse', 'tcp:8081', 'tcp:8081'], { env });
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
  await delay(4100);
  assert.equal(reverses.size, 0);
  assert.deepEqual(await first('status'), { status: 'ok', active: 0, available: 2 });
  online = false;
  assert.deepEqual(await first('lease'), { status: 'unavailable', active: 0 });
});
