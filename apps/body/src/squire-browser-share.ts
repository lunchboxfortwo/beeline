import {
  asObject,
  isDaemonNetworkFailure,
  sessionSquireCall,
  squireRelayCall,
  type JsonObject,
} from './read-only-mcp.js';
import { transportCause } from './session-tool-connection.js';
import { squireResultBody } from './squire-outcome.js';

/**
 * Squire error codes with a known recovery. Codes come from Squire's
 * `errorContent` ({ error: { code, message } }): `stale_lease` and
 * `unknown_session` mean the session is gone or not this connection's, and the
 * Beeline task relay reuses `stale_lease` for the same case.
 */
const SQUIRE_SHARE_CAUSES: Record<string, string> = {
  stale_lease: 'the Squire browser session is gone or no longer owned by this conversation; open a fresh session with repl, then share it',
  unknown_session: 'the Squire browser session is gone; open a fresh session with repl, then share it',
  session_busy: 'cancelled work still holds this Squire session; wait for it to settle or use repl with close: true',
  server_unavailable: 'the Squire browser service is unavailable; do not restart it, try again later',
};

/** Messages the Beeline task relay writes itself, so they hold no provider text. */
const SQUIRE_RELAY_REFUSALS = new Set([
  'Squire browser session is no longer owned by this conversation; open a fresh session with repl',
  'Squire call is not authorized for this task',
  'Squire requires the current active task',
  'Squire task ended while the call was running',
]);

/** Only known causes reach the agent; provider payloads may hold secrets. */
function squireShareFailure(status: number, error: unknown, code: unknown): Error {
  if (typeof error === 'string' && SQUIRE_RELAY_REFUSALS.has(error))
    return new Error(`Squire could not share this browser session: ${error}`);
  if (typeof code === 'string' && Object.hasOwn(SQUIRE_SHARE_CAUSES, code))
    return new Error(`Squire could not share this browser session: ${SQUIRE_SHARE_CAUSES[code]} (${code})`);
  const safeCode = typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? `, code ${code}` : '';
  return new Error(`Squire share failed (HTTP ${status}${safeCode})`);
}

async function callSquireShare(
  sessionId: string,
  action: 'share' | 'stopShare',
): Promise<JsonObject> {
  const relayUrl = process.env.BEELINE_SQUIRE_RELAY_URL;
  const relayToken = process.env.BEELINE_SQUIRE_RELAY_TOKEN;
  const args = { sessionId, code: `return await page.${action}();` };
  let response: Pick<Response, 'ok' | 'status'>;
  let body: unknown;
  try {
    if (!relayUrl || !relayToken) {
      body = { result: await sessionSquireCall('repl', args) };
      response = { ok: true, status: 200 };
    } else {
      const upstream = await squireRelayCall(relayUrl, relayToken, 'repl', args);
      // Only an unparseable body is tolerated; a failed read of it is not.
      response = upstream;
      body = await upstream.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return undefined;
        throw error;
      });
    }
  } catch (error) {
    if (isDaemonNetworkFailure(error))
      throw new Error(`Squire share ended without an answer (${transportCause(error)})`);
    throw error;
  }
  if (response.status === 403 && body === undefined)
    throw new Error('Squire relay refused authorization (HTTP 403); this turn may have ended');
  const envelope = body as { result?: { isError?: unknown }; error?: unknown } | null | undefined;
  const repl = squireResultBody(envelope?.result);
  if (!response.ok || envelope?.result?.isError || repl?.ok === false) {
    const code = (repl?.error as { code?: unknown } | undefined)?.code;
    if (action === 'stopShare' && (code === 'stale_lease' || code === 'unknown_session'))
      return { stopped: true };
    throw squireShareFailure(response.status, envelope?.error, code);
  }
  if (repl?.ok !== true || !repl.value || typeof repl.value !== 'object' || Array.isArray(repl.value))
    throw new Error('Squire share returned a malformed response');
  return asObject(repl.value);
}

export async function squireShareEndpoint(sessionId: string): Promise<{ url: string; expiresAt: number }> {
  const shared = await callSquireShare(sessionId, 'share');
  const endpoint = shared.url;
  if (typeof endpoint !== 'string' || !/^https?:\/\/[^/]+\/s\/[A-Za-z0-9_-]{43}\/$/.test(endpoint))
    throw new Error('Squire share returned no valid live page URL');
  const expiresAt = typeof shared.expiresAt === 'string' ? Date.parse(shared.expiresAt) : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new Error('Squire share returned no valid expiry');
  return { url: endpoint, expiresAt };
}

export async function stopSquireShare(sessionId: string): Promise<void> {
  const result = await callSquireShare(sessionId, 'stopShare');
  if (result.stopped !== true) throw new Error('Squire share returned a malformed response');
}
