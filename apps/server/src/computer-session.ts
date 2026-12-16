import { WebSocketServer, WebSocket } from "ws";
import type { SqlDatabase } from "./database.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { LiveHub } from "./live.js";
import { senderMayAddressAgent, parseAgentAccessPolicy } from "@beeline/api-contract/agent-access";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { systemLine } from "./system-line.js";
import { SYSTEM_IDENTITY_ID } from "@beeline/api-contract/system-identity";
import { isIP } from "node:net";
import { systemMessage } from "@beeline/api-contract/system-message-catalog";
import { bodyChannels, squireChannels, replayToSourceMachine, bodyChannel, upgradeBodyViewer, squireChannel, computerViewerHtml, serveComputerEnded, serveComputerRetry } from './computer-session-computer-viewer-html.js';
import {
  buildSquireStreamTarget,
  isMissingUpstreamHost,
  mergeSquireCookieHeader,
  parseSquireNavigationUrl,
  renderSquireViewerHtml,
  shouldEndOnSquireStatus,
  squireInputCategory,
  squireUpstreamHeaders,
} from './computer-session-squire-html.js';





export type ComputerSessionRow = {
  id: string;
  room_id: string;
  message_id: string;
  agent_id: string;
  source_session_id: string;
  upstream_url: string;
  status: 'live' | 'ended';
  relay_instance_id: string | null;
  handoff_count: number;
  view_secret: Buffer | null;
  expires_at?:Date|null;
  expiry_version?:string|null;
};


export const handbackWaiters = new Map<string, Set<WebSocket>>();


export const MAX_VIEWER_BUFFERED_BYTES = 4 * 1024 * 1024;



export type ComputerActivityEvent = {
  type: 'event';
  seq: number;
  at: string;
  name: 'viewer-opened' | 'viewer-closed' | 'takeover' | 'input' | 'navigation' | 'handback';
  detail?: string;
};



export const VIEW_TOKEN_LIFETIME_MS = 60 * 60_000;



export async function mayViewComputer(database: SqlDatabase, row: ComputerSessionRow, viewerId: string): Promise<boolean> {
  const result = await database.query<{ access_policy: unknown; owner_id: string | null }>(
    `SELECT agent.access_policy,agent.owner_id FROM agents agent
     JOIN identities viewer ON viewer.id=$3 AND viewer.kind='human'
     JOIN rooms room ON room.id=$1 AND room.archived_at IS NULL
     JOIN room_access member ON member.room_id=room.id AND member.identity_id=$3
       AND member.removed_at IS NULL
     JOIN memberships workspace_member ON workspace_member.workspace_id=room.workspace_id
       AND workspace_member.room_id IS NULL AND workspace_member.identity_id=$3
       AND workspace_member.removed_at IS NULL
     JOIN room_access agent_member ON agent_member.room_id=room.id
       AND agent_member.identity_id=$2 AND agent_member.removed_at IS NULL
     WHERE agent.agent_id=$2`, [row.room_id, row.agent_id, viewerId],
  );
  const agent = result.rows[0];
  return Boolean(agent && senderMayAddressAgent(
    parseAgentAccessPolicy(agent.access_policy), viewerId, agent.owner_id ?? undefined,
  ));
}



function isComputerSessionExpired(row: ComputerSessionRow): boolean {
  return row.expires_at != null && new Date(row.expires_at).getTime() <= Date.now();
}

async function reconcileExpiredComputerSession(
  database: SqlDatabase,
  live: LiveHub | undefined,
  row: ComputerSessionRow,
): Promise<ComputerSessionRow> {
  if (row.status !== 'live' || !isComputerSessionExpired(row)) return row;
  if (await endComputerSession(database, live, row, true)) return { ...row, status: 'ended' };
  return (await getComputerSession(database, row.id)) ?? { ...row, status: 'ended' };
}

/** A Room reader obtains a short-lived, viewer-bound URL only through phone auth. */
export async function computerViewToken(
  database: SqlDatabase,
  id: string,
  viewerId: string,
  live?: LiveHub,
): Promise<string | null> {
  const loaded = await getComputerSession(database, id);
  if (!loaded || loaded.status !== 'live' || !loaded.view_secret) return null;
  const row = await reconcileExpiredComputerSession(database, live, loaded);
  if (row.status !== 'live' || !row.view_secret || !(await mayViewComputer(database, row, viewerId))) return null;
  const expires = Date.now() + VIEW_TOKEN_LIFETIME_MS;
  const body = `${row.id}.${viewerId}.${expires}`;
  const signature = createHmac('sha256', row.view_secret).update(body).digest('hex');
  return `${viewerId}.${expires}.${signature}`;
}



