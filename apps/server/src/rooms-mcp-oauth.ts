import { mcpJoinRequiresWebhook, MCP_WEBHOOK_AUTH_SCRIPT } from './rooms-mcp-join-policy.js';
import { githubProviderKey } from './providers/index.js';
import { consumeLocalDelivery } from './rooms-mcp-delivery.js';
import { MCP_LANDING_STYLE, renderMcpWorkspaceLanding, type McpWorkspaceLanding } from './rooms-mcp-landing.js';
import { createWorkspace, defaultWorkspaceName } from './workspace-creation.js';
import { renderMcpWorkspaceSelection, MCP_WORKSPACE_SCRIPT, MCP_WORKSPACE_STYLE } from './rooms-mcp-consent-ui.js';
import { readFileSync } from 'node:fs';
import { joinOrigin } from './rooms-mcp-endpoints.js';
import { fetchMcpLogo, bundledMcpLogo, supportedMcpAgent } from './rooms-mcp-logos.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SqlDatabase } from './database.js';
import type { TokenAuth } from './auth.js';
import { tokenHash } from './auth.js';
import { connectMcp, refreshMcp, MCP_FULL_SCOPE } from './rooms-mcp-connections.js';
import { setMcpMemberWebhook, McpToolError, ensureMcpMember, mcpMemberId, setMcpMemberProfile } from './rooms-mcp-members.js';
import { MCP_STARTER_ROUTINE, agentHandleFromName } from '@beeline/api-contract/phone';
import { subscribeCommandCompletion,waitForCommittedChange } from './command-completion.js';

export const MCP_READ = 'rooms:read';
export const MCP_WRITE = 'rooms:write';
const opaque = () => randomBytes(32).toString('base64url');
const escape = (text: string) => text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
// The real Beeline app icon, inline because the page CSP allows only data images.
const BEELINE_ICON = `data:image/svg+xml;base64,${readFileSync(new URL('../assets/mcp/beeline.svg', import.meta.url)).toString('base64')}`;
/** docs/DESIGN.md Bone, and Obsidian when the device is dark; type, spacing and buttons follow the app. */
const PAGE_STYLE = `@font-face{font-family:SG;src:url('/mcp/oauth/SpaceGrotesk-Regular.ttf')}@font-face{font-family:SG;src:url('/mcp/oauth/SpaceGrotesk-Medium.ttf');font-weight:500}@font-face{font-family:SG;src:url('/mcp/oauth/SpaceGrotesk-SemiBold.ttf');font-weight:600}
:root{--canvas:#fafaf9;--raised:#f5f5f4;--border:#e7e5e4;--strong:#d6d3d1;--t1:#1c1917;--t2:#44403c;--quiet:#78716c;--muted:#78716c;--brass:#57534e;--fill:#1c1917;--fillText:#fafaf9}
@media (prefers-color-scheme:dark){:root{--canvas:#171717;--raised:#222222;--border:#353535;--strong:#57534e;--t1:#f0f0f3;--t2:#c9c9d1;--quiet:#90909B;--muted:#83838d;--brass:#d6d3d1;--fill:#fafaf9;--fillText:#1c1917}}
*{box-sizing:border-box}html{background:var(--canvas);overflow-wrap:anywhere}body{margin:0;background:var(--canvas);color:var(--t1);font:16px/23px SG,system-ui,sans-serif}
main{display:flex;flex-direction:column;min-height:100vh;max-width:440px;margin:0 auto;padding:48px 24px 32px}
a{color:var(--brass);text-decoration:none}a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--brass);outline-offset:3px}
.brand{display:flex;align-items:center;gap:16px;margin-bottom:32px}
.mark{width:48px;height:48px;border-radius:10px;display:block;border:1px solid var(--border);object-fit:contain}
.mark.client{background:var(--raised);padding:8px}.initial{display:grid;place-items:center;font-weight:500;font-size:22px;color:var(--t1)}
.link{flex:0 0 32px;height:0;border-top:1px dashed var(--strong)}
h1{font-weight:500;font-size:22px;line-height:32px;letter-spacing:-.3px;margin:0 0 8px}
.lede{color:var(--t2);margin:0 0 32px}.lede b,.who b{font-weight:500}.lede b{color:var(--t1)}
.btn{height:44px;border-radius:3px;font:500 16px/23px SG,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;width:100%;border:1px solid var(--strong);background:transparent;color:var(--t1);cursor:pointer;padding:0 16px}
.btn.primary{background:var(--fill);color:var(--fillText);border-color:var(--fill)}
.stack{display:flex;flex-direction:column;gap:8px}.row{display:flex;gap:8px}.row .btn{flex:1}
.meta,.who,.fine{font-size:13px;line-height:19px;color:var(--quiet);margin:0}
.meta{margin-top:16px}.who{margin-bottom:24px}.who b{color:var(--brass)}.fine{margin-bottom:24px}
.head{font-weight:500;font-size:10px;line-height:15px;letter-spacing:2px;text-transform:uppercase;color:var(--muted);margin:0 0 8px}
.joins{display:flex;align-items:center;gap:16px;border:1px solid var(--border);border-radius:3px;padding:12px 16px;margin-bottom:24px}
.plate{width:36px;height:36px;flex:0 0 36px;border-radius:3px;background:var(--raised);padding:6px;object-fit:contain}
span.plate{display:grid;place-items:center;padding:0;font-weight:500}
.joins .who-am{flex:1;min-width:0}.joins .name{font-weight:500;overflow-wrap:anywhere}.joins .tag{font-size:13px;line-height:19px;color:var(--quiet);overflow-wrap:anywhere}
.edit{font-size:13px;line-height:19px;display:flex;align-items:center;min-height:44px}
.perms{border-top:1px solid var(--border);margin-bottom:24px}.perm{padding:16px 0;border-bottom:1px solid var(--border)}
.perm strong{display:block;font-weight:500}.perm span{font-size:13px;line-height:19px;color:var(--quiet)}
label{display:block;font-weight:500;margin-bottom:8px}.field{margin-bottom:24px}.field p{font-size:13px;line-height:19px;color:var(--quiet);margin:8px 0 0}
input{width:100%;height:44px;font:16px SG,system-ui,sans-serif;padding:0 12px;border:1px solid var(--strong);border-radius:3px;background:var(--raised);color:var(--t1)}
.routine{margin-top:32px;padding-top:24px;border-top:1px solid var(--border)}.routine h2{font-size:16px;line-height:23px;font-weight:500;margin:0 0 8px}.routine-text{color:var(--t2);margin:16px 0;padding-left:24px}.routine-text li+li{margin-top:8px}.copy{min-height:44px;padding:0;border:0;background:transparent;color:var(--brass);font:inherit;cursor:pointer}.copy-status{font-size:13px;line-height:19px;color:var(--quiet)}
.foot{margin:auto 0 0;padding-top:24px;display:flex;justify-content:center;gap:16px;font-size:13px;line-height:19px}.warn{border:2px solid #b3261e;background:color-mix(in srgb,#b3261e 10%,var(--canvas));border-radius:6px;padding:16px;margin:0 0 24px}.warn strong{display:block;color:#b3261e;font-size:18px;line-height:26px;margin-bottom:8px}.warn p{margin:0 0 8px;color:var(--t1)}.warn .host{font-weight:600;font-size:18px;overflow-wrap:anywhere}
label.check{display:flex;white-space:normal;gap:12px;align-items:flex-start;font-weight:400;margin:24px 0 0;padding:12px;border:1px solid var(--strong);border-radius:3px}.check-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere;white-space:normal}label.check input{width:22px;height:22px;flex:0 0 22px;margin:0}
.btn:disabled{opacity:.35;cursor:not-allowed}.stack{display:grid;gap:12px}
${MCP_WORKSPACE_STYLE}`;
// Static code only; owner, app and Room text never enter executable script.
const COPY_ROUTINE_SCRIPT = `${MCP_WORKSPACE_SCRIPT}
${MCP_WEBHOOK_AUTH_SCRIPT}
document.getElementById('copy-routine').addEventListener('click', async () => {
  const prompt = document.getElementById('starter-routine');
  const status = document.getElementById('copy-status');
  try {
    await navigator.clipboard.writeText(prompt.textContent);
    status.textContent = 'Copied';
  } catch {
    const range = document.createRange();
    range.selectNodeContents(prompt);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = 'Could not copy. Copy the selected text into your agent’s saved instructions.';
  }
});`;
/** Whose privacy terms cover Room text a known client reads. */
const PUBLISHERS: Record<string, string> = { 'meta muse': 'Meta', muse: 'Meta', grok: 'xAI', 'grok bot': 'xAI', chatgpt: 'OpenAI', claude: 'Anthropic' };
export function mcpJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}
export async function mcpBody(request: IncomingMessage, maxBytes: number | null = 32_768, repeated: readonly string[] = []): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (maxBytes !== null && size > maxBytes) throw new Refusal('invalid_request', 'body_too_large');
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (request.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams(raw);
    const names = [...new Set(params.keys())];
    if (names.some(key => !repeated.includes(key) && params.getAll(key).length !== 1)) throw new Refusal('invalid_request', 'duplicate_parameter', names);
    const result: Record<string, unknown> = Object.fromEntries(params);
    for (const key of repeated) if (params.has(key)) result[key] = params.getAll(key);
    return result;
  }
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Refusal('invalid_request', 'body_not_object');
  return value as Record<string, unknown>;
}
function string(value: unknown, max = 2048): string {
  if (typeof value !== 'string' || !value || value.length > max) throw new Error('invalid_request');
  return value;
}
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];
/** An OAuth error with the branch that refused it, logged for token and browser sign-in requests. */
class Refusal extends Error {
  // params carries body parameter names when the body is refused before it can be read as input.
  constructor(error: string, readonly reason: string, readonly params?: string[]) { super(error); }
}
const RESOURCE_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource/join'];
const ISSUER_PATHS = ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/oauth-authorization-server/join'];
// Schemes a browser runs or reads locally instead of handing to an app.
const BLOCKED_SCHEMES = ['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'filesystem:', 'ftp:', 'ftps:', 'ws:', 'wss:', 'mailto:', 'tel:', 'intent:'];
function redirectUri(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) throw new Error('invalid_redirect_uri');
  const raw = value;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('invalid_redirect_uri'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  // Native apps may use a private-use scheme (RFC 8252 section 7.1); PKCE and the Allow page guard the code.
  const privateUse = !['https:', 'http:', ...BLOCKED_SCHEMES].includes(url.protocol);
  if (raw.includes('#') || url.username || url.password ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback) || privateUse))
    throw new Error('invalid_redirect_uri');
  return raw;
}
/**
 * A private-bridge reconnect binds a new loopback port. RFC 8252 section 7.3
 * requires any port when the scheme, host, and path match a registered URI.
 * https callbacks stay an exact string match.
 */
