import { randomUUID } from 'node:crypto';
import { normalizeAvatar } from './durable-avatar.js';
import type { SqlDatabase } from './database.js';
import { renameAgentAddress } from './workspace-handles.js';
import { lookup } from 'node:dns/promises';
import { Agent, request } from 'node:https';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { publicMcpAddress } from './company-mcp-discovery.js';

/** No redirects; pin one public DNS answer for the whole TLS request. */
export async function fetchMcpLogo(value: string, size = 96): Promise<string> {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || value.length > 2048)
    throw new Error('Invalid logo URL');
  const answers = await lookup(url.hostname, { all: true, verbatim: true });
  if (!answers.length || answers.some(a => !publicMcpAddress(a.address))) throw new Error('Non-public logo address');
  const address = answers[0]!;
  const agent = new Agent({ autoSelectFamily: false, lookup(host, _options, callback) {
    if (host !== url.hostname) return callback(new Error('Logo hostname mismatch'), '', 4);
    callback(null, address.address, address.family);
  } });
  try {
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const req = request(url, { agent, headers: { accept: 'image/png,image/jpeg,image/webp' } }, res => {
        if (res.statusCode !== 200 || !['image/png', 'image/jpeg', 'image/webp'].includes(res.headers['content-type']?.split(';')[0] ?? '')) {
          res.resume(); reject(new Error('Unsupported logo')); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 262144) req.destroy(new Error('Logo too large')); else chunks.push(chunk);
        });
        res.on('error', reject); res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('error', reject); req.end();
    });
    const png = await sharp(bytes, { limitInputPixels: 4_000_000 }).resize(size, size, { fit: 'inside', withoutEnlargement: true }).png().toBuffer();
    return `data:image/png;base64,${png.toString('base64')}`;
  } finally { agent.destroy(); }
}

/** The bot face every AI app without its own company logo wears (Cursor included). */
const BOT_FACE = 'grok-bot.svg';

// Website-supported agents. Only local/handoff callbacks use the registered name
// to select a fixed entry; web/native callbacks determine their own identity.
const MCP_AGENTS = [
  { name: 'Codex', logo: 'codex.png', aliases: /^(codex|openai codex)$/i },
  { name: 'Claude Code', logo: 'claude.png', aliases: /^(claude|claude code)$/i },
  { name: 'Claude Duet', logo: 'claude.png', aliases: /^claude duet$/i, hosts: ['claude.ai', 'claude.com'] },
  { name: 'Cursor', logo: BOT_FACE, aliases: /^cursor$/i, hosts: ['cursor.com', 'www.cursor.com'], scheme: 'cursor:', authority: 'anysphere.cursor-mcp' },
  { name: 'Goose', logo: 'goose.png', aliases: /^goose$/i },
  { name: 'Pi', logo: 'pi.svg', aliases: /^pi$/i },
  { name: 'OpenCode', logo: 'opencode.svg', aliases: /^opencode$/i },
  { name: 'Grok', logo: 'grok.svg', aliases: /^grok$/i },
  { name: 'Grok Bot', logo: BOT_FACE, aliases: /^(grok bot|grokbot)$/i, callback: 'https://www.cursor.com/agents/mcp/oauth/callback' },
  { name: 'Hermes', logo: 'hermes.svg', aliases: /^hermes$/i },
  { name: 'Muse', logo: 'muse.webp', aliases: /^(meta muse|metamuse|muse)$/i, hosts: ['agent.meta.ai'] },
  { name: 'ChatGPT', logo: 'openai.svg', aliases: /^(chatgpt|chatgpt dots|dots|openai dots)$/i, hosts: ['chatgpt.com'] },
  { name: 'Gemini', logo: 'gemini.png', aliases: /^gemini$/i },
  { name: 'ZCode', logo: 'zcode.png', aliases: /^zcode$/i },
];

/** The redirect selects web branding; a remote app cannot claim a vendor by name. */
export function supportedMcpAgent(name: string, redirect: string, handoff?: string) {
  const url = new URL(redirect);
  const callback = MCP_AGENTS.find(agent => agent.callback === redirect);
  if (callback) return callback;
  const remote = MCP_AGENTS.find(agent =>
    (url.protocol === 'https:' && !url.port && agent.hosts?.includes(url.hostname)) ||
    (agent.scheme === url.protocol && agent.authority === url.host));
  if (remote) return remote;
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || redirect === handoff ||
      redirect === 'https://server.usebeeline.app/mcp/oauth/handoff')
    return MCP_AGENTS.find(agent => agent.aliases.test(name));
  return undefined;
}