export async function authorizedViewer(request: IncomingMessage, database: SqlDatabase, row: ComputerSessionRow): Promise<boolean> {
  const url = new URL(request.url ?? '/', 'http://beeline.local');
  const token = url.searchParams.get('access') ?? '';
  const [, viewerId, expiresText, signature] = /^(?:([0-9a-f]{64})\.([0-9]{13})\.([0-9a-f]{64}))$/.exec(token) ?? [];
  if (!viewerId || !expiresText || !signature || !row.view_secret || Number(expiresText) <= Date.now()) return false;
  const expected = createHmac('sha256', row.view_secret)
    .update(`${row.id}.${viewerId}.${expiresText}`).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return false;
  return mayViewComputer(database, row, viewerId);
}



export function notifyWaiters(id: string, value: { type: 'handoff' | 'ended'; note?: string }): void {
  const waiting = handbackWaiters.get(id);
  handbackWaiters.delete(id);
  for (const waiter of waiting ?? []) {
    if (waiter.readyState === WebSocket.OPEN) waiter.send(JSON.stringify(value));
    waiter.close();
  }
}



export async function recordComputerActivity(
  database: SqlDatabase, row: ComputerSessionRow, name: ComputerActivityEvent['name'], detail?: string, viewerId?: string,
): Promise<void> {
  const result = await database.query<{ id: string; created_at: Date }>(
    `INSERT INTO computer_session_events(session_id,name,detail)
     SELECT id,$2,$3 FROM computer_sessions WHERE id=$1 AND status='live'
     RETURNING id,created_at`, [row.id, name, detail ?? null],
  );
  const saved = result.rows[0];
  if (!saved) return;
  const event: ComputerActivityEvent = {
    type: 'event', seq: Number(saved.id), at: new Date(saved.created_at).toISOString(), name,
    ...(detail ? { detail } : {}),
  };
  for (const waiter of handbackWaiters.get(row.id) ?? []) {
    if (waiter.readyState === WebSocket.OPEN) waiter.send(JSON.stringify(event));
  }
  const words: Record<ComputerActivityEvent['name'], { verb: string; object: string }> = {
    'viewer-opened': { verb: 'opened', object: 'the shared browser' },
    'viewer-closed': { verb: 'closed', object: 'the shared browser view' },
    takeover: { verb: 'took', object: 'control of the shared browser' },
    input: { verb: 'used', object: `the shared browser ${detail ?? 'input'}` },
    navigation: { verb: 'navigated', object: `the shared browser${detail ? ` to ${detail}` : ''}` },
    handback: { verb: 'returned', object: 'control of the shared browser' },
  };
  const viewer = viewerId ? (await database.query<{ name: string; handle: string | null }>(
    'SELECT name,person_handle AS handle FROM identities WHERE id=$1', [viewerId],
  )).rows[0] : undefined;
  const phrase = words[name];
  void systemLine(database, {
    roomId: row.room_id,
    authorId: SYSTEM_IDENTITY_ID,
    subject: viewer ? { kind: 'person', ...(viewer.handle ? { id: viewerId } : {}), name: viewer.name }
      : { kind: 'system', name: 'Shared browser' },
    verb: phrase.verb,
    object: { text: phrase.object, ...(name === 'navigation' && detail ? { url: detail } : {}) },
    kind: 'computer-session-activity',
    payload: { sessionId: row.id, activity: name, ...(detail ? { detail } : {}) },
    presentation: 'activity',
    // Browser use supplies context for the next turn; only a sent message requests one.
    wakes: [],
  }).catch((error: unknown) => console.warn('[computer-share] activity Room event failed', error));
  if (event.seq % 20 === 0) void database.query(
    `DELETE FROM computer_session_events WHERE session_id=$1 AND id <
      (SELECT id FROM computer_session_events WHERE session_id=$1 ORDER BY id DESC OFFSET 199 LIMIT 1)`,
    [row.id],
  ).catch(() => {});
}



export async function noteComputerHandback(database: SqlDatabase, row: ComputerSessionRow): Promise<void> {
  const changed = await database.query(
    `UPDATE computer_sessions SET handoff_count=handoff_count+1
     WHERE id=$1 AND status='live'`, [row.id],
  );
  if (changed.rowCount) {
    await recordComputerActivity(database, row, 'handback');
    notifyWaiters(row.id, { type: 'handoff', note: 'Human handed the browser back' });
  }
}



/** Browser-share viewers are served at server.usebeeline.app by default. */
export function computerSessionUrl(id: string): string {
  const origin = process.env.BEELINE_COMPUTER_ORIGIN || 'https://server.usebeeline.app';
  return `${origin.replace(/\/$/, '')}/s/${id}/`;
}



/**
 * The server fetches and tunnels to a share's upstream URL, so an agent must
 * not point it at Beeline's own network. Squire shares through Cloudflare
 * quick tunnels, so only *.trycloudflare.com hosts are trusted.
 */