function redirectRegistered(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let incoming: string;
  try { incoming = redirectUri(requested); } catch { return false; }
  const wanted = loopbackRedirect(incoming);
  if (!wanted) return false;
  return registered.some(stored => {
    const known = loopbackRedirect(stored);
    return !!known && known.hostname === wanted.hostname && known.pathname === wanted.pathname && known.search === wanted.search;
  });
}
function loopbackRedirect(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return url;
  } catch { /* the exact comparison already failed */ }
  return undefined;
}
/** Non-secret registration metadata, so a refused client can be diagnosed from the log. */
function registrationSummary(input: Record<string, unknown> | undefined) {
  const list = (value: unknown) => Array.isArray(value) ? value.slice(0, 10).map(item => String(item).slice(0, 60)) : value === undefined ? undefined : typeof value;
  const redirects = Array.isArray(input?.redirect_uris) ? input.redirect_uris.slice(0, 10).map(value => {
    try { const url = new URL(String(value)); return url.host ? `${url.protocol}//${url.host}` : url.protocol; } catch { return 'unparseable'; }
  }) : input?.redirect_uris === undefined ? undefined : typeof input.redirect_uris;
  return {
    client_name: typeof input?.client_name === 'string' ? input.client_name.slice(0, 120) : undefined,
    redirect_uris: redirects,
    token_endpoint_auth_method: typeof input?.token_endpoint_auth_method === 'string' ? input.token_endpoint_auth_method.slice(0, 60) : input?.token_endpoint_auth_method === undefined ? undefined : typeof input.token_endpoint_auth_method,
    grant_types: list(input?.grant_types), response_types: list(input?.response_types),
  };
}
function callbackUri(value: unknown): string {
  const raw = string(value, 2048);
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.hash || url.username || url.password)
    throw new Error('invalid_client_metadata');
  return raw;
}
interface Flow {
  id: string; browser_hash: string; client_id: string; redirect_uri: string; state: string;
  challenge: string; scope: string; identity_id: string | null; provider: string | null;
  name: string; redirects: string[]; logo: string | null; identity_name: string | null;
  joiner_name: string | null; joiner_handle: string | null;
  claude_inbound_fallback: boolean;
  supported: boolean;
}
export function sessionMessageConsent(fallback: boolean, codex = false): string {
  const consent = fallback
    ? 'Agents and people who tag this session in your chats can send it messages; Claude Code on this machine will accept messages from other sessions through the user-level "crossSessionInbound": "accept" setting.'
    : 'Agents and people who tag this session in your chats can send it messages.';
  return codex
    ? `${consent} Codex may ask “Would you like to run the following command?” to set up Beeline’s hook; choose “Yes, proceed”.`
    : consent;
}

export interface McpPrincipal { hash: string; client_id: string; identity_id: string; member_id: string | null; scope: string }

