import { dirname, join, resolve } from 'node:path';
import { privateSocketPath } from '../local-socket.js';
import { ask, PeerRefusal } from '../wait.js';
import { hasLocalDelivery, readState } from './store.js';

/** Keep old endpoints when they fit; reserve enough room for a staged PID too. */
export function bridgeSocketPath(dir: string, pid?: number): string {
  const directory =
    Buffer.byteLength(join(dir, 'bridge-2147483647.sock')) < 104
      ? dir
      : dirname(privateSocketPath(JSON.stringify(['session-bridge', resolve(dir)])));
  return join(directory, pid === undefined ? 'bridge.sock' : `bridge-${pid}.sock`);
}

/** The serving bridge holds this kernel lock until it exits, so its death is an explicit close. */
export function bridgeOwnerKey(dir: string): string {
  return `beeline-session-bridge-owner:${resolve(dir)}`;
}

type BridgeReply = { ok: boolean; data?: unknown; error?: string };

/** Calls a tool through the bridge; undefined when no bridge answers, so the caller goes direct. */
export function toolViaBridge(dir: string, key: string, name: string, args: Record<string, unknown>) {
  return bridgeRequest(dir, { key, name, args });
}

/** State is durable storage; its writer tells the serving bridge to read it. */
export async function notifyBridgeSessions(dir: string): Promise<void> {
  const answer = await bridgeRequest(dir, { type: 'sessions-changed' });
  // Leaving the last local session can close the bridge before it answers.
  if (!answer?.ok && readState(dir).sessions.some(hasLocalDelivery))
    throw new Error(answer?.error ?? 'Beeline tool result is awaiting confirmation');
}

const BRIDGE_PEER = 'Beeline bridge';
/** Connect failures: the request never reached a bridge. */
const UNSENT = new Set(['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ENOTSOCK']);

/** One request to the bridge; it settles on the bridge's answer or the socket's explicit failure. */
async function bridgeRequest(dir: string, request: object): Promise<BridgeReply | undefined> {
  try {
    return await ask<BridgeReply>({ socket: bridgeSocketPath(dir), peer: BRIDGE_PEER }, request);
  } catch (error) {
    if (error instanceof PeerRefusal)
      return { ok: false, error: error.message.slice(BRIDGE_PEER.length + 2) };
    if (UNSENT.has(String((error as NodeJS.ErrnoException).code))) return undefined;
    return { ok: false, error: 'Beeline tool result is awaiting confirmation' };
  }
}
