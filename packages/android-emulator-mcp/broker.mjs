import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { clearMappings, devices, openProxy } from './adb.mjs';

export function broker(port, ttl) {
  const lanes = new Map();
  let pending = Promise.resolve();
  const enqueue = fn => {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result;
  };
  async function release(owner) {
    const lane = lanes.get(owner);
    if (!lane) return { status: 'released' };
    lane.proxy.close();
    lanes.delete(owner);
    // Every acquisition also cleans first, even after a broker crash or failed release.
    await clearMappings(port, lane.serial);
    return { status: 'released' };
  }
  async function call(owner, method) {
    if (method === 'release') return release(owner);
    if (!['status', 'lease'].includes(method)) throw new Error('Unknown lease operation');
    const held = lanes.get(owner);
    if (method === 'lease' && held) {
      held.lastUsed = Date.now();
      return held.result;
    }
    const active = lanes.size;
    let lines;
    try { lines = await devices(port); }
    catch { return { status: 'unavailable', active }; }
    const occupied = new Set([...lanes.values()].map(lane => lane.serial));
    const available = lines.map(line => line.split(/\s/)[0]).filter(serial => !occupied.has(serial));
    if (method === 'status') return { status: 'ok', active, available: available.length };
    for (const serial of available) {
      try { await clearMappings(port, serial); } catch { continue; }
      const lane = { serial, lastUsed: Date.now() };
      lane.proxy = await openProxy(port, serial, () => { lane.lastUsed = Date.now(); });
      const adbPort = lane.proxy.port;
      lane.result = {
        status: 'leased', serial, adbHost: '127.0.0.1', adbPort,
        env: { ANDROID_SERIAL: serial, ADB_SERVER_SOCKET: `tcp:127.0.0.1:${adbPort}` },
        adbCommandPrefix: ['adb', '-H', '127.0.0.1', '-P', String(adbPort), '-s', serial],
      };
      lanes.set(owner, lane);
      return lane.result;
    }
    return { status: !available.length && lines.length ? 'busy' : 'unavailable', active };
  }
  const server = createServer(owner => {
    owner.on('error', () => owner.destroy());
    createInterface({ input: owner }).on('line', method => {
      enqueue(() => call(owner, method)).then(
        result => owner.write(JSON.stringify(result) + '\n'),
        error => owner.write(JSON.stringify({ error: error.message }) + '\n'),
      );
    });
    owner.once('close', () => enqueue(() => release(owner)).catch(error => console.error(error.message)));
  });
  const timer = setInterval(() => {
    for (const [owner, lane] of lanes) {
      if (Date.now() - lane.lastUsed >= ttl) enqueue(async () => {
        if (lanes.get(owner) === lane && Date.now() - lane.lastUsed >= ttl) await release(owner);
      }).catch(error => console.error(error.message));
    }
  }, Math.min(ttl, 10000)).unref();
  server.once('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.ANDROID_ADB_SERVER_PORT || 5037);
  const ttl = Number(process.env.EMULATOR_LEASE_IDLE_MS || 900000);
  if (!Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('Invalid lease idle duration');
  // systemd owns the Unix listener and serializes broker activation.
  broker(process.env.EMULATOR_ADB_SOCKET || port, ttl).listen({ fd: 3 });
}