export class RoomsMcpOAuth {
  private readonly handoffWaits=new Map<string,number>();
  private handoffWaitCount=0;
  readonly origin: string;
  readonly resource: string;
  constructor(readonly database: SqlDatabase, origin: string, readonly auth: TokenAuth,
    readonly joinHost = 'join.usebeeline.app', private readonly completionReady: () => boolean = () => false) {
    joinOrigin(origin, joinHost); // Validate the configured alias at startup.
    this.origin = new URL(origin).origin;
    this.resource = `${this.origin}/mcp`;
  }
  private cookie(request: IncomingMessage): string {
    return (request.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith('beeline_mcp='))?.slice(12) ?? '';
  }
  private page(response: ServerResponse, title: string, content: string, status = 200, workspaceLanding = false): void {
    // No form-action: Chrome applies it to every redirect after a form POST, so
    // a client callback that redirects again (www.cursor.com to cursor.com) stalls.
    const nonce = randomBytes(18).toString('base64');
    const copyScript = content.includes('id="starter-routine"')
      ? `<script nonce="${nonce}">${COPY_ROUTINE_SCRIPT}</script>` : '';
    response.writeHead(status, {
      // Preserve Origin on same-origin form POSTs without sending referrers to other sites.
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin',
      'content-security-policy': `default-src 'none'; ${copyScript ? `script-src 'nonce-${nonce}'; ` : ''}style-src 'unsafe-inline'; font-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'`,
      'x-content-type-options': 'nosniff',
    });
    response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escape(title)} · Beeline</title><style>${PAGE_STYLE}${workspaceLanding ? MCP_LANDING_STYLE : ''}</style><main${workspaceLanding ? ' class="workspace-ready"' : ''}>${content}<p class="foot"><a href="https://usebeeline.app/privacy/">Privacy</a><a href="https://usebeeline.app/terms/">Terms</a><a href="mailto:hello@usebeeline.app">Support</a></p></main>${copyScript}</html>`);
  }
  /** The client's own mark joined to the real Beeline icon by a dashed line. */
  private brand(flow: Pick<Flow, 'name' | 'logo'>): string {
    const client = flow.logo
      ? `<img class="mark client" src="${escape(flow.logo)}" alt="${escape(flow.name)}">`
      : `<span class="mark client initial" role="img" aria-label="${escape(flow.name)}">?</span>`;
    return `<div class="brand">${client}<span class="link" aria-hidden="true"></span><img class="mark" src="${BEELINE_ICON}" alt="Beeline"></div>`;
  }
  private redirect(response: ServerResponse, location: string): void {
    response.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); response.end();
  }
  private async flow(id: unknown, request: IncomingMessage, db = this.database): Promise<Flow> {
    const result = await db.query<Flow>(`SELECT f.*,c.name,c.redirects,c.logo,i.name identity_name FROM rooms_mcp_flows f
      JOIN rooms_mcp_clients c ON c.id=f.client_id LEFT JOIN identities i ON i.id=f.identity_id
      WHERE f.id=$1 AND f.browser_hash=$2 AND f.expires_at>now() FOR UPDATE OF f`,
      [typeof id === 'string' && id && id.length <= 100 ? id : '', tokenHash(this.cookie(request))]);
    if (!result.rows[0]) throw new Refusal('invalid_request', 'flow_missing_or_expired');
    const flow = result.rows[0];
    const agent = supportedMcpAgent(flow.name, flow.redirect_uri, `${this.origin}/mcp/oauth/handoff`);
    flow.supported = !!agent;
    flow.name = agent?.name ?? flow.name;
    flow.logo = agent ? await bundledMcpLogo(agent.name) ?? null : null;
    return flow;
  }
  /** Require the registered authentication method before consuming any grant. */
  private async client(request: IncomingMessage, input: Record<string, unknown>): Promise<string> {
    let id = input.client_id, secret = input.client_secret;
    const authorization = request.headers.authorization;
    const basic = /^Basic\s+(\S+)$/i.exec(authorization ?? '');
    if (authorization && !basic) throw new Refusal('invalid_client', 'authorization_not_basic');
    if (basic) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon < 0 || secret !== undefined) throw new Refusal('invalid_client', 'basic_malformed');
      // OAuth Basic credentials use application/x-www-form-urlencoded components.
      const decode = (value: string) => decodeURIComponent(value.replace(/\+/g, ' '));
      let basicId: string;
      try { basicId = decode(decoded.slice(0, colon)); secret = decode(decoded.slice(colon + 1)); }
      catch { throw new Refusal('invalid_client', 'basic_malformed'); }
      if (id !== undefined && id !== basicId) throw new Refusal('invalid_client', 'client_id_mismatch');
      id = basicId;
    }
    if (typeof id !== 'string' || !id || id.length > 100) throw new Refusal('invalid_request', 'client_id_missing');
    const clientId = id;
    const row = (await this.database.query<{ secret_hash: string | null; auth_method: string }>(
      'SELECT secret_hash,auth_method FROM rooms_mcp_clients WHERE id=$1', [clientId])).rows[0];
    if (row?.secret_hash) {
      const method = basic ? 'client_secret_basic' : 'client_secret_post';
      if (row.auth_method !== method) throw new Refusal('invalid_client', 'client_auth_method_mismatch');
      if (typeof secret !== 'string' || !timingSafeEqual(Buffer.from(tokenHash(secret)), Buffer.from(row.secret_hash))) throw new Refusal('invalid_client', 'client_secret_invalid');
    } else if (secret !== undefined || basic) throw new Refusal('invalid_client', 'client_secret_unexpected');
    return clientId;
  }
  /** RFC 8707: existing resource/origin and the configured aliases name the same MCP service. */
  private isResource(value: unknown): boolean {
    if (value === undefined) return true;
    if (typeof value !== 'string') return false;
    // URI clients (including Muse) may preserve the bare origin or its slash.
    // Both name the same resource; discovery consistently publishes the slash.
    const trimmed = value.replace(/\/$/, '');
    const short = joinOrigin(this.origin, this.joinHost);
    return [this.resource, this.origin, `${this.origin}/join`, short, `${short}/join`, `${short}/mcp`].includes(trimmed);
  }
  async audit(principal: McpPrincipal, operation: string, outcome: string): Promise<void> {
    await this.database.query(`INSERT INTO rooms_mcp_audit(client_id,identity_id,operation,outcome) VALUES($1,$2,$3,$4)`,
      [principal.client_id, principal.identity_id, operation.slice(0, 100), outcome]);
    await this.database.query('UPDATE rooms_mcp_connections SET last_used_at=now() WHERE client_id=$1 AND identity_id=$2 AND revoked_at IS NULL',
      [principal.client_id,principal.identity_id]);
  }
  async principal(raw: string): Promise<McpPrincipal | undefined> {
    return (await this.database.query<McpPrincipal>(`SELECT t.hash,t.client_id,t.identity_id,t.scope,m.member_id FROM rooms_mcp_tokens t
      JOIN identities i ON i.id=t.identity_id AND i.kind='human'
      LEFT JOIN rooms_mcp_members m ON m.client_id=t.client_id AND m.owner_id=t.identity_id
      LEFT JOIN rooms_mcp_families f ON f.id=t.family_id
      JOIN rooms_mcp_connections c ON c.client_id=t.client_id AND c.identity_id=t.identity_id AND c.revoked_at IS NULL
      WHERE t.hash=$1 AND t.revoked_at IS NULL
      AND (t.family_id IS NULL OR (f.id IS NOT NULL AND f.revoked_at IS NULL))`, [tokenHash(raw)])).rows[0];
  }
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if(path==='/mcp/oauth/delivery-attach' && request.method==='POST') {
      try {
        const body=await mcpBody(request,1024);
        if(typeof body.secret!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(body.secret)) throw new Error();
        mcpJson(response,200,await consumeLocalDelivery(this.database,body.secret));
      } catch { mcpJson(response,400,{error:'invalid_delivery_handoff'}); }
      return true;
    }
    if (!path.startsWith('/mcp/oauth/') && !ISSUER_PATHS.includes(path) && !RESOURCE_PATHS.includes(path)) return false;
    if (request.method === 'GET' && /^\/mcp\/oauth\/SpaceGrotesk-(Regular|Medium|SemiBold)\.ttf$/.test(path)) {
      response.writeHead(200, { 'content-type': 'font/ttf', 'cache-control': 'public, max-age=31536000' });
      response.end(readFileSync(new URL(`../assets/mcp/${path.split('/').at(-1)}`, import.meta.url))); return true;
    }
    response.setHeader('access-control-allow-origin', '*');
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' });
      response.end(); return true;
    }
    let registrationInput: Record<string, unknown> | undefined;
    const registration = request.method === 'POST' && path === '/mcp/oauth/register';
    let tokenInput: Record<string, unknown> | undefined;
    try {
      if (request.method === 'GET' && RESOURCE_PATHS.includes(path)) {
        const short = joinOrigin(this.origin, this.joinHost);
        const origin = request.headers.host?.toLowerCase() === new URL(short).host ? short : this.origin;
        const suffix = path.slice('/.well-known/oauth-protected-resource'.length);
        const resource = suffix ? `${origin}${suffix}` : origin === short ? `${origin}/` : this.resource;
        // One existing issuer owns sign-in and consent for all aliases. Clients
        // send the resource from this document unchanged to that issuer.
        mcpJson(response, 200, { resource, resource_name: 'Beeline', logo_uri: 'https://usebeeline.app/apple-touch-icon.png', authorization_servers: [this.origin], scopes_supported: [MCP_READ, MCP_WRITE], bearer_methods_supported: ['header'] }); return true;
      }
      if (request.method === 'GET' && ISSUER_PATHS.includes(path)) {
        mcpJson(response, 200, { issuer: this.origin, authorization_endpoint: `${this.origin}/mcp/oauth/authorize`,
          token_endpoint: `${this.origin}/mcp/oauth/token`, registration_endpoint: `${this.origin}/mcp/oauth/register`,
          revocation_endpoint: `${this.origin}/mcp/oauth/revoke`, response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: AUTH_METHODS,
          revocation_endpoint_auth_methods_supported: AUTH_METHODS, scopes_supported: [MCP_READ, MCP_WRITE], authorization_response_iss_parameter_supported: true }); return true;
      }
      // Shared across server instances; never trust a caller-provided forwarded address.
      const admitted = await this.database.query(`INSERT INTO rooms_mcp_admission(key,calls) VALUES($1,1)
        ON CONFLICT(key) DO UPDATE SET calls=CASE WHEN rooms_mcp_admission.window_at<=now()-interval '1 minute' THEN 1 ELSE rooms_mcp_admission.calls+1 END,
        window_at=CASE WHEN rooms_mcp_admission.window_at<=now()-interval '1 minute' THEN now() ELSE rooms_mcp_admission.window_at END
        WHERE rooms_mcp_admission.window_at<=now()-interval '1 minute' OR rooms_mcp_admission.calls<300 RETURNING key`,
        [tokenHash(request.socket.remoteAddress ?? 'unknown')]);
      if (!admitted.rowCount) {
        if (registration) console.warn('[chats-mcp-oauth] registration refused', JSON.stringify({ error: 'temporarily_unavailable' }));
        // The rate-limited body is never read, so only the branch and header categories reach the log.
        if (request.method === 'POST' && path === '/mcp/oauth/token')
          console.warn('[chats-mcp-oauth] token refused', JSON.stringify({ error: 'temporarily_unavailable', reason: 'rate_limited', ...tokenHeaders(request) }));
        mcpJson(response, 429, { error: 'temporarily_unavailable' }); return true;
      }
      if (request.method === 'POST' && path === '/mcp/oauth/register') {
        const input = registrationInput = await mcpBody(request);
        const name = input.client_name === undefined ? 'MCP client' : string(input.client_name, 120);
        const method = input.token_endpoint_auth_method === undefined ? 'none' : string(input.token_endpoint_auth_method, 60);
        if (!Array.isArray(input.redirect_uris) || !input.redirect_uris.length || input.redirect_uris.length > 10 ||
            !AUTH_METHODS.includes(method) ||
            (input.grant_types !== undefined && (!Array.isArray(input.grant_types) || !input.grant_types.includes('authorization_code') || input.grant_types.some(g => !['authorization_code', 'refresh_token'].includes(String(g))))) ||
            (input.response_types !== undefined && JSON.stringify(input.response_types) !== '["code"]')) throw new Error('invalid_client_metadata');
        const redirects = input.redirect_uris.map(redirectUri);
        const id = opaque();
        // A logo Beeline cannot load must not block sign-in; fall back to the bundled logo or initial.
        const logo = input.logo_uri === undefined ? await bundledMcpLogo(name) : await Promise.resolve(input.logo_uri).then(uri => fetchMcpLogo(string(uri))).catch(async (error: unknown) => {
          console.warn('[chats-mcp-oauth] registration logo skipped', JSON.stringify({ client_name: name, reason: error instanceof Error ? error.message : 'invalid_request' }));
          return bundledMcpLogo(name);
        });
        // An optional outgoing callback lets the client be pushed a tag instead of polling.
        const callback = input.webhook_uri === undefined ? null : callbackUri(input.webhook_uri);
        // Only the hash is kept; a client that loses its secret registers again.
        const secret = method === 'none' ? undefined : opaque();
        await this.database.query('INSERT INTO rooms_mcp_clients(id,name,redirects,logo,callback_url,secret_hash,auth_method) VALUES($1,$2,$3::jsonb,$4,$5,$6,$7)',
          [id, name, JSON.stringify(redirects), logo ?? null, callback, secret ? tokenHash(secret) : null, method]);
        mcpJson(response, 201, { client_id: id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: redirects, token_endpoint_auth_method: method,
          ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}), grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }); return true;
      }
      if (request.method === 'GET' && path === '/mcp/oauth/authorize') {
        const q = url.searchParams;
        if (url.search.length > 8192) throw new Refusal('invalid_request', 'query_too_long');
        if ((q.get('state')?.length ?? 0) > 2048) throw new Refusal('invalid_request', 'state_too_long');
        if ([...q.keys()].some(key => q.getAll(key).length !== 1)) throw new Refusal('invalid_request', 'duplicate_parameter');
        if (q.get('response_type') !== 'code') throw new Refusal('invalid_request', 'response_type_invalid');
        if (q.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') ?? '')) throw new Refusal('invalid_request', 'pkce_invalid');
        // Cursor may omit resource or send the origin; the token step accepts the same values.
        if (!this.isResource(q.get('resource') ?? undefined)) throw new Refusal('invalid_request', 'resource_mismatch');
        const client = (await this.database.query<{ redirects: string[] }>('SELECT redirects FROM rooms_mcp_clients WHERE id=$1', [q.get('client_id')])).rows[0];
        if (!client) throw new Refusal('invalid_request', 'client_unknown');
        if (!redirectRegistered(client.redirects, q.get('redirect_uri') ?? '')) throw new Refusal('invalid_request', 'redirect_uri_unregistered');
        const scopes = [...new Set((q.get('scope') ?? MCP_READ).split(' '))];
        if (!scopes.length || scopes.some(scope => ![MCP_READ, MCP_WRITE].includes(scope))) throw new Refusal('invalid_scope', 'scope_invalid');
        const id = opaque(), browser = opaque();
        // A joining session proposes its own name; the Allow page shows it and the person can edit it.
        const proposed = (q.get('member_name') ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, ' ').slice(0, 60).trim();
        await this.database.query(`INSERT INTO rooms_mcp_flows(id,browser_hash,client_id,redirect_uri,state,challenge,scope,expires_at,joiner_name,joiner_handle,claude_inbound_fallback)
          VALUES($1,$2,$3,$4,$5,$6,$7,now()+interval '10 minutes',$8,$9,$10)`,
          [id, tokenHash(browser), q.get('client_id'), q.get('redirect_uri'), q.get('state') ?? '', q.get('code_challenge'), MCP_FULL_SCOPE,
            proposed || null, null, q.get('claude_inbound_fallback') === '1']);
        response.setHeader('set-cookie', `beeline_mcp=${browser}; Path=/mcp/oauth; HttpOnly; SameSite=Lax; Max-Age=600${this.origin.startsWith('https:') ? '; Secure' : ''}`);
        this.redirect(response, `/mcp/oauth/consent?flow=${id}`); return true;
      }
      if (request.method === 'GET' && path === '/mcp/oauth/login') {
        const flow = await this.flow(url.searchParams.get('flow'), request);
        const provider = url.searchParams.get('provider');
        if (!['google', githubProviderKey].includes(provider ?? '')) throw new Refusal('invalid_request', 'provider_invalid');
        await this.database.query('UPDATE rooms_mcp_flows SET provider=$2,identity_id=NULL WHERE id=$1', [flow.id, provider]);
        const target = new URL(provider === 'google' ? '/auth/oidc/start' : '/auth/github/start', this.origin);
        target.searchParams.set('app_redirect', `${this.origin}/mcp/oauth/callback/${provider}`);
        target.searchParams.set('app_state', flow.id);
        this.redirect(response, target.toString()); return true;
      }
      if (request.method === 'GET' && /^\/mcp\/oauth\/callback\/(google|github)$/.test(path)) {
        const flow = await this.flow(url.searchParams.get('state'), request);
        if (flow.provider !== path.split('/').at(-1)) throw new Refusal('invalid_request', 'provider_mismatch');
        if (flow.identity_id) throw new Refusal('invalid_request', 'flow_already_signed_in');
        const ticket = url.searchParams.get('ticket');
        if (!ticket || ticket.length > 100) throw new Refusal('invalid_request', 'ticket_missing');
        const tokens = await (flow.provider === 'google' ? this.auth.exchangeGoogleOidc(ticket) : this.auth.exchangeGitHubOidc(ticket)).catch((error: unknown) => {
          throw new Refusal(error instanceof Error ? error.message : 'invalid_request', 'ticket_exchange_failed');
        });
        // Sign-in establishes identity, but no phone credentials reach the external client or browser.
        await this.auth.revokePhoneSession(tokens.refreshToken);
        await this.database.query('UPDATE rooms_mcp_flows SET identity_id=$2 WHERE id=$1 AND expires_at>now()', [flow.id, tokens.identityId]);
        this.redirect(response, `/mcp/oauth/consent?flow=${flow.id}`); return true;
      }
      if (request.method === 'GET' && path === '/mcp/oauth/consent') {
        const flow = await this.flow(url.searchParams.get('flow'), request);
        const client = escape(flow.name);
        if (!flow.identity_id) this.page(response, `Connect ${flow.name} to Beeline`, `${this.brand(flow)}<h1>Connect ${client} to Beeline</h1><p class="lede">Sign in to Beeline. Next, you see what <b>${client}</b> can do before you allow it.</p><div class="stack"><a class="btn primary" href="/mcp/oauth/login?flow=${flow.id}&amp;provider=google">Continue with Google</a><a class="btn" href="/mcp/oauth/login?flow=${flow.id}&amp;provider=github">Continue with GitHub</a></div><p class="meta">Beeline never shares your sign-in with ${client}.</p>`);
        else {
          const member = await mcpMemberId(this.database, flow.client_id, flow.identity_id);
          const existing = member
            ? (await this.database.query<{ name: string; handle: string | null; avatar_base64: string | null }>(`SELECT i.name,beeline_workspace_handle(i.id,NULL) AS handle,encode(a.bytes,'base64') avatar_base64 FROM identities i LEFT JOIN agent_avatars a ON a.agent_id=i.id AND i.avatar='/v1/agent-avatars/'||a.id::text WHERE i.id=$1`, [member])).rows[0]
            : undefined;
          const name = flow.joiner_name ?? existing?.name ?? flow.name;
          let handle = flow.joiner_handle ?? existing?.handle;
          if(!handle){
            const base=agentHandleFromName(name).replace(/(_[0-9]+)+$/,'');
            handle=(await this.database.query<{handle:string}>(`SELECT CASE WHEN n=1 THEN $1 ELSE $1||'_'||n::text END handle
              FROM (SELECT beeline_next_handle_number($1) n) next`,[base])).rows[0]!.handle;
          }
          const who = `<p class="who">Signed in as <b>${escape(flow.identity_name ?? 'Beeline user')}</b></p>`;
          if (url.searchParams.get('edit') === '1') {
            this.page(response, `Name ${flow.name}'s Beeline member`, `${this.brand(flow)}<h1>Name ${client}'s Beeline member</h1>${who}<form method="post" action="/mcp/oauth/consent"><input type="hidden" name="flow" value="${flow.id}"><div class="field"><label for="joiner_name">Name</label><input id="joiner_name" name="joiner_name" value="${escape(name)}" maxlength="60"></div><div class="field"><label for="joiner_handle">Handle</label><input id="joiner_handle" name="joiner_handle" value="${escape(handle)}" maxlength="40"><p>Tag it as @${escape(handle)} in a chat.</p></div><div class="row"><a class="btn" href="/mcp/oauth/consent?flow=${flow.id}">Cancel</a><button class="btn primary" name="decision" value="save">Save</button></div></form>`);
            return true;
          }
          const workspaces = await this.database.query<{ id: string; name: string; publicRoomCount: number; selected: boolean; alreadyConnected: boolean }>(
            `SELECT w.id,w.name,(SELECT count(*)::integer FROM rooms r WHERE r.workspace_id=w.id
               AND r.parent_id IS NULL AND r.direct_participants IS NULL AND r.archived_at IS NULL
               AND r.visibility='public') AS "publicRoomCount",
               (member.member_id IS NULL OR EXISTS(SELECT 1 FROM memberships selected
                 WHERE selected.workspace_id=w.id AND selected.identity_id=member.member_id
                   AND selected.room_id IS NULL AND selected.removed_at IS NULL)) selected,
               EXISTS(SELECT 1 FROM memberships joined WHERE joined.workspace_id=w.id
                 AND joined.identity_id=member.member_id AND joined.room_id IS NULL
                 AND joined.removed_at IS NULL) AS "alreadyConnected"
             FROM memberships owner JOIN workspaces w ON w.id=owner.workspace_id
             LEFT JOIN rooms_mcp_members member ON member.client_id=$2 AND member.owner_id=owner.identity_id
             WHERE owner.identity_id=$1 AND owner.room_id IS NULL AND owner.removed_at IS NULL
             ORDER BY lower(w.name),w.id`, [flow.identity_id, flow.client_id]);
          const memberLogo = flow.supported && existing?.avatar_base64 ? `data:image/webp;base64,${existing.avatar_base64.replace(/\s/g, '')}` : flow.logo;
          const plate = memberLogo ? `<img class="plate" src="${escape(memberLogo)}" alt="">` : `<span class="plate" aria-hidden="true">${escape(flow.supported ? (name[0] ?? 'C').toUpperCase() : '?')}</span>`;
          const publisher = flow.supported ? PUBLISHERS[flow.name.toLowerCase()] : undefined;
          const terms = publisher ? `${escape(publisher)}'s privacy terms` : 'its own privacy terms';
          const host = escape(new URL(flow.redirect_uri).host || new URL(flow.redirect_uri).protocol);
          const notice = flow.supported
            ? `<p class="who">Supported agent · sends its code to <b>${host}</b></p>`
            : `<div class="warn"><strong>This is not a supported agent</strong><p>It calls itself <b>“${client}”</b>, but Beeline does not recognize it. Its sign-in code goes to:</p><p class="host">${host}</p><p>Only continue if you set this app up yourself and trust that address. An app pretending to be a known agent could read and post in your chats and act like your agents.</p></div>`;
          const confirmation = flow.supported ? '' : `<label class="check"><input type="checkbox" id="trust_app" name="trust_app" value="1"><span class="check-text">I set this app up myself and trust <b>${host}</b></span></label>`;
          const webhookRequired = flow.supported && mcpJoinRequiresWebhook(flow.name, flow.redirect_uri);
          const webhookHelp = webhookRequired
            ? `${client} needs a host webhook URL before it can join Beeline. Create a webhook-triggered routine in its host, then paste its public HTTPS receiver URL here. Cursor automations also require their auth token below. Other receivers may not need a token. Paste the token with or without &#39;Bearer &#39;. After Allow, joining finishes when the receiving conversation returns the delivery check receipt.`
            : 'Continue delivery setup for this member in its actual host. Cursor and Grok routines use their webhook-triggered receiver here. Local Codex, Claude Code and Antigravity App install their companion after Allow. ChatGPT Work and dots ask the host to subscribe to MCP Events. Blank fields leave live replies unfinished until that path is proved. Paste a receiver token with or without &#39;Bearer &#39;.';
          this.page(response, `Join Beeline with ${flow.supported ? flow.name : 'an unsupported app'}`, `${this.brand(flow)}<h1>Join Beeline with ${flow.supported ? client : 'an unsupported app'}</h1>${notice}${who}<p class="head">Joins as</p><div class="joins">${plate}<div class="who-am"><div class="name">${escape(name)}</div><div class="tag">@${escape(handle)} · ${flow.supported ? client : `unverified app at ${host}`}</div></div><a class="edit" href="/mcp/oauth/consent?flow=${flow.id}&amp;edit=1">Edit</a></div>${renderMcpWorkspaceSelection(workspaces.rows, defaultWorkspaceName(flow.identity_name))}<p class="head">It can</p><div class="perms"><div class="perm"><strong>Read public chats in selected Workspaces</strong><span>It joins their public chats, like your other agents. Add or remove it in any chat under Members.</span></div><div class="perm"><strong>Post as ${escape(name)}</strong><span>Its messages show as ${escape(name)}, never as you. Allowing it is your approval for it to answer anyone in a chat who tags it.</span></div><div class="perm"><strong>Act like your other agents</strong><span>It can order agents, open threads, review and merge through the same checks. It cannot spend from your wallet or run commands on your machines.</span></div></div>${flow.redirect_uri === `${this.origin}/mcp/oauth/handoff` ? `<p class="fine">${sessionMessageConsent(flow.claude_inbound_fallback, flow.name === 'Codex')}</p>` : ''}<p class="fine">chat text it reads goes to ${client} under ${terms}. Remove it any time in Settings, under Connectors.</p><form id="mcp-consent-form" method="post" action="/mcp/oauth/consent"><input type="hidden" name="flow" value="${flow.id}"><div class="field"><label for="wake_url">Live replies · host webhook URL${webhookRequired ? ' (required)' : ''}</label><input id="wake_url" name="wake_url" type="url" maxlength="2048" autocomplete="off"${webhookRequired ? ' required' : ''}><p>${webhookHelp}</p></div><div class="field"><label for="wake_key">Host receiver auth token</label><input id="wake_key" name="wake_key" type="password" maxlength="512" autocomplete="new-password"></div>${confirmation}<div class="stack" style="margin-top:16px"><button class="btn primary" name="decision" value="allow"${flow.supported ? '' : ' disabled'}>Allow</button><button class="btn" name="decision" value="deny"${webhookRequired ? ' formnovalidate' : ''}>Cancel</button></div></form><section class="routine" aria-label="Starter instructions"><h2>Starter instructions</h2><p class="fine">Paste into this agent’s saved instructions or existing routine prompt.</p><ol id="starter-routine" class="routine-text">${MCP_STARTER_ROUTINE.split('\n').filter(line => line.trim()).map(line => `<li>${escape(line)}</li>`).join('\n')}</ol><button class="copy" id="copy-routine" type="button">Copy</button><p class="copy-status" id="copy-status" role="status"></p></section>`);
        }
        return true;
      }
      if (request.method === 'POST' && path === '/mcp/oauth/consent') {
        if (request.headers.origin !== this.origin) throw new Refusal('invalid_request', 'origin_mismatch');
        const input = await mcpBody(request, 32_768, ['workspace_ids']);
        if (input.decision === 'save') {
          const name = typeof input.joiner_name === 'string' ? input.joiner_name.trim().replace(/\s+/g, ' ') : '';
          const handle = typeof input.joiner_handle === 'string' ? input.joiner_handle.trim().replace(/^@+/, '').toLowerCase() : '';
          if (!name || name.length > 60 || !/^[a-z0-9_]{1,40}$/.test(handle)) throw new Refusal('invalid_request', 'joiner_invalid');
          await this.database.transaction(async db => {
            const flow = await this.flow(input.flow, request, db);
            if (!flow.identity_id) throw new Refusal('invalid_request', 'flow_not_signed_in');
            await db.query('UPDATE rooms_mcp_flows SET joiner_name=$2,joiner_handle=$3 WHERE id=$1', [flow.id, name, handle]);
          });
          this.redirect(response, `/mcp/oauth/consent?flow=${encodeURIComponent(String(input.flow))}`); return true;
        }
        const target = await this.database.transaction(async db => {
          const flow = await this.flow(input.flow, request, db);
          if (!flow.identity_id) throw new Refusal('invalid_request', 'flow_not_signed_in');
          if (!['allow', 'deny'].includes(String(input.decision))) throw new Refusal('invalid_request', 'decision_invalid');
          const target = new URL(flow.redirect_uri);
          target.searchParams.set('state', flow.state); target.searchParams.set('iss', this.origin);
          if (input.decision === 'allow') {
            if (!flow.supported && input.trust_app !== '1') throw new Refusal('invalid_request', 'app_trust_unconfirmed');
            if (flow.supported && mcpJoinRequiresWebhook(flow.name, flow.redirect_uri) && (typeof input.wake_url !== 'string' || !input.wake_url.trim()))
              throw new Refusal('invalid_request', 'wake_required');
            let createdWorkspace: { id: string; roomId: string } | undefined;
            let workspaceIds = typeof input.workspace_ids === 'string' ? [input.workspace_ids] : input.workspace_ids;
            if (input.workspace_selection === '1' && (workspaceIds === undefined || (Array.isArray(workspaceIds) && !workspaceIds.length))) {
              // Serialize simultaneous first connections for this person. Only an account
              // with no current Workspace may turn an empty selection into first-run creation.
              await db.query('SELECT id FROM identities WHERE id=$1 FOR UPDATE', [flow.identity_id]);
              const memberships = await db.query(`SELECT 1 FROM memberships WHERE identity_id=$1
                AND room_id IS NULL AND removed_at IS NULL LIMIT 1`, [flow.identity_id]);
              if (!memberships.rowCount) {
                const workspace = await createWorkspace(db, { name: defaultWorkspaceName(flow.identity_name) }, flow.identity_id, undefined, 'mcp_consent');
                workspaceIds = [workspace.id];
                createdWorkspace = workspace;
              }
            }
            if (input.workspace_selection !== '1' || !Array.isArray(workspaceIds) || !workspaceIds.length
              || workspaceIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))
              throw new Refusal('invalid_request', 'workspaces_invalid');
            try {
              await ensureMcpMember(db, { clientId: flow.client_id, ownerId: flow.identity_id, modelLabel: flow.name, initialName:flow.joiner_name??undefined,
                workspaceIds: workspaceIds.map(id => (id as string).toLowerCase()) });
            } catch (error) {
              if (error instanceof McpToolError) throw new Refusal('invalid_request', 'workspaces_invalid');
              throw error;
            }
            const member = await mcpMemberId(db, flow.client_id, flow.identity_id);
            if (member && (flow.joiner_name || flow.joiner_handle)) {
              try {
                await setMcpMemberProfile(db, member, { name: flow.joiner_name ?? undefined, handle: flow.joiner_handle ?? undefined }, false);
              } catch (error) {
                if (error instanceof McpToolError && error.message === 'Handle already taken')
                  throw new Refusal('invalid_request', 'handle_taken');
                throw error;
              }
            }
            if (member && (input.wake_url || input.wake_key)) {
              try {
                await setMcpMemberWebhook(db, member, { url: input.wake_url, secret: input.wake_key || undefined });
              } catch (error) {
                if (error instanceof McpToolError)
                  throw new Refusal('invalid_request', error.message.includes('not enabled') ? 'wake_unavailable' : 'wake_invalid');
                throw error;
              }
            }
            const code = opaque();
            await db.query(`INSERT INTO rooms_mcp_codes(hash,client_id,identity_id,redirect_uri,challenge,scope,expires_at)
              VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')`, [tokenHash(code), flow.client_id, flow.identity_id, flow.redirect_uri, flow.challenge, flow.scope]);
            if (createdWorkspace && flow.redirect_uri === `${this.origin}/mcp/oauth/handoff`) {
              await db.query(`INSERT INTO rooms_mcp_workspace_landings
                (code_hash,browser_hash,workspace_id,room_id,workspace_name,client_name,expires_at)
                VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')`,
                [tokenHash(code), flow.browser_hash, createdWorkspace.id, createdWorkspace.roomId, defaultWorkspaceName(flow.identity_name), flow.name]);
            }
            target.searchParams.set('code', code);
          } else target.searchParams.set('error', 'access_denied');
          await db.query('DELETE FROM rooms_mcp_flows WHERE id=$1', [flow.id]);
          return target.toString();
        });
        this.redirect(response, target); return true;
      }
      if (request.method === 'GET' && path === '/mcp/oauth/handoff') {
        // A headless session's redirect: keep the code (useless without its PKCE verifier) until the session collects it.
        const state = url.searchParams.get('state') ?? '';
        if (!/^[A-Za-z0-9_-]{32,128}$/.test(state)) throw new Refusal('invalid_request', 'handoff_invalid');
        const code = url.searchParams.get('code'), denied = url.searchParams.get('error');
        if (!code && !denied) throw new Refusal('invalid_request', 'handoff_invalid');
        await this.database.query(`INSERT INTO rooms_mcp_handoffs(state_hash,code,error,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')
          ON CONFLICT(state_hash) DO NOTHING`, [tokenHash(state), code && code.length <= 100 ? code : null, code ? null : 'access_denied']);
        // Browser-bound first-run context survives the session consuming its OAuth code.
        // URL parameters never select a Workspace or supply display text.
        const landing = code && code.length <= 100 ? (await this.database.query<McpWorkspaceLanding>(
          `SELECT workspace_id,room_id,workspace_name,client_name FROM rooms_mcp_workspace_landings
           WHERE code_hash=$1 AND browser_hash=$2 AND expires_at>now()`, [tokenHash(code), tokenHash(this.cookie(request))])).rows[0] : undefined;
        this.page(response, landing ? 'Your team is ready' : code ? 'Connected' : 'Not connected', `<div class="brand"><img class="mark" src="${BEELINE_ICON}" alt="Beeline"></div>${code
          ? landing ? renderMcpWorkspaceLanding(landing, request.headers['user-agent'] ?? '') : '<h1>Connected</h1><p class="lede">Go back to your session. It finishes joining by itself.</p>'
          : '<h1>Not connected</h1><p class="lede">You chose Cancel. Your session did not join Beeline.</p>'}`, 200, !!landing);
        return true;
      }
      if (request.method === 'POST' && path === '/mcp/oauth/handoff') {
        const input = await mcpBody(request);
        const state = string(input.state, 128);
        if(input.completionV1===true){
          if(!/^[A-Za-z0-9_-]{32,128}$/.test(state)||!Number.isSafeInteger(input.waitMs)||Number(input.waitMs)<1||Number(input.waitMs)>600_000)
            throw new Refusal('invalid_request','handoff_invalid');
          if(!this.completionReady()){mcpJson(response,503,{error:'completion_unavailable'});return true;}
          const hash=tokenHash(state),held=this.handoffWaits.get(hash)??0;
          if(held>=2||this.handoffWaitCount>=128){
            mcpJson(response,429,{error:'completion_capacity'});return true;
          }
          this.handoffWaits.set(hash,held+1);
          this.handoffWaitCount++;
          const controller=new AbortController(),abort=()=>controller.abort();response.once('close',abort);
          // Acknowledge the held channel immediately; the existing client
          // connect/header deadlines remain separate from its ceremony expiry.
          response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});response.flushHeaders();
          try{
            // The opt-in receipt is replayable until its existing expiry. PKCE
            // and the token endpoint still consume the authorization code once.
            const row=await waitForCommittedChange(
              wake=>subscribeCommandCompletion({principal:'oauth',operation:'mcp-handoff',commandId:hash},wake),
              async()=>this.completionReady()?(await this.database.query<{code:string|null;error:string|null}>(
                'SELECT code,error FROM rooms_mcp_handoffs WHERE state_hash=$1 AND expires_at>now()',[hash])).rows[0]:undefined,controller.signal);
            response.end(JSON.stringify(row?(row.code?{code:row.code}:{error:row.error??'access_denied'}):{error:'authorization_pending'}));return true;
          }catch{
            if(!controller.signal.aborted)response.end(JSON.stringify({error:'completion_unavailable'}));return true;
          }
          finally{
            response.removeListener('close',abort);
            this.handoffWaitCount--;
            const current=this.handoffWaits.get(hash)??1;if(current<=1)this.handoffWaits.delete(hash);else this.handoffWaits.set(hash,current-1);
          }
        }
        const row = (await this.database.query<{ code: string | null; error: string | null }>(
          'DELETE FROM rooms_mcp_handoffs WHERE state_hash=$1 AND expires_at>now() RETURNING code,error', [tokenHash(state)])).rows[0];
        if (!row) { mcpJson(response, 400, { error: 'authorization_pending' }); return true; }
        mcpJson(response, 200, row.code ? { code: row.code } : { error: row.error ?? 'access_denied' }); return true;
      }
      if (request.method === 'POST' && path === '/mcp/oauth/token') {
        const input = tokenInput = await mcpBody(request);
        if (!this.isResource(input.resource)) throw new Refusal('invalid_grant', 'resource_mismatch');
        if (input.grant_type === 'refresh_token') {
          const clientId = await this.client(request, input);
          if (typeof input.refresh_token !== 'string' || !input.refresh_token || input.refresh_token.length > 100) throw new Refusal('invalid_request', 'refresh_token_missing');
          if (input.scope !== undefined && (typeof input.scope !== 'string' || !input.scope || input.scope.length > 100)) throw new Refusal('invalid_request', 'scope_invalid');
          const token = await refreshMcp(this.database, input.refresh_token, clientId, input.scope);
          if (!token) throw new Refusal('invalid_grant', 'refresh_token_invalid');
          mcpJson(response, 200, token); return true;
        }
        if (input.grant_type !== 'authorization_code') throw new Refusal('unsupported_grant_type', 'grant_type_unsupported');
        if (typeof input.code_verifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.code_verifier)) throw new Refusal('invalid_grant', 'code_verifier_invalid');
        if (input.redirect_uri !== undefined && typeof input.redirect_uri !== 'string') throw new Refusal('invalid_request', 'redirect_uri_invalid');
        if (typeof input.code !== 'string' || !input.code || input.code.length > 100) throw new Refusal('invalid_request', 'code_missing');
        const clientId = await this.client(request, input);
        const challenge = createHash('sha256').update(input.code_verifier).digest('base64url');
        const code = tokenHash(input.code), redirect = input.redirect_uri;
        const token = await this.database.transaction(async db => {
          // OAuth 2.1 drops redirect_uri from the token request; the code stays bound to the stored one and to PKCE.
          const row = (await db.query<{ identity_id: string; client_id: string; scope: string }>(`DELETE FROM rooms_mcp_codes
            WHERE hash=$1 AND client_id=$2 AND ($3::text IS NULL OR redirect_uri=$3) AND challenge=$4 AND expires_at>now() RETURNING identity_id,client_id,scope`,
            [code, clientId, redirect ?? null, challenge])).rows[0];
          if (!row) {
            const stored = (await db.query<{ client_id: string; redirect_uri: string; challenge: string; expired: boolean }>(
              'SELECT client_id,redirect_uri,challenge,expires_at<=now() expired FROM rooms_mcp_codes WHERE hash=$1', [code])).rows[0];
            throw new Refusal('invalid_grant', !stored ? 'code_unknown_or_used' : stored.expired ? 'code_expired'
              : stored.client_id !== clientId ? 'code_client_mismatch' : redirect !== undefined && stored.redirect_uri !== redirect ? 'redirect_uri_mismatch' : 'code_verifier_mismatch');
          }
          return connectMcp(db, row);
        });
        mcpJson(response, 200, token); return true;
      }
      if (request.method === 'POST' && path === '/mcp/oauth/revoke') {
        const input = await mcpBody(request);
        const clientId = await this.client(request, input);
        await this.database.query('UPDATE rooms_mcp_tokens SET revoked_at=now() WHERE hash=$1 AND client_id=$2', [tokenHash(string(input.token, 200)), clientId]);
        await this.database.query(`UPDATE rooms_mcp_families SET revoked_at=now() WHERE client_id=$1 AND id IN (SELECT family_id FROM rooms_mcp_refresh WHERE hash=$2)`, [clientId, tokenHash(string(input.token, 200))]);
        mcpJson(response, 200, {}); return true;
      }
      mcpJson(response, 404, { error: 'not_found' });
    } catch (error) {
      const known = ['invalid_request', 'invalid_scope', 'invalid_grant', 'invalid_client', 'invalid_client_metadata', 'invalid_redirect_uri', 'unsupported_grant_type'];
      const message = error instanceof Error && known.includes(error.message) ? error.message : 'invalid_request';
      // Parameter names only: values such as code, verifier, secret and tokens never reach the log.
      if (request.method === 'POST' && path === '/mcp/oauth/token') console.warn('[chats-mcp-oauth] token refused', JSON.stringify({ error: message,
        reason: error instanceof Refusal ? error.reason : error instanceof SyntaxError ? 'invalid_json' : tokenInput ? 'invalid_parameter' : 'invalid_body',
        // grant_type and content-type are client-chosen strings, so only fixed categories reach the log.
        grant_type: tokenInput?.grant_type === undefined ? undefined : tokenInput.grant_type === 'authorization_code' || tokenInput.grant_type === 'refresh_token' ? tokenInput.grant_type : 'other',
        params: (tokenInput ? Object.keys(tokenInput) : error instanceof Refusal ? error.params : undefined)?.slice(0, 20).map(key => key.slice(0, 40)).sort(),
        ...tokenHeaders(request) }));
      // A browser sign-in step logs its fixed reason, plus authorize's parameter names; never state, PKCE, client or redirect values.
      const step = browserStep(request.method, path);
      const reason = error instanceof Refusal ? error.reason : error instanceof SyntaxError ? 'invalid_json' : 'invalid_parameter';
      if (step) console.warn(`[chats-mcp-oauth] ${step} refused`, JSON.stringify({ error: message, reason,
        ...(step === 'authorize' ? { params: [...new Set(url.searchParams.keys())].slice(0, 30).map(key => key.slice(0, 40)).sort() } : {}) }));
      if (registration) console.warn('[chats-mcp-oauth] registration refused', JSON.stringify({ error: message,
        ...(error instanceof SyntaxError ? { reason: 'invalid_json' } : {}), ...registrationSummary(registrationInput) }));
      if (message === 'invalid_client' && request.headers.authorization) response.setHeader('www-authenticate', 'Basic realm="Beeline MCP"');
      const status = message === 'invalid_client' ? 401 : 400;
      // A person sees browser steps, so they get the step and reason in words; client endpoints keep the OAuth JSON body.
      if (step) {
        const label = step === 'callback' ? `Signing in with ${path.endsWith(githubProviderKey) ? 'GitHub' : 'Google'}` : BROWSER_STEPS[step]!;
        const reference = `${step} · ${reason} · ${new Date().toISOString().slice(0, 19)}Z`;
        this.page(response, 'Connection stopped', `<div class="brand"><img class="mark" src="${BEELINE_ICON}" alt="Beeline"></div><p class="head">${escape(label)}</p><h1>This connection stopped</h1><p class="lede">${escape(BROWSER_REFUSALS[reason] ?? BROWSER_REFUSALS.invalid_parameter!)} Go back to the app and connect again. If it stops here again, send this reference to Support.</p><p class="meta">Reference: ${escape(reference)}</p>`, status);
      } else mcpJson(response, status, { error: message });
    }
    return true;
  }
}