export function trustedComputerShareUpstream(upstream: URL): boolean {
  if (upstream.protocol !== 'https:' || upstream.username || upstream.password) return false;
  const host = upstream.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || isIP(host.replace(/^\[|\]$/g, '')) || host === 'localhost'
    || ['.localhost', '.internal', '.local'].some((suffix) => host.endsWith(suffix))) return false;
  return host.endsWith('.trycloudflare.com') && host.length > '.trycloudflare.com'.length;
}



export async function createComputerSession(
  database: SqlDatabase,
  live: LiveHub,
  input: { roomId: string; agentId: string; sessionId: string; upstreamUrl: string; title?: string; expiresAt?: number },
  allowUpstream: (upstream: URL) => boolean = trustedComputerShareUpstream,
): Promise<{ id: string; url: string; messageId: string; beelineUrl: string }> {
  const bodySource = input.upstreamUrl === 'body:';
  let upstream: URL | undefined;
  try { upstream = bodySource ? undefined : new URL(input.upstreamUrl); } catch { /* rejected below */ }
  if (!bodySource && (!upstream || !allowUpstream(upstream)))
    throw new Error('computer share URL is invalid');
  if (!input.sessionId.trim() || input.sessionId.length > 240)
    throw new Error('computer session id is invalid');
  if (input.expiresAt !== undefined && !Number.isFinite(input.expiresAt))
    throw new Error('computer share expiry is invalid');
  const title = input.title?.trim().slice(0, 120) || systemMessage("computer-session.browser");
  const id = randomBytes(32).toString('base64url');
  const messageId = randomBytes(32).toString('hex');
  const url = computerSessionUrl(id);
  const agent = (await database.query<{ name: string }>(
    'SELECT name FROM identities WHERE id=$1', [input.agentId],
  )).rows[0];
  if (!agent) throw new Error('computer session agent missing');
  await database.transaction(async (db) => {
    await systemLine(db, {
      id: messageId,
      roomId: input.roomId,
      authorId: input.agentId,
      subject: { kind: 'agent', id: input.agentId, name: agent.name },
      verb: systemMessage("computer-session.shared"),
      object: systemMessage("computer-session.a-live-browser"),
      presentation: 'card',
      cardType: 'computer-session',
      card: { id, url, title, status: 'live' },
    });
    await db.query(
      `INSERT INTO computer_sessions(id,room_id,message_id,agent_id,source_session_id,upstream_url,relay_instance_id,view_secret,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9::double precision/1000))`,
      [id, input.roomId, messageId, input.agentId, input.sessionId, upstream?.toString() ?? 'body:', process.env.FLY_MACHINE_ID ?? null, randomBytes(32), input.expiresAt ?? null],
    );
  });
  live.publish({ type: 'invalidate', roomId: input.roomId, reason: 'message', agentId: input.agentId, messageId });
  return { id, url, messageId, beelineUrl: `https://web.usebeeline.app/beeline/browser-share?id=${id}` };
}



export async function getComputerSession(database: SqlDatabase, id: string): Promise<ComputerSessionRow | undefined> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return undefined;
  return (await database.query<ComputerSessionRow>(
    `SELECT id,room_id,message_id,agent_id,source_session_id,upstream_url,status,
       relay_instance_id,handoff_count,view_secret,expires_at,expires_at::text expiry_version
     FROM computer_sessions WHERE id=$1`, [id],
  )).rows[0];
}



/** A renewed upstream lease cannot resurrect an explicitly ended share. */
export async function refreshComputerSession(
  database: SqlDatabase,
  input: { roomId: string; agentId: string; sessionId: string; upstreamUrl: string; expiresAt: number },
): Promise<{ live: boolean }> {
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= Date.now())
    throw new Error('computer share expiry is invalid');
  const result = await database.query(
    `UPDATE computer_sessions
     SET expires_at=GREATEST(expires_at,to_timestamp($5::double precision/1000))
     WHERE room_id=$1 AND agent_id=$2 AND source_session_id=$3 AND upstream_url=$4 AND status='live'`,
    [input.roomId, input.agentId, input.sessionId, input.upstreamUrl, input.expiresAt],
  );
  return { live: Boolean(result.rowCount) };
}



export async function endComputerSession(
  database: SqlDatabase,
  live: LiveHub | undefined,
  row: ComputerSessionRow,
  expiredOnly = false,
): Promise<boolean> {
  if (row.status === 'ended') return false;
  const changed = await database.transaction(async (db) => {
    const update = await db.query(
      `UPDATE computer_sessions SET status='ended',ended_at=now()
       WHERE id=$1 AND status='live' AND (NOT $2::boolean OR (expires_at<=now()
         AND ($3::timestamptz IS NULL OR expires_at=$3)))`, [row.id, expiredOnly,expiredOnly?row.expiry_version??null:null],
    );
    if (!update.rowCount) return false;
    await db.query(
      `UPDATE messages SET card=jsonb_set(card,'{status}','"ended"'::jsonb)
       WHERE id=$1 AND card_type='computer-session'`, [row.message_id],
    );
    return true;
  });
  if (changed) live?.publish({ type: 'invalidate', roomId: row.room_id, reason: 'message', agentId: row.agent_id });
  if (changed) closeComputerChannels(row.id);
  return changed;
}