/** Registration identity shared by consent and member defaults. */
export function mcpClientName(name: string, redirects: readonly string[] = []): string {
  return redirects.length ? supportedMcpAgent(name, redirects[0]!)?.name ?? name : name;
}

const bundled = new Map<string, Promise<string>>();
const bundledKey = (name: string) => MCP_AGENTS.find(agent => agent.aliases.test(name))?.logo;
function bundledAsset(key: string): Promise<string> {
  if (!bundled.has(key)) bundled.set(key, sharp(readFileSync(new URL(`../assets/mcp/${key}`, import.meta.url)))
    .resize(96, 96, { fit: 'inside' }).png().toBuffer().then(bytes => `data:image/png;base64,${bytes.toString('base64')}`));
  return bundled.get(key)!;
}
export function bundledMcpLogo(name: string): Promise<string | undefined> {
  const key = bundledKey(name);
  return key ? bundledAsset(key) : Promise.resolve(undefined);
}

/**
 * The one logo source for an AI app, shared by Connectors and its member's
 * default picture: the known app's bundled mark, then the logo the app
 * registered, then the bot face. Never a letter.
 */
function logoSource(clientName: string, registered: string | null): { key: string } | { data: string } {
  const key = bundledKey(clientName);
  if (key) return { key };
  return registered?.startsWith('data:image/png;base64,') ? { data: registered } : { key: BOT_FACE };
}

/** Resolved on read from the registered identity, so a client registered
 *  before its mapping existed still shows its logo. */
export function mcpClientLogo(name: string, redirects: readonly string[], registered: string | null): Promise<string> {
  const source = logoSource(mcpClientName(name, redirects), registered);
  return 'key' in source ? bundledAsset(source.key) : Promise.resolve(source.data);
}

const AVATAR_SIZE = 256;
/**
 * The picture a client's member shows in Members and on its messages, served
 * from /v1/agent-avatars/ like any generated portrait. A bundled mark renders
 * from the bundled asset; otherwise the client's cached logo, else the bot face.
 * Member-selected portraits are stored separately and never pass this path.
 */