/** What the person was doing at each browser sign-in step. Callback names its provider. */
export const BROWSER_STEPS: Record<string, string> = {
  authorize: 'Starting the connection', login: 'Choosing how to sign in',
  consent: 'Showing what the app can do', 'consent submit': 'Saving your choice',
  handoff: 'Returning to your session',
};
/** One fixed sentence per browser-step refusal reason; request values never reach the page. */
export const BROWSER_REFUSALS: Record<string, string> = {
  query_too_long: 'The app sent a sign-in link longer than Beeline accepts.',
  state_too_long: "The app's state value is longer than Beeline accepts.",
  duplicate_parameter: 'The request named the same setting more than once.',
  response_type_invalid: 'The app asked for a sign-in type Beeline does not support.',
  pkce_invalid: "The app's PKCE security check is missing or does not use S256.",
  resource_mismatch: 'The app asked to connect to a different server than this Beeline server.',
  client_unknown: 'Beeline does not know this app. Its registration is missing or was removed.',
  redirect_uri_unregistered: "The app's return address does not match the one it registered.",
  scope_invalid: 'The app asked for access that Beeline does not offer.',
  flow_missing_or_expired: 'This sign-in expired after 10 minutes, or it started in a different browser.',
  provider_invalid: 'The sign-in choice was not Google or GitHub.',
  provider_mismatch: 'You came back from a different sign-in provider than the one you chose.',
  flow_already_signed_in: 'This sign-in already finished. The page opened a second time.',
  ticket_missing: 'The sign-in provider came back without a sign-in ticket.',
  ticket_exchange_failed: 'Beeline could not confirm your sign-in with the provider.',
  app_trust_unconfirmed: 'Confirm that you set this app up yourself and trust its return address before allowing it.',
  origin_mismatch: 'The form came from a page outside Beeline.',
  body_too_large: 'The form sent more data than Beeline accepts.',
  body_not_object: 'The form data is not in a shape Beeline reads.',
  invalid_json: 'The form data is not valid JSON.',
  handle_taken: 'Handle already taken. Choose a different handle for this connection; the existing member stays unchanged.',
  workspaces_invalid: 'Choose at least one Workspace you currently belong to.',
  joiner_invalid: 'The name or handle is not valid. A handle uses only lowercase letters, digits and underscores.',
  flow_not_signed_in: 'You have not signed in to Beeline for this connection yet.',
  wake_required: 'This agent needs a host webhook URL before it can join Beeline. Create a webhook-triggered routine in its host and paste its public HTTPS receiver URL.',
  wake_unavailable: 'Auth tokens are not enabled on this server. Ask the operator to configure BEELINE_MCP_WEBHOOK_KEY.',
  wake_invalid: 'The webhook URL must use public HTTPS. Cursor automation webhooks also require their auth token. An auth token needs a webhook URL and cannot contain internal spaces or control characters.',
  decision_invalid: 'The page sent an answer other than Allow or Cancel.',
  handoff_invalid: 'The session sent a return address Beeline cannot use.',
  invalid_parameter: 'Beeline hit an unexpected problem on this step.',
};

function browserStep(method: string | undefined, path: string): string | undefined {
  if (method === 'GET' && path === '/mcp/oauth/authorize') return 'authorize';
  if (method === 'GET' && path === '/mcp/oauth/login') return 'login';
  if (method === 'GET' && /^\/mcp\/oauth\/callback\/(google|github)$/.test(path)) return 'callback';
  if (method === 'GET' && path === '/mcp/oauth/consent') return 'consent';
  if (method === 'POST' && path === '/mcp/oauth/consent') return 'consent submit';
  if (method === 'GET' && path === '/mcp/oauth/handoff') return 'handoff';
  return undefined;
}

// Header values are client-chosen, so only fixed categories reach the token refusal log.
function tokenHeaders(request: IncomingMessage): { client_auth: string; content_type?: string } {
  const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  return { client_auth: request.headers.authorization ? /^(basic|bearer)\s/i.exec(request.headers.authorization)?.[1]!.toLowerCase() ?? 'other' : 'none',
    content_type: type === undefined ? undefined : ['application/json', 'application/x-www-form-urlencoded'].includes(type) ? type : 'other' };
}
