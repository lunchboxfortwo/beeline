import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';

export function frame(value) {
  const body = Buffer.from(value);
  return Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, '0')), body]);
}

// Keep unread bytes on the socket, including data pipelined behind a service request.
export async function readBytes(socket, size) {
  const parts = [];
  while (size > 0) {
    const chunk = socket.read(Math.min(size, socket.readableLength || size));
    if (chunk) {
      parts.push(chunk);
      size -= chunk.length;
      continue;
    }
    if (socket.destroyed || socket.readableEnded) throw new Error('ADB connection ended');
    await new Promise((resolve, reject) => {
      const ready = () => { cleanup(); resolve(); };
      const ended = () => { cleanup(); reject(new Error('ADB connection ended')); };
      const cleanup = () => {
        socket.off('readable', ready);
        socket.off('close', ended);
        socket.off('end', ended);
      };
      socket.once('readable', ready).once('close', ended).once('end', ended);
    });
  }
  return Buffer.concat(parts);
}

export async function readFrame(socket) {
  const header = (await readBytes(socket, 4)).toString('latin1');
  if (!/^[\da-f]{4}$/i.test(header)) throw new Error('Invalid ADB frame');
  return (await readBytes(socket, parseInt(header, 16))).toString();
}

async function okay(socket, service) {
  socket.write(frame(service));
  const status = (await readBytes(socket, 4)).toString();
  if (status === 'FAIL') throw new Error(await readFrame(socket));
  if (status !== 'OKAY') throw new Error('Invalid ADB response');
}

function upstream(port) {
  const socket = createConnection(typeof port === 'string' ? { path: port } : { host: '127.0.0.1', port });
  socket.on('error', () => socket.destroy());
  socket.setTimeout(5000, () => socket.destroy());
  return socket;
}

export async function devices(port, long = false) {
  const socket = upstream(port);
  try {
    await okay(socket, long ? 'host:devices-l' : 'host:devices');
    return (await readFrame(socket)).split('\n').filter(line => /^emulator-\d+\s+device(?:\s|$)/.test(line));
  } finally { socket.destroy(); }
}

export async function clearMappings(port, serial) {
  // ADB's host killforward-all ignores the selected transport.
  const listing = upstream(port);
  let rules;
  try {
    await okay(listing, 'host:list-forward');
    rules = (await readFrame(listing)).split('\n');
  } finally { listing.destroy(); }
  for (const rule of rules) {
    const [device, local] = rule.trim().split(/\s+/);
    if (device !== serial || !local) continue;
    const forward = upstream(port);
    try {
      await okay(forward, `host-serial:${serial}:killforward:${local}`);
      if ((await readBytes(forward, 4)).toString() !== 'OKAY') throw new Error('Forward cleanup failed');
    } finally { forward.destroy(); }
  }
  const reverse = upstream(port);
  try {
    await okay(reverse, `host:transport:${serial}`);
    await okay(reverse, 'reverse:killforward-all');
    if ((await readBytes(reverse, 4)).toString() !== 'OKAY') throw new Error('Reverse cleanup failed');
  } finally { reverse.destroy(); }
}

export async function openProxy(port, serial, touch) {
  const peers = new Set();
  const server = createServer(client => {
    peers.add(client);
    client.on('error', () => client.destroy());
    client.on('close', () => peers.delete(client));
    serve(client).catch(error => {
      if (!client.destroyed) client.end(Buffer.concat([Buffer.from('FAIL'), frame(error.message)]));
    });
  });
  async function serve(client) {
    const service = await readFrame(client);
    touch();
    if (service === 'host:devices' || service === 'host:devices-l') {
      const lines = (await devices(port, service.endsWith('-l'))).filter(line => line.split(/\s/)[0] === serial);
      client.end(Buffer.concat([Buffer.from('OKAY'), frame(lines.map(line => line + '\n').join(''))]));
      return;
    }
    const transport = service === 'host:transport-any' || service === `host:transport:${serial}`;
    const tport = service === 'host:tport:any' || service === `host:tport:serial:${serial}`;
    const prefix = `host-serial:${serial}:`;
    const query = service.startsWith(prefix) ? service.slice(prefix.length) : '';
    let request;
    if (transport) request = `host:transport:${serial}`;
    else if (tport) request = `host:tport:serial:${serial}`;
    else if (service === 'host:version' || service === 'host:host-features') request = service;
    else if (service === 'host:features') request = prefix + 'features';
    else if (['features', 'get-state', 'get-serialno', 'get-devpath'].includes(query)) request = service;
    else throw new Error('Service unavailable on this lease');

    const remote = upstream(port);
    client.once('close', () => remote.destroy());
    try {
      await okay(remote, request);
      client.write('OKAY');
      if (tport) client.write(await readBytes(remote, 8));
      if (transport || tport) {
        const deviceService = await readFrame(client);
        if (!/^(?:shell(?:,[^:]*)?|exec|sync|abb|abb_exec|jdwp|track-jdwp|reverse|localabstract|tcp):/.test(deviceService))
          throw new Error('Device service unavailable on this lease');
        await okay(remote, deviceService);
        client.write('OKAY');
      } else {
        client.end(frame(await readFrame(remote)));
        remote.destroy();
        return;
      }
      remote.setTimeout(0);
      remote.on('data', touch);
      client.on('data', touch);
      remote.once('close', () => client.end());
      remote.pipe(client);
      client.pipe(remote);
    } catch (error) {
      remote.destroy();
      throw error;
    }
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    close() {
      server.close();
      for (const socket of peers) socket.destroy();
    },
  };
}