export function closeComputerChannels(id: string): void {
  notifyWaiters(id, { type: 'ended' });
  const body = bodyChannels.get(id);
  body?.source?.close();
  for (const viewer of body?.viewers ?? []) viewer.close();
  const squire = squireChannels.get(id);
  for (const upstream of squire?.upstreams ?? []) upstream.close();
  for (const viewer of squire?.viewers ?? []) viewer.close();
  bodyChannels.delete(id);
  squireChannels.delete(id);
}



/** One authoritative read when a live viewer's socket reconnects. */
export async function serveComputerStatus(
  request: IncomingMessage,
  response: ServerResponse,
  database: SqlDatabase,
  id: string,
  live?: LiveHub,
): Promise<void> {
  const loaded = await getComputerSession(database, id);
  if (!loaded || !(await authorizedViewer(request, database, loaded))) { response.writeHead(403).end(); return; }
  const row = await reconcileExpiredComputerSession(database, live, loaded);
  response.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify({ status: row.status }));
}



export function isFrameMessage(data: WebSocket.RawData): boolean {
  try {
    const message = JSON.parse(data.toString()) as { method?: string; params?: { data?: string }; type?: string; data?: string };
    const encoded = message.type === 'frame' ? message.data : message.method === 'Page.screencastFrame' ? message.params?.data : undefined;
    return typeof encoded === 'string';
  } catch { return false; }
}



/**
 * Page layout shared by both viewers. The page opens filling the frame
 * (cover) and centred across; zoom runs from the whole page in view
 * (contain) to 4x. Horizontal space stays centred; the page stays at the top.
 * A frame resize keeps the page point at the middle of the frame in place.
 */
export const VIEWER_LAYOUT_SCRIPT = `function viewerLayout(state,viewWidth,viewHeight,remoteWidth,remoteHeight){
  const cover=Math.max(viewWidth/remoteWidth,viewHeight/remoteHeight);
  const minZoom=Math.min(1,Math.min(viewWidth/remoteWidth,viewHeight/remoteHeight)/cover);
  const zoom=Math.min(4,Math.max(minZoom,state.zoom)),scale=cover*zoom,width=remoteWidth*scale,height=remoteHeight*scale;
  let left=state.left,top=state.top;
  if(!state.fitted||state.remoteWidth!==remoteWidth||state.remoteHeight!==remoteHeight){left=(viewWidth-width)/2;top=0;}
  else if(state.viewWidth!==viewWidth||state.viewHeight!==viewHeight){
    left=viewWidth/2-(state.viewWidth/2-state.left)*scale/state.scale;top=state.top*scale/state.scale;}
  left=width<=viewWidth?(viewWidth-width)/2:Math.min(0,Math.max(viewWidth-width,left));
  top=height<=viewHeight?0:Math.min(0,Math.max(viewHeight-height,top));
  return {fitted:true,zoom,minZoom,scale,width,height,left,top,viewWidth,viewHeight,remoteWidth,remoteHeight};}
function viewerZoomAt(state,zoom,x,y){const next=Math.min(4,Math.max(state.minZoom??1,zoom)),ratio=next/state.zoom;
  return {...state,zoom:next,left:x-(x-state.left)*ratio,top:y-(y-state.top)*ratio};}`;



export { serveComputerRetry } from './computer-session-computer-viewer-html.js';



