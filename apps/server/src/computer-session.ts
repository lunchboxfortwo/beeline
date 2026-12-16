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

function isMissingUpstreamHost(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown }; code?: unknown } | undefined);
  const code = cause?.cause?.code ?? cause?.code;
  return code === 'ENOTFOUND';
}

const SQUIRE_VIEWPORT_PARAMS = ['w', 'h', 'dpr', 'm', 'kb', 'frameInput'] as const;

function mergeCookieHeader(existing: string | undefined, headers: Headers): string | undefined {
  const raw = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : (() => {
        const single = headers.get('set-cookie');
        return single ? [single] : [];
      })();
  if (!raw.length) return existing;
  const cookies = new Map<string, string>();
  for (const part of (existing ?? '').split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq > 0) cookies.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  for (const header of raw) {
    const pair = header.split(';', 1)[0]?.trim() ?? '';
    const eq = pair.indexOf('=');
    if (eq > 0) cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  if (!cookies.size) return existing;
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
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
          }).catch((error: unknown) => { upstreamError = error; return undefined; });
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
            if (upstream.status === 410 || upstream.status === 404 || (upstream.status === 530 && row.expires_at == null)) {
              await endComputerSession(database, live, row);
              return { kind: 'ended' as const };
            }
            return { kind: 'retry' as const };
          }
          const cookie = mergeCookieHeader(channel.upstreamCookie, upstream.headers);
          if (cookie) channel.upstreamCookie = cookie;
          const html = await upstream.text().catch(() => undefined);
          if (!html) return { kind: 'retry' as const };
          channel.html = html;
          return { kind: 'html' as const, html };
        })().finally(() => { channel.htmlFetch = undefined; });
      }
      const loadedHtml = await channel.htmlFetch;
      if (loadedHtml.kind === 'ended') { serveComputerEnded(response, id); return; }
      if (loadedHtml.kind === 'retry') { serveComputerRetry(request, response, id); return; }
    }
    const html = channel.html!;
    // The Squire page uses a relative "stream" URL. This small host bridge
    // reconciles one close with our session row and notifies the artifact view.
    const coverStyle = `<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><style>
      html,body{background:var(--beeline-canvas,Canvas)!important;touch-action:none!important;overscroll-behavior:none!important}
      #screen{display:block!important;position:relative!important;overflow:hidden!important;align-items:unset!important;justify-content:unset!important;touch-action:none!important}
      canvas{display:block!important;position:absolute!important;max-width:none!important;max-height:none!important;object-fit:fill!important;touch-action:none!important}
      #bar{position:fixed!important;z-index:2;right:12px;bottom:max(12px,env(safe-area-inset-bottom))!important;padding:0!important;background:transparent!important}
      #state{display:none!important}
      body.beeline-embedded #bar{bottom:12px!important}
      body.beeline-keyboard #screen{flex:none!important;height:var(--beeline-visible-height)!important;max-height:var(--beeline-visible-height)!important;margin-top:var(--beeline-visible-top)!important}
      body.beeline-keyboard #bar{bottom:auto!important;top:var(--beeline-button-top)!important}
      #focus{box-sizing:border-box;width:44px;height:44px;margin:0!important;padding:0;border:0;border-radius:50%;background:var(--beeline-ink,CanvasText);color:var(--beeline-canvas,Canvas);box-shadow:0 2px 10px rgba(0,0,0,.18);font-size:0}
      body.beeline-keyboard #focus,body:has(#keyboard:focus) #focus{background:var(--beeline-secondary,GrayText)}
      #focus{display:flex;align-items:center;justify-content:center}
      #focus::before{content:'';width:20px;height:20px;background:currentColor;mask:url('data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20fill%3D%22none%22%20stroke%3D%22black%22%20stroke-width%3D%221.7%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Crect%20x%3D%222%22%20y%3D%224%22%20width%3D%2220%22%20height%3D%2216%22%20rx%3D%222%22%2F%3E%3Cpath%20d%3D%22M10%208h.01%20M12%2012h.01%20M14%208h.01%20M16%2012h.01%20M18%208h.01%20M6%208h.01%20M7%2016h10%20M8%2012h.01%22%2F%3E%3C%2Fsvg%3E') center/contain no-repeat}
      @media(pointer:fine){#bar{display:none!important}}
    </style>`;
    const bridge = `<script>
      const beelineScreen=document.getElementById('screen'),beelineCanvas=document.getElementById('canvas');
      const beelineQuery=new URLSearchParams(location.search),beelinePreview=beelineQuery.has('preview');
      for(const name of ['canvas','ink','secondary','strongStroke']){const color=beelineQuery.get(name);if(color&&/^#[a-f0-9]{6}$/i.test(color))document.documentElement.style.setProperty('--beeline-'+name,color);}
      if(beelineQuery.has('embedded'))document.body.classList.add('beeline-embedded');
      if(beelinePreview||beelineQuery.has('warm'))document.getElementById('bar').style.display='none';
      let beelineInteractive=!beelineQuery.has('warm');
      function beelineMode(){if(socket.readyState===WebSocket.OPEN)socket.send(JSON.stringify({type:'viewer-mode',interactive:beelineInteractive}));
        if(!beelinePreview)document.getElementById('bar').style.display=beelineInteractive?'':'none';}
      addEventListener('message',event=>{if(event.data?.type!=='viewer-mode'||event.data.id!=='${id}'||!beelineQuery.has('warm'))return;
        beelineInteractive=Boolean(event.data.interactive);beelineMode();});
      if(beelineQuery.has('warm'))socket.addEventListener('open',beelineMode);
      let beelineView={zoom:1,left:0,top:0,fitted:false};
      addEventListener('message',event=>{if(event.data?.type!=='viewer-snapshot-request'||event.data.id!=='${id}')return;
        let image=null;try{if(beelineCanvas.width>1&&beelineCanvas.height>1)
          image=beelineCanvas.toDataURL('image/jpeg',0.72).split(',')[1]||null;}catch{}
        const answer={type:'computer-snapshot',id:'${id}',requestId:event.data.requestId,image};
        if(event.source!==window)event.source?.postMessage(answer,event.origin);window.ReactNativeWebView?.postMessage(JSON.stringify(answer));});
      ${VIEWER_LAYOUT_SCRIPT}
      function beelineFit(){if(!beelineCanvas.width||!beelineCanvas.height)return;
        beelineView=viewerLayout(beelineView,beelineScreen.clientWidth,beelineScreen.clientHeight,beelineCanvas.width,beelineCanvas.height);
        beelineCanvas.style.width=Math.ceil(beelineView.width)+'px';beelineCanvas.style.height=Math.ceil(beelineView.height)+'px';
        beelineCanvas.style.left=Math.round(beelineView.left)+'px';beelineCanvas.style.top=Math.round(beelineView.top)+'px';}
      new MutationObserver(beelineFit).observe(beelineCanvas,{attributes:true,attributeFilter:['width','height']});
      // Keep the page in the space above the phone keyboard. A tiny viewport
      // difference is not a keyboard and must not move the closed layout.
      // Squire's #screen uses flex:1, so a plain height grows back to the
      // layout viewport. Pin the used box, fit to that box, and put the
      // keyboard button inside the visible viewport. Closing the keyboard
      // restores the flex layout and the bottom-anchored button.
      let beelineSavedZoom=1,beelineKeyboardOpen=false,beelineKeyboardFitted=false;
      function beelinePlaceKeyboard(open){
        if(!open){document.body.classList.remove('beeline-keyboard');return;}
        const vv=window.visualViewport,visible=Math.round(vv.height),origin=Math.round(vv.offsetTop);
        const button=document.getElementById('focus'),buttonHeight=(button&&button.offsetHeight)||42;
        const root=document.documentElement;
        root.style.setProperty('--beeline-visible-height',visible+'px');
        root.style.setProperty('--beeline-visible-top',origin+'px');
        root.style.setProperty('--beeline-button-top',Math.max(origin,origin+visible-buttonHeight-12)+'px');
        document.body.classList.add('beeline-keyboard');
      }
      function beelineAboveKeyboard(){
        if(scrollX||scrollY)scrollTo(0,0);
        const vv=window.visualViewport,raw=vv?Math.max(0,Math.round(innerHeight-vv.height-vv.offsetTop)):0,inset=raw>=80?raw:0;
        if(inset>0&&vv){
          if(!beelineKeyboardOpen){beelineSavedZoom=beelineView.zoom||1;beelineKeyboardOpen=true;beelineKeyboardFitted=false;}
          beelinePlaceKeyboard(true);
          const boxChanged=!beelineKeyboardFitted||beelineView.viewHeight!==beelineScreen.clientHeight||beelineView.remoteWidth!==beelineCanvas.width||beelineView.remoteHeight!==beelineCanvas.height;
          beelineFit();
          if(boxChanged&&beelineView.minZoom){beelineKeyboardFitted=true;beelineView.zoom=beelineView.minZoom;beelineFit();}
        }else{
          if(beelineKeyboardOpen){beelineKeyboardOpen=false;beelineKeyboardFitted=false;beelineView.zoom=beelineSavedZoom;beelinePlaceKeyboard(false);}
          beelineFit();
        }
      }
      // Desktop click-to-type: the embedded page holds the keys until Esc is
      // pressed twice in a row. The first Esc still reaches the remote page;
      // the second is kept here and hands the keys back to the app.
      if(parent!==window&&!beelinePreview){let beelineEscapes=0;
        const beelineKeysNotice=type=>parent.postMessage({type,id:'${id}'},'*');
        addEventListener('keydown',event=>{if(event.key!=='Escape'){beelineEscapes=0;return;}
          if(event.repeat)return;beelineEscapes+=1;if(beelineEscapes<2)return;beelineEscapes=0;
          event.preventDefault();event.stopImmediatePropagation();document.activeElement?.blur?.();
          beelineKeysNotice('computer-keys-released');},true);}
      const beelineKeys=document.getElementById('keyboard'),beelineShow=document.getElementById('focus');
      if(beelineShow&&beelineKeys)beelineShow.onclick=()=>{
        beelineKeys.style.cssText='position:fixed;left:0;top:0;width:1px;height:1px;margin:0;padding:0;border:0;opacity:0';
        beelineKeys.focus({preventScroll:true});
      };
      if(window.visualViewport){visualViewport.addEventListener('resize',beelineAboveKeyboard);visualViewport.addEventListener('scroll',beelineAboveKeyboard);}
      addEventListener('resize',beelineAboveKeyboard);beelineAboveKeyboard();
      function beelinePans(dx,dy){return beelineView.zoom>1||(Math.abs(dx)>Math.abs(dy)&&beelineView.width>beelineScreen.clientWidth);}
      // A trackpad pinch arrives as ctrl+wheel. Zoomed in, the wheel pans the page view.
      beelineCanvas.addEventListener('wheel',event=>{if(!event.ctrlKey&&!beelinePans(event.deltaX,event.deltaY))return;
        event.preventDefault();event.stopImmediatePropagation();const box=beelineScreen.getBoundingClientRect();
        if(event.ctrlKey)beelineView=viewerZoomAt(beelineView,beelineView.zoom*Math.exp(-event.deltaY/300),event.clientX-box.left,event.clientY-box.top);
        else{beelineView.left-=event.deltaX;beelineView.top-=event.deltaY;}
        beelineFit();},{capture:true,passive:false});
      {let drag,pinch;const pointers=new Map();
        beelineCanvas.addEventListener('pointerdown',event=>{if(event.pointerType!=='touch')return;
          event.preventDefault();event.stopImmediatePropagation();beelineCanvas.setPointerCapture(event.pointerId);
          pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
          if(pointers.size===1)drag={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};
          if(pointers.size===2){const [a,b]=[...pointers.values()];pinch={distance:Math.hypot(a.x-b.x,a.y-b.y),zoom:beelineView.zoom,
            left:beelineView.left,top:beelineView.top,x:(a.x+b.x)/2-beelineScreen.getBoundingClientRect().left,
            y:(a.y+b.y)/2-beelineScreen.getBoundingClientRect().top};if(drag)drag.moved=true;}
          beelineCanvas.focus({preventScroll:true});},true);
        beelineCanvas.addEventListener('pointermove',event=>{if(event.pointerType!=='touch'||!pointers.has(event.pointerId))return;
          event.preventDefault();event.stopImmediatePropagation();pointers.set(event.pointerId,{x:event.clientX,y:event.clientY});
          if(pinch&&pointers.size>=2){const [a,b]=[...pointers.values()],distance=Math.hypot(a.x-b.x,a.y-b.y),ratio=Math.max(.25,distance/pinch.distance);
            const zoom=Math.min(4,Math.max(beelineView.minZoom??1,pinch.zoom*ratio)),z=zoom/pinch.zoom;
            beelineView.zoom=zoom;beelineView.left=(a.x+b.x)/2-beelineScreen.getBoundingClientRect().left-(pinch.x-pinch.left)*z;
            beelineView.top=(a.y+b.y)/2-beelineScreen.getBoundingClientRect().top-(pinch.y-pinch.top)*z;beelineFit();return;}
          if(drag?.id!==event.pointerId)return;const dx=drag.x-event.clientX,dy=drag.y-event.clientY;
          if(Math.abs(dx)+Math.abs(dy)>3){drag.moved=true;
            if(beelinePans(dx,dy)){beelineView.left-=dx;beelineView.top-=dy;beelineFit();}
            else send({type:'wheel',delta_x:dx,delta_y:dy,...point(event)});}
          drag.x=event.clientX;drag.y=event.clientY;},true);
        beelineCanvas.addEventListener('pointerup',event=>{if(event.pointerType!=='touch')return;
          event.preventDefault();event.stopImmediatePropagation();const wasPinch=Boolean(pinch);pointers.delete(event.pointerId);
          if(pointers.size<2)pinch=undefined;
          // Use the desktop mouse path for taps: Squire touch input is offset twice in cross-origin frames.
          if(drag?.id===event.pointerId&&!drag.moved&&!wasPinch){const p=point(event);send({type:'pointer',phase:'down',button:'left',...p});send({type:'pointer',phase:'up',button:'left',...p});}
          drag=undefined;if(pointers.size===1){const [id,p]=[...pointers.entries()][0];drag={id,x:p.x,y:p.y,moved:true};}},true);
        beelineCanvas.addEventListener('pointercancel',event=>{if(event.pointerType==='touch'){pointers.delete(event.pointerId);drag=undefined;pinch=undefined;}},true);
      }
      // Paste the viewer's own clipboard as text. Squire forwards Ctrl/Cmd+V
      // as a key, which pastes the remote machine's clipboard instead. A
      // focused canvas is not editable, so the shortcut moves focus to a
      // hidden field and the browser pastes there. The shortcut never
      // reaches the remote page, even when this clipboard has no text, so
      // the remote machine's clipboard is never pasted.
      const beelinePaste=document.createElement('textarea');
      beelinePaste.setAttribute('aria-hidden','true');beelinePaste.tabIndex=-1;
      beelinePaste.style.cssText='position:fixed;left:-1000px;top:0;width:1px;height:1px;opacity:0';document.body.append(beelinePaste);
      addEventListener('keydown',event=>{if(!(event.ctrlKey||event.metaKey)||event.altKey||event.key.toLowerCase()!=='v'||document.activeElement!==beelineCanvas)return;
        event.stopImmediatePropagation();beelinePaste.value='';beelinePaste.focus();},true);
      beelinePaste.addEventListener('paste',event=>{event.preventDefault();event.stopImmediatePropagation();
        const text=event.clipboardData?.getData('text/plain');beelineCanvas.focus();if(text)sendText(text);});
      beelinePaste.addEventListener('keyup',()=>beelineCanvas.focus());
      addEventListener('message',event=>{if(event.source!==window||event.data?.type!=='viewer-paste'||event.data.id!=='${id}')return;
        if(typeof event.data.text==='string'&&event.data.text)sendText(event.data.text);});
      // Signal a decoded canvas paint, not merely the receipt of JPEG bytes.
      let beelineFirstFrame=false;
      const beelineContext=beelineCanvas?.getContext('2d');
      if(beelineContext){const draw=beelineContext.drawImage.bind(beelineContext);
        beelineContext.drawImage=(...args)=>{draw(...args);if(beelineFirstFrame)return;beelineFirstFrame=true;
          requestAnimationFrame(()=>requestAnimationFrame(()=>{const value={type:'computer-first-frame',id:'${id}',at:Date.now()};
            parent.postMessage(value,'*');window.ReactNativeWebView?.postMessage(JSON.stringify(value));}));};}
      ${channel.lastFrame ? `if(!beelinePreview)socket.dispatchEvent(new MessageEvent('message',{data:atob('${channel.lastFrame.data.toString('base64')}')}));` : ''}
      socket.addEventListener('close',async()=>{
        const notify=type=>{const value={type,id:'${id}'};parent.postMessage(value,'*');window.ReactNativeWebView?.postMessage(JSON.stringify(value));};
        try{const reply=await fetch('status'+location.search,{cache:'no-store'});const state=await reply.json();
          if(state.status==='live'&&!new URLSearchParams(location.search).has('reconnected')){
            const next=new URL(location.href);next.searchParams.set('reconnected','1');location.replace(next.href);return;
          }
          notify(state.status==='ended'?'computer-ended':'computer-unavailable');
        }catch{notify('computer-unavailable');}
      });
    </script>`;
    const securedHtml = html.replace(/new URL\((["'])stream\1,\s*location\.href\)/, 'new URL("stream" + location.search, location.href)');
    if (securedHtml === html) { serveComputerRetry(request, response, id); return; }
    // Keep Beeline viewer query parameters (access, preview, warm, reconnected)
    // even when Squire 1.4.x reassigns endpoint.search with viewport parameters.
    const streamAuthBridge = `<script>(()=>{
      const NativeWebSocket=window.WebSocket;
      const streamPath=new URL('stream',location.href).pathname;
      window.WebSocket=new Proxy(NativeWebSocket,{
        construct(Target,args){
          const next=[...args];
          if(next.length>0){
            try{
              const target=new URL(String(next[0]),location.href);
              if(target.host===location.host&&target.pathname===streamPath){
                for(const [key,value] of new URLSearchParams(location.search)){
                  if(!target.searchParams.has(key)||key==='access'||key==='preview'||key==='warm'||key==='reconnected')
                    target.searchParams.set(key,value);
                }
                next[0]=target.href;
              }
            }catch{}
          }
          return new Target(...next);
        }
      });
    })();</script>`;
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
      'server-timing': `squire-html;dur=${Date.now() - fetchStartedAt};desc="${htmlWasCached ? 'cached' : 'fetched'}"`,
      'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' wss: ws:; base-uri 'none'; form-action 'none'",
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    });
    // The viewer owns every gesture: a page-level zoom would move the whole
    // layout and cancel the two-finger pointer stream before the bridge sees it.
    const withoutUpstreamViewport = securedHtml.replace(/<meta[^>]*name\s*=\s*["']?viewport["']?[^>]*>/gi, '');
    response.end(withoutUpstreamViewport.replace('</head>', `${coverStyle}${streamAuthBridge}</head>`).replace('</body>', `${bridge}</body>`));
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
  if (!path.endsWith('/stream')) { socket.destroy(); return; }
  const upstreamUrl = new URL(row.upstream_url);
  const target = new URL('stream', upstreamUrl);
  if (target.protocol === 'https:') target.protocol = 'wss:';
  if (target.protocol === 'http:') target.protocol = 'ws:';
  if (!['ws:', 'wss:'].includes(target.protocol)) { socket.destroy(); return; }
  const query = new URL(request.url ?? '/', 'http://beeline.local').searchParams;
  for (const key of SQUIRE_VIEWPORT_PARAMS) {
    const value = query.get(key);
    if (value !== null) target.searchParams.set(key, value);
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
      const headers: Record<string, string> = { Origin: upstreamUrl.origin };
      if (channel.upstreamCookie) headers.Cookie = channel.upstreamCookie;
      upstream = new WebSocket(target.toString(), { maxPayload: 2 * 1024 * 1024, headers });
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
      if (message.type && ['touch', 'pointer', 'wheel', 'text', 'key', 'click'].includes(message.type)) {
        const category = message.type === 'wheel' ? 'scroll'
          : message.type === 'text' ? 'typing' : message.type === 'key' ? 'key' : 'pointer';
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
        let destination: string | undefined;
        try {
          const url = new URL(message.url ?? message.origin ?? '');
          if (url.protocol === 'http:' || url.protocol === 'https:') {
            url.username = ''; url.password = '';
            destination = url.href;
          }
        } catch { /* Internal browser URLs are not shared. */ }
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
        }).catch((error: unknown) => { fetchError = error; return undefined; });
        if (reply?.ok) {
          const cookie = mergeCookieHeader(channel.upstreamCookie, reply.headers);
          if (cookie) channel.upstreamCookie = cookie;
        }
        if ((reply && (reply.status === 404 || reply.status === 410 || (reply.status === 530 && row.expires_at == null)))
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