export async function mcpMemberAvatar(name: string, image: string | null): Promise<Buffer> {
  const logo = logoSource(name, image);
  const source = 'key' in logo ? readFileSync(new URL(`../assets/mcp/${logo.key}`, import.meta.url))
    : Buffer.from(logo.data.slice(logo.data.indexOf(',') + 1), 'base64');
  // A brand mark sits inset on one bone plate, so it reads the same on every
  // member hue and in both themes.
  const inset = Math.round(AVATAR_SIZE * 0.14), plate = { r: 0xF3, g: 0xEE, b: 0xE4, alpha: 1 };
  const mark = await sharp(source, { limitInputPixels: 4_000_000, density: 96 })
    .resize(AVATAR_SIZE - inset * 2, AVATAR_SIZE - inset * 2, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png().toBuffer();
  return sharp(mark).extend({ top: inset, bottom: inset, left: inset, right: inset, background: plate })
    .flatten({ background: plate }).webp().toBuffer();
}

/** A refusal the calling client can act on; its message is returned as is. */
export class McpToolError extends Error {}

/** The largest set_profile avatar value: a data URI of about 200 KB of image. */
export const MCP_AVATAR_MAX_CHARS = 280_000;

/**
 * Every member picture takes one path: decoded image bytes, re-encoded by
 * normalizeAvatar like any portrait, then stored in agent_avatars and served
 * from /v1/agent-avatars/<id>, the only agent picture the app renders.
 */
export async function mcpAvatarBytes(raw: string): Promise<Buffer> {
  const data = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(raw);
  let bytes: Buffer;
  if (data) bytes = Buffer.from(data[1]!, 'base64');
  else if (/^https:\/\//i.test(raw)) {
    // Fetched once with the logo guards: public address, pinned DNS, no redirects, 256 KiB.
    const png = await fetchMcpLogo(raw, 256).catch(() => {
      throw new McpToolError('avatar URL did not return a PNG, JPEG or WebP image from a public HTTPS address');
    });
    bytes = Buffer.from(png.slice(png.indexOf(',') + 1), 'base64');
  } else throw new McpToolError('avatar must be a data:image/png, data:image/jpeg or data:image/webp base64 URI, or an https URL');
  return normalizeAvatar(bytes).catch(() => { throw new McpToolError('avatar image is invalid or too large'); });
}

/** The client's logo on a bone plate, through the same normalization. */
export async function mcpLogoAvatar(name: string, logo: string | null): Promise<Buffer | undefined> {
  const plate = await mcpMemberAvatar(name, logo).catch(() => undefined);
  return plate ? normalizeAvatar(plate).catch(() => undefined) : undefined;
}

/** Store the current portrait. A default fills an empty profile only. */
export async function replaceMcpMemberAvatar(
  db: SqlDatabase, memberId: string, avatar: Buffer, source = 'set_profile', onlyIfEmpty = false,
): Promise<string> {
  const id = randomUUID();
  await db.query(`
    WITH stored AS (
      INSERT INTO agent_avatars(id,agent_id,bytes,request_id,drawing)
      SELECT $1,$2,$3,'rooms-mcp-'||$4,jsonb_build_object('source',$4::text)
      WHERE NOT $5::boolean OR EXISTS(SELECT 1 FROM identities WHERE id=$2 AND avatar IS NULL)
      ON CONFLICT(agent_id) DO UPDATE SET id=EXCLUDED.id,bytes=EXCLUDED.bytes,request_id=EXCLUDED.request_id,
        drawing=EXCLUDED.drawing,generated_at=now() WHERE NOT $5::boolean
      RETURNING id
    )
    UPDATE identities SET avatar='/v1/agent-avatars/'||stored.id::text,updated_at=now()
    FROM stored WHERE identities.id=$2 AND (NOT $5::boolean OR identities.avatar IS NULL)`,
    [id, memberId, avatar, source, onlyIfEmpty],
  );
  return `/v1/agent-avatars/${id}`;
}

const HANDLE = /^[a-z0-9_]{1,40}$/;

/** The bot names itself through the connector; a person's roster shows the result. */
export async function setMcpMemberProfile(
  db: SqlDatabase,
  memberId: string,
  input: { name?: unknown; handle?: unknown; avatar?: unknown },
  /** False when the approving person names the member on the consent page. */
  byMember = true,
): Promise<{ avatar?: string }> {
  const name = typeof input.name === 'string' ? input.name.trim().replace(/\s+/g, ' ') : undefined;
  if (name !== undefined && (!name || name.length > 60)) throw new McpToolError('Invalid name');
  const rawHandle = typeof input.handle === 'string' ? input.handle.trim().replace(/^@+/, '').toLowerCase() : undefined;
  if (rawHandle !== undefined && !HANDLE.test(rawHandle)) throw new McpToolError('Invalid handle');
  const rawAvatar = typeof input.avatar === 'string' ? input.avatar.trim() : undefined;
  if (rawAvatar !== undefined && rawAvatar.length > MCP_AVATAR_MAX_CHARS)
    throw new McpToolError('avatar is larger than about 200 KB');
  if (name === undefined && rawHandle === undefined && !rawAvatar)
    throw new McpToolError('Nothing to update');
  // Never a raw caller string in identities.avatar: the app renders only a
  // stored portrait, so an image is decoded and stored before anything changes.
  const avatar = rawAvatar ? await mcpAvatarBytes(rawAvatar) : undefined;
  return db.transaction(async (tx) => {
    if (rawHandle !== undefined) {
      const refusal = await renameAgentAddress(tx, memberId, rawHandle);
      if (refusal) throw new McpToolError(refusal.includes('already taken') ? 'Handle already taken' : refusal);
    }
    await tx.query('UPDATE identities SET name=COALESCE($2,name),updated_at=now() WHERE id=$1', [memberId, name ?? null]);
    const stored = avatar ? await replaceMcpMemberAvatar(tx, memberId, avatar) : undefined;
    if (byMember) await tx.query('UPDATE rooms_mcp_members SET profile_set=true WHERE member_id=$1', [memberId]);
    if (name !== undefined)
      await tx.query('UPDATE agents SET updated_at=now() WHERE agent_id=$1', [memberId]);
    return stored ? { avatar: stored } : {};
  });
}