export function computerSharePage(response: ServerResponse, status: number, message: string, id: string): void {
  const path = `/beeline/browser-share?id=${encodeURIComponent(id)}`;
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
  });
  response.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Shared browser · Beeline</title><h1>Shared browser</h1><p>${message}</p><p><a href="https://web.usebeeline.app${path}">Open in Beeline on the web</a></p><p><a href="beeline://${path.slice(1)}">Open in the Beeline app</a></p></html>`);
}



/** The public session path needs a viewer token and current Room/agent authority. */
export async function serveComputerSession(
  request: IncomingMessage,
  response: ServerResponse,
  database: SqlDatabase,
  live: LiveHub,
  id: string,
): Promise<void> {
  const token = new URL(request.url ?? '/', 'http://beeline.local').searchParams.get('access');
  // A public link reveals no session metadata, even when the id is unknown.
  if (token === null) {
    computerSharePage(response, 200, 'Open Beeline and sign in to view this shared browser.', id);
    return;
  }
  const loaded = await getComputerSession(database, id);
  if (!loaded || !(await authorizedViewer(request, database, loaded))) {
    const parts = /^([0-9a-f]{64})\.([0-9]{13})\.([0-9a-f]{64})$/.exec(token);
    const expired = parts && Number(parts[2]) <= Date.now();
    computerSharePage(response, 403, expired
      ? 'This browser access link has expired. Open Beeline to request access again.'
      : 'You do not have access to this shared browser. Open Beeline with an allowed account.', id);
    return;
  }
  const row = await reconcileExpiredComputerSession(database, live, loaded);
  if (row.status !== 'live') {
    serveComputerEnded(response, id);
    return;
  }
  // HTTP and WebSocket requests must reach the same machine: the warm
  // preview's HTML and JPEG cache live with its source channel.
  if (row.relay_instance_id && process.env.FLY_MACHINE_ID && row.relay_instance_id !== process.env.FLY_MACHINE_ID) {
    response.writeHead(307, { 'fly-replay': `instance=${row.relay_instance_id}`, 'cache-control': 'no-store' }).end();
    return;
  }
  live.publish({type:'invalidate',roomId:row.room_id,reason:'computer-viewer-activity',targetAgentId:row.agent_id,requestId:id});
  if (row.upstream_url !== 'body:') {
    if (new URL(request.url ?? '/', 'http://beeline.local').pathname === `/s/${id}`) {
      response.writeHead(308, { location: `/s/${id}/`, 'cache-control': 'no-store' }).end();
      return;
    }
    const fetchStartedAt = Date.now();
    const channel = squireChannel(id);
    const htmlWasCached = Boolean(channel.html);
    if (!channel.html) {
      if (!channel.htmlFetch) {
        channel.htmlFetch = (async () => {
          let upstreamError: unknown;
          const upstream = await fetch(row.upstream_url, {
            redirect: 'error',
            ...(channel.upstreamCookie ? { headers: { cookie: channel.upstreamCookie } } : {}),
          }).catch((error: unknown) => {
            upstreamError = error;
            return undefined;
          });
          if (!upstream) {
            console.warn(`[computer-share] Squire HTML unavailable session=${id.slice(0, 8)}`);
            if (row.expires_at == null && isMissingUpstreamHost(upstreamError)) {
              await endComputerSession(database, live, row);
              return { kind: 'ended' as const };
            }
            return { kind: 'retry' as const };
          }
          if (!upstream.ok) {
            console.warn(`[computer-share] Squire HTML status=${upstream.status} session=${id.slice(0, 8)}`);
            if (shouldEndOnSquireStatus(upstream.status, row.expires_at)) {
              await endComputerSession(database, live, row);
              return { kind: 'ended' as const };
            }
            return { kind: 'retry' as const };
          }
          const cookie = mergeSquireCookieHeader(channel.upstreamCookie, upstream.headers);
          if (cookie) {
            channel.upstreamCookie = cookie;
          }
          const html = await upstream.text().catch(() => undefined);
          if (!html) {
            return { kind: 'retry' as const };
          }
          channel.html = html;
          return { kind: 'html' as const, html };
        })().finally(() => {
          channel.htmlFetch = undefined;
        });
      }
      const loadedHtml = await channel.htmlFetch;
      if (loadedHtml.kind === 'ended') {
        serveComputerEnded(response, id);
        return;
      }
      if (loadedHtml.kind === 'retry') {
        serveComputerRetry(request, response, id);
        return;
      }
    }
    const renderedHtml = renderSquireViewerHtml(
      channel.html!,
      id,
      VIEWER_LAYOUT_SCRIPT,
      channel.lastFrame?.data.toString('base64'),
    );
    if (!renderedHtml) {
      serveComputerRetry(request, response, id);
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'server-timing': `squire-html;dur=${Date.now() - fetchStartedAt};desc="${htmlWasCached ? 'cached' : 'fetched'}"`,
      'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' wss: ws:; base-uri 'none'; form-action 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    response.end(renderedHtml);
    return;
  }
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' wss: ws:; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  response.end(computerViewerHtml(id));
}



export const computerWebSockets = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });



/** Only an authenticated person's explicit action completes a share. */
export async function handBackComputerSession(
  database: SqlDatabase,
  id: string,
  viewerId: string,
  live?: LiveHub,
): Promise<void> {
  const loaded = await getComputerSession(database, id);
  if (!loaded || loaded.status !== 'live') throw new Error('computer session access denied');
  const row = await reconcileExpiredComputerSession(database, live, loaded);
  if (row.status !== 'live' || !(await mayViewComputer(database, row, viewerId)))
    throw new Error('computer session access denied');
  const body = bodyChannels.get(id);
  if (body) {
    if (body.controller) {
      body.source?.send(JSON.stringify({ type: 'release' }));
      body.controller = undefined;
    }
  }
  const squire = squireChannels.get(id);
  if (squire) {
    for (const upstream of squire.upstreams) {
      if (upstream.readyState === WebSocket.OPEN) upstream.send(JSON.stringify({ type: 'release' }));
    }
  }
  await noteComputerHandback(database, row);
}



/** The agent's pending tool call waits here; the database counter closes a reconnect race. */
export async function upgradeComputerWaiter(
  request: IncomingMessage, socket: Duplex, head: Buffer,
  database: SqlDatabase, id: string, agentId: string, since: number,
): Promise<void> {
  const row = await getComputerSession(database, id);
  if (!row || row.agent_id !== agentId) { socket.destroy(); return; }
  if (replayToSourceMachine(socket, row)) return;
  computerWebSockets.handleUpgrade(request, socket, head, (waiter) => {
    let waiting = handbackWaiters.get(id);
    if (!waiting) { waiting = new Set(); handbackWaiters.set(id, waiting); }
    waiting.add(waiter);
    waiter.once('close', () => {
      waiting!.delete(waiter);
      if (!waiting!.size) handbackWaiters.delete(id);
    });
    void Promise.all([
      getComputerSession(database, id),
      database.query<{ id: string; name: ComputerActivityEvent['name']; detail: string | null; created_at: Date }>(
        `SELECT id,name,detail,created_at FROM computer_session_events
         WHERE session_id=$1 AND id>$2 ORDER BY id ASC LIMIT 200`, [id, since],
      ),
    ]).then(([current, events]) => {
      if (waiter.readyState !== WebSocket.OPEN) return;
      for (const event of events.rows) {
        waiter.send(JSON.stringify({ type: 'event', seq: Number(event.id), at: new Date(event.created_at).toISOString(),
          name: event.name, ...(event.detail ? { detail: event.detail } : {}) } satisfies ComputerActivityEvent));
      }
      if (!current || current.status === 'ended') {
        waiter.send(JSON.stringify({ type: 'ended' })); waiter.close();
      } else if (current.handoff_count > 0) {
        waiter.send(JSON.stringify({ type: 'handoff', note: 'Human handed the browser back' })); waiter.close();
      }
    }).catch(() => waiter.close());
  });
}



/** The body connects outward to the server; its local CDP port is never public. */
export async function upgradeBodyComputerSource(
  request: IncomingMessage, socket: Duplex, head: Buffer,
  database: SqlDatabase, live: LiveHub, id: string, agentId: string,
): Promise<void> {
  const row = await getComputerSession(database, id);
  if (!row || row.status !== 'live' || row.agent_id !== agentId || row.upstream_url !== 'body:') {
    socket.destroy(); return;
  }
  if (replayToSourceMachine(socket, row)) return;
  computerWebSockets.handleUpgrade(request, socket, head, (source) => {
    const channel = bodyChannel(id);
    channel.source?.close();
    channel.source = source;
    channel.lastFrame = undefined;
    source.on('message', (data, binary) => {
      try {
        const event = JSON.parse(data.toString()) as { type?: string; name?: string; detail?: string; text?: unknown };
        if (event.type === 'share-event' && event.name === 'navigation') {
          if (!channel.controller) return;
          void recordComputerActivity(database, row, 'navigation', event.detail).catch(() => {});
          return;
        }
        // Copied page text goes only to the person who asked for it.
        if (event.type === 'clipboard') {
          if (channel.controller?.readyState === WebSocket.OPEN && typeof event.text === 'string')
            channel.controller.send(JSON.stringify({ type: 'clipboard', text: event.text }));
          return;
        }
      } catch { /* An unrelated source frame is still forwarded below. */ }
      const frame = isFrameMessage(data);
      // A quiet Chromium tab may emit its only frame before anyone opens the card.
      if (frame) channel.lastFrame = { data: Buffer.from(data.toString()), binary };
      const now = Date.now();
      for (const viewer of channel.viewers) {
        if (frame && channel.pausedViewers.has(viewer)) continue;
        if (frame && !channel.interactiveViewers.has(viewer)) {
          const last = channel.previewSentAt.get(viewer) ?? 0;
          if (now - last < 1_000) continue;
          channel.previewSentAt.set(viewer, now);
        }
        if (viewer.readyState === WebSocket.OPEN && viewer.bufferedAmount < MAX_VIEWER_BUFFERED_BYTES)
          viewer.send(data, { binary });
      }
    });
    source.once('close', () => {
      if (channel.source !== source) return;
      channel.ending = true;
      channel.source = undefined;
      const closeViewers = () => {
        for (const viewer of channel.viewers) {
          if (viewer.readyState === WebSocket.OPEN) viewer.send(JSON.stringify({ type: 'ended' }));
          viewer.close();
        }
        bodyChannels.delete(id);
      };
      void endComputerSession(database, live, row).then(closeViewers, closeViewers);
    });
  });
}



export async function upgradeComputerSession(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  database: SqlDatabase,
  live: LiveHub,
  id: string,
): Promise<void> {
  const loaded = await getComputerSession(database, id);
  if (!loaded || loaded.status !== 'live') { socket.destroy(); return; }
  if (!(await authorizedViewer(request, database, loaded))) { socket.destroy(); return; }
  const row = await reconcileExpiredComputerSession(database, live, loaded);
  if (row.status !== 'live') { socket.destroy(); return; }
  if (replayToSourceMachine(socket, row)) return;
  const path = new URL(request.url ?? '/', 'http://beeline.local').pathname;
  if (row.upstream_url === 'body:') {
    if (!path.endsWith('/ws')) { socket.destroy(); return; }
    upgradeBodyViewer(request, socket, head, database, live, row); return;
  }
  if (!path.endsWith('/stream')) {
    socket.destroy();
    return;
  }
  const upstreamUrl = new URL(row.upstream_url);
  const query = new URL(request.url ?? '/', 'http://beeline.local').searchParams;
  const target = buildSquireStreamTarget(upstreamUrl, query);
  if (!target) {
    socket.destroy();
    return;
  }
  const fixedPreview = query.has('preview');
  const warm = query.has('warm');
  let preview = fixedPreview || warm;
  const viewerId = query.get('access')!.split('.')[0]!;
  computerWebSockets.handleUpgrade(request, socket, head, (viewer) => {
    const activity=()=>live?.publish({type:'invalidate',roomId:row.room_id,reason:'computer-viewer-activity',targetAgentId:row.agent_id,requestId:id});
    activity();
    const channel = squireChannel(id);
    const startedAt = Date.now();
    channel.viewers.add(viewer);
    if (!preview) channel.interactiveViewers.add(viewer);
    if (channel.lastFrame) {
      viewer.send(channel.lastFrame.data, { binary: channel.lastFrame.binary });
      console.info(`[computer-share] squire cached JPEG session=${id.slice(0, 8)} ms=${Date.now() - startedAt}`);
    }
    if (!preview) void recordComputerActivity(database, row, 'viewer-opened', undefined, viewerId).catch(() => {});
    let upstream = [...channel.upstreams].find(
      (candidate) => candidate.readyState === WebSocket.OPEN || candidate.readyState === WebSocket.CONNECTING,
    );
    const newTunnel = !upstream;
    if (!upstream) {
      upstream = new WebSocket(target.toString(), {
        maxPayload: 2 * 1024 * 1024,
        headers: squireUpstreamHeaders(upstreamUrl.origin, channel.upstreamCookie),
      });
      channel.upstreams.add(upstream);
    }
    const source = upstream;
    const pendingInput: Array<{ data: Buffer; binary: boolean }> = [];
    const flushPending = () => {
      for (const pending of pendingInput) source.send(pending.data, { binary: pending.binary });
      pendingInput.length = 0;
    };
    if (source.readyState === WebSocket.CONNECTING) source.once('open', flushPending);
    const lastInputAt = new Map<string, number>();
    viewer.on('message', (data, binary) => {
      if (Buffer.byteLength(data.toString()) > 4_096) return;
      let message: { type?: string };
      try { message = JSON.parse(data.toString()) as typeof message; } catch { return; }
      activity();
      if (warm && message.type === 'viewer-mode') {
        preview = fixedPreview || !(message as { interactive?: boolean }).interactive;
        if (preview) {
          channel.interactiveViewers.delete(viewer);
          if (!channel.interactiveViewers.size && channel.humanControl) {
            channel.humanControl = false;
            if (source.readyState === WebSocket.OPEN) source.send(JSON.stringify({ type: 'release' }));
          }
        } else {
          channel.interactiveViewers.add(viewer);
          if (channel.lastFrame) viewer.send(channel.lastFrame.data, { binary: channel.lastFrame.binary });
        }
        return;
      }
      if (preview) return;
      if (message.type === 'handback') {
        channel.humanControl = false;
        pendingInput.length = 0;
        if (source.readyState === WebSocket.OPEN) source.send(JSON.stringify({ type: 'release' }));
        void noteComputerHandback(database, row);
        return;
      }
      if (message.type === 'end-share') { void endComputerSession(database, live, row); return; }
      const category = squireInputCategory(message.type);
      if (category) {
        const now = Date.now();
        if (now - (lastInputAt.get(category) ?? 0) >= 1_000) {
          lastInputAt.set(category, now);
          channel.humanViewerId = viewerId;
          if (channel.humanControl) void recordComputerActivity(database, row, 'input', category, viewerId).catch(() => {});
          else channel.pendingHumanInput = { viewerId, category };
        }
      }
      if (source.readyState === WebSocket.OPEN) source.send(data, { binary });
      else if (source.readyState === WebSocket.CONNECTING && pendingInput.length < 8)
        pendingInput.push({ data: Buffer.from(data.toString()), binary });
    });
    viewer.once('close', () => {
      source.off('open', flushPending);
      pendingInput.length = 0;
      channel.viewers.delete(viewer);
      channel.interactiveViewers.delete(viewer);
      channel.previewSentAt.delete(viewer);
      if (!preview) void recordComputerActivity(database, row, 'viewer-closed', undefined, viewerId).catch(() => {});
      if (!channel.interactiveViewers.size && channel.humanControl) {
        channel.humanControl = false;
        if (source.readyState === WebSocket.OPEN) source.send(JSON.stringify({ type: 'release' }));
      }
      if (!channel.viewers.size) {
        channel.upstreams.delete(source);
        source.close();
      }
    });
    if (!newTunnel) return;
    source.once('open', () => console.info(`[computer-share] squire tunnel open session=${id.slice(0, 8)} ms=${Date.now() - startedAt}`));
    let firstJpegLogged = false;
    source.on('message', (data, binary) => {
      let message: { type?: string; state?: string; url?: string; origin?: string } | undefined;
      try { message = JSON.parse(data.toString()) as typeof message; } catch { /* Forward unknown frames. */ }
      if (message?.type === 'control') {
        if (message.state === 'human' && !channel.humanControl) {
          channel.humanControl = true;
          void recordComputerActivity(database, row, 'takeover', undefined, channel.humanViewerId).catch(() => {});
          const pending = channel.pendingHumanInput;
          channel.pendingHumanInput = undefined;
          if (pending) void recordComputerActivity(database, row, 'input', pending.category, pending.viewerId).catch(() => {});
        }
        if (message.state === 'agent') channel.humanControl = false;
      }
      if (message?.type === 'navigation' && channel.humanControl) {
        const destination = parseSquireNavigationUrl(message.url, message.origin);
        if (destination) void recordComputerActivity(database, row, 'navigation', destination, channel.humanViewerId).catch(() => {});
      }
      const frame = isFrameMessage(data);
      if (message?.type === 'blank') channel.lastFrame = undefined;
      if (frame) {
        channel.lastFrame = { data: Buffer.from(data.toString()), binary };
        if (!firstJpegLogged) {
          firstJpegLogged = true;
          console.info(`[computer-share] squire first JPEG session=${id.slice(0, 8)} ms=${Date.now() - startedAt}`);
        }
      }
      for (const recipient of channel.viewers) {
        if (frame && !channel.interactiveViewers.has(recipient)) {
          const now = Date.now();
          if (now - (channel.previewSentAt.get(recipient) ?? 0) < 1_000) continue;
          channel.previewSentAt.set(recipient, now);
        }
        if (recipient.readyState !== WebSocket.OPEN) continue;
        if (recipient.bufferedAmount < MAX_VIEWER_BUFFERED_BYTES) recipient.send(data, { binary });
        else recipient.close(1013, 'screen backpressure');
      }
    });
    const notifyEnded = () => {
      for (const recipient of channel.viewers) if (recipient.readyState === WebSocket.OPEN)
        recipient.send(JSON.stringify({ type: 'ended' }));
    };
    source.once('close', (code, reason) => {
      const wasActive = channel.upstreams.delete(source);
      if (!wasActive || squireChannels.get(id) !== channel || !channel.viewers.size) return;
      const attachedViewers = [...channel.viewers];
      const closeAttachedViewers = () => { for (const recipient of attachedViewers) recipient.close(); };
      if (code === 1000 && reason.toString() === 'share ended') {
        notifyEnded();
        void endComputerSession(database, live, row).finally(closeAttachedViewers);
        return;
      }
      // Tunnel loss is not share expiry. Reconcile expiry and upstream status once.
      void (async () => {
        const current = await reconcileExpiredComputerSession(database, live, row);
        if (current.status === 'ended') { notifyEnded(); return; }
        let fetchError: unknown;
        const reply = await fetch(row.upstream_url, {
          redirect: 'error',
          ...(channel.upstreamCookie ? { headers: { cookie: channel.upstreamCookie } } : {}),
        }).catch((error: unknown) => {
          fetchError = error;
          return undefined;
        });
        if (reply?.ok) {
          const cookie = mergeSquireCookieHeader(channel.upstreamCookie, reply.headers);
          if (cookie) {
            channel.upstreamCookie = cookie;
          }
        }
        if ((reply && shouldEndOnSquireStatus(reply.status, row.expires_at))
          || (!reply && row.expires_at == null && isMissingUpstreamHost(fetchError))) {
          notifyEnded();
          await endComputerSession(database, live, row);
        }
      })().finally(closeAttachedViewers).catch(() => {});
    });
    source.once('error', () => { source.terminate(); });
  });
}
export { computerViewerHtml } from './computer-session-computer-viewer-html.js';
export { endComputerSessionByViewer } from './computer-session-computer-viewer-html.js';
