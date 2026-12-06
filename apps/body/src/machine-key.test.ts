import { createPublicKey, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type WebSocket from 'ws';
import { afterEach, expect, it } from 'vitest';
import { MACHINE_PROOF_CONTEXT, readMachineKey } from './machine-key.js';
import { MachineLink } from './machine-link.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it('creates one private machine key and signs challenges the registered public key verifies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'machine-key-'));
  roots.push(root);
  const first = (await readMachineKey({ XDG_CONFIG_HOME: root }))!;
  const again = (await readMachineKey({ XDG_CONFIG_HOME: root }))!;
  expect(again.publicKey).toBe(first.publicKey);
  expect((await stat(join(root, 'beeline', 'machine-key'))).mode & 0o777).toBe(0o600);
  const publicKey = createPublicKey({ key: Buffer.from(first.publicKey, 'base64'), format: 'der', type: 'spki' });
  const proof = Buffer.from(first.prove('challenge-1'), 'base64');
  expect(verify(null, Buffer.from(`${MACHINE_PROOF_CONTEXT}\nchallenge-1`), publicKey, proof)).toBe(true);
  expect(verify(null, Buffer.from(`${MACHINE_PROOF_CONTEXT}\nchallenge-2`), publicKey, proof)).toBe(false);
});

it('keeps each socket hello challenge for the machine report, and forgets it when the socket closes', async () => {
  class Socket extends EventEmitter {
    readyState = 0;
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (message: { data: string }) => void;
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
    terminate() { this.close(); }
  }
  const sockets: Socket[] = [];
  const machine = new MachineLink({
    baseUrl: 'http://synthetic.invalid',
    factory: () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as WebSocket; },
  });
  try {
    machine.attach('cd'.repeat(32), {
      registration: () => ({ token: 'bdt_test' }), onOpen: () => {}, onClose: () => {}, onMessage: () => {},
      onRefused: () => {}, onUpdateRequired: () => {},
    }).start();
    const socket = sockets[0]!;
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify({ type: 'hello', machineChallenge: 'nonce-1' }) });
    expect(machine.machineChallenge()).toBe('nonce-1');
    socket.close();
    expect(machine.machineChallenge()).toBeUndefined();
  } finally {
    machine.stop();
  }
});
