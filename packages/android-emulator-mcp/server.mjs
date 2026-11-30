import { createConnection } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { connectionAuthority } from './receipt.mjs';

const authority = connectionAuthority(process.env.BEELINE_RESOURCE_PUBLIC_KEY || '',
  (process.env.EMULATOR_AGENT_IDS || '').split(','));
const descriptions = {
  lease: 'Reserve one running emulator and return its ADB environment.',
  status: 'Count active leases and available running emulators.',
  release: 'Close this client’s lease and clear its port mappings.',
};
let socket;
let replies;
async function call(method) {
  if (!Object.hasOwn(descriptions, method)) throw new Error('Unknown tool');
  if (!socket || socket.destroyed) {
    socket = createConnection(process.env.EMULATOR_BROKER_SOCKET || '/run/beeline-emulator-private/control.sock');
    socket.on('error', () => socket.destroy());
    try {
      await once(socket, 'connect');
    } catch (error) {
      if (method === 'release') throw error;
      return { status: 'unavailable', reason: 'Emulator broker is offline' };
    }
    replies = createInterface({ input: socket })[Symbol.asyncIterator]();
  }
  socket.write(method + '\n');
  const reply = await replies.next();
  if (reply.done) throw new Error('Emulator broker disconnected');
  const result = JSON.parse(reply.value);
  if (result.error) throw new Error(result.error);
  return result;
}

const server = new Server({ name: 'android-emulator', version: '0.1.0' }, { capabilities: { tools: {}, experimental: { beelineResourceReceipt: { challenge: authority.challenge } } } });
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: Object.entries(descriptions).map(([name, description]) => ({
    name, description, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  })),
}));
let pending = Promise.resolve();
server.setRequestHandler(CallToolRequestSchema, async request => {
  if (!authority.allows(request.params.name, request.params._meta?.beelineResourceReceipt))
    throw new Error('A current resource grant is required');
  const result = pending.then(() => call(request.params.name));
  pending = result.catch(() => {});
  return { content: [{ type: 'text', text: JSON.stringify(await result) }] };
});
process.stdin.once('end', () => socket?.destroy());
await server.connect(new StdioServerTransport());
