import { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { get as httpGet, type IncomingHttpHeaders } from 'node:http';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqlDatabase } from './database.js';
import type { TokenAuth } from './auth.js';
import type { PhoneService } from './phone-service.js';
import type { DaemonService } from './daemon-service.js';
import type { LiveHub } from './live.js';
import type { ObjectService } from './object-service.js';
import { encodeArtifactTitleHeader } from '@beeline/api-contract/daemon';
import { createBeelineServer } from './server.js';
import { RUNNABLE_CSP } from './runnable-artifact.js';
import { migratedDatabase } from './test-support.js';

const UUID = '44444444-4444-4444-8444-444444444444';
const MEDIA_UUID = '55555555-5555-4555-8555-555555555555';
const AGENT_TOKEN = 'Bearer daemon-token-0000000000';
const PHONE_TOKEN = 'Bearer phone-token-0000000000';

const auth = {
  authenticateDaemon: vi.fn(async (value: string) =>
    value === 'daemon-token-0000000000' ? 'agent-1' : null,
  ),
  authenticatePhone: vi.fn(async (value: string) =>
    value === 'phone-token-0000000000' ? 'ident-1' : null,
  ),
  retiredDaemonAgent: vi.fn(async () => null),
} as unknown as TokenAuth;

describe('media object routes', () => {
  const servers: ReturnType<typeof createBeelineServer>[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    return Promise.all(
      servers
        .splice(0)
        .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  });

  function start(options: { database?: SqlDatabase; objectService?: ObjectService }) {
    const server = createBeelineServer({
      database: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as SqlDatabase,
      auth,
      phone: {} as PhoneService,
      daemon: {} as DaemonService,
      live: {} as LiveHub,
      mediaMaximumBytes: 1024,
      ...options,
    });
    servers.push(server);
    return new Promise<string>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
    );
  }

  it('serves the seeded email face and switches to existing uploaded bytes', async () => {
    const agentId = 'c'.repeat(64);
    const ownerId = 'a'.repeat(64);
    const database = await migratedDatabase();
    try {
      await database.query(`INSERT INTO identities(id,kind,name,face_id) VALUES
        ($1,'agent','Test Fox','fox'),($2,'human','Test Owner',NULL)`, [agentId, ownerId]);
      await database.query('INSERT INTO agents(agent_id,owner_id) VALUES($1,$2)', [agentId, ownerId]);
      const origin = await start({ database });
      const url = `${origin}/v1/email-faces/${agentId}.png?size=64`;
      const fallback = await fetch(url);
      expect(fallback.status).toBe(200);
      expect(fallback.headers.get('content-type')).toBe('image/png');
      expect(fallback.headers.get('cache-control')).toBe('public, max-age=300');
      const { data, info } = await sharp(Buffer.from(await fallback.arrayBuffer()))
        .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ width: 64, height: 64, channels: 4 });
      expect(createHash('sha256').update(data).digest('hex')).toBe('7784cc4bd6cb9ad289f69f2f00e032b806ffe46feee964f6baabbb45911379bc');

      const uploaded = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#3579bd' } }).png().toBuffer();
      await database.query(`INSERT INTO agent_avatars(id,agent_id,bytes,request_id,drawing) VALUES($1,$2,$3,'test','{}')`,
        [UUID, agentId, uploaded]);
      await database.query('UPDATE identities SET avatar=$2 WHERE id=$1', [agentId, `/v1/agent-avatars/${UUID}`]);
      const portrait = await fetch(url);
      expect(portrait.status).toBe(200);
      const pixels = await sharp(Buffer.from(await portrait.arrayBuffer())).ensureAlpha().raw().toBuffer();
      expect(pixels).toEqual(await sharp(uploaded).raw().toBuffer());
    } finally {
      await database.close();
    }
  });

  function objectService(overrides: Partial<Record<keyof ObjectService, unknown>> = {}) {
    return {
      readMediaObject: vi.fn(async () => ({ kind: 'redirect', location: 'https://s3/get' })),
      mediaLink: vi.fn(async () => ({
        url: `https://server.usebeeline.app/v1/media/${UUID}/open?expires=1&token=${'a'.repeat(64)}`,
        expiresIn: 600,
      })),
      openMediaLink: vi.fn(async () => ({ kind: 'redirect', location: 'https://s3/get' })),
      uploadArtifact: vi.fn(async () => ({ objectId: UUID, url: `https://x/v1/media/${UUID}` })),
      createUpload: vi.fn(async () => ({ objectId: UUID, deduped: false, url: `https://x/v1/media/${UUID}`, upload: { url: 'https://s3/post', fields: {} }, expiresAt: 1 })),
      finalizeUpload: vi.fn(async () => ({ state: 'ready' })),
      ...overrides,
    } as unknown as ObjectService;
  }

  it('redirects a ready object with a no-store cache policy', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    const response = await fetch(`${origin}/v1/media/${UUID}`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://s3/get');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(objects.readMediaObject).toHaveBeenCalledWith(UUID);
  });

  it('mints game links only for the phone and keeps the game host out of API routing', async () => {
    const runnableLink = vi.fn(async () => ({url:`https://beeline-games.fly.dev/play/${UUID}?token=opaque`,expiresIn:600}));
    const openRunnableArtifact = vi.fn(async () => Buffer.from('<canvas></canvas><script>game()</script>'));
    const origin = await start({objectService:objectService({runnableLink,openRunnableArtifact})});
    expect((await fetch(`${origin}/v1/media/${UUID}/play`)).status).toBe(401);
    const minted = await fetch(`${origin}/v1/media/${UUID}/play`,{headers:{authorization:PHONE_TOKEN}});
    expect(minted.status).toBe(200);
    expect(runnableLink).toHaveBeenCalledWith(UUID,'https://beeline-games.fly.dev');
    const gameRequest = (path:string) => new Promise<{status:number|undefined;policy:string|undefined;headers:IncomingHttpHeaders;body:string}>((resolve,reject)=>{
      httpGet(origin+path,{headers:{host:'beeline-games.fly.dev'}},response=>{
        let body='';response.setEncoding('utf8');response.on('data',chunk=>{body+=chunk});
        response.on('end',()=>resolve({status:response.statusCode,policy:response.headers['content-security-policy'],headers:response.headers,body}));
      }).on('error',reject);
    });
    const game = await gameRequest(`/play/${UUID}?expires=123&token=opaque`);
    expect(game.status).toBe(200);
    expect(game.policy).toContain('sandbox allow-scripts');
    expect(game.policy).toMatch(/(^|; )font-src data:(;|$)/);
    expect(game.body).toContain('<canvas>');
    expect(openRunnableArtifact).toHaveBeenCalledWith(UUID,123,'opaque');
    const offRoute = await gameRequest('/v1/phone/identity');
    expect(offRoute.status).toBe(404);
    expect(offRoute.body).toBe('This interactive link is unavailable. Close and reopen the artifact.');
    openRunnableArtifact.mockResolvedValueOnce(undefined as never);
    const failed = await gameRequest(`/play/${UUID}?expires=1&token=bad`);
    expect(failed.status).toBe(404);
    expect(failed.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(failed.policy).toBe(RUNNABLE_CSP);
    expect(failed.headers['cache-control']).toBe('no-store');
    expect(failed.headers['x-content-type-options']).toBe('nosniff');
    expect(failed.headers['referrer-policy']).toBe('no-referrer');
    expect(failed.body).toContain('<h1>This interactive link is unavailable</h1>');
    expect(failed.body).not.toContain(UUID);
    expect(failed.body).not.toMatch(/<script|<link /);
  });

  it('answers 410 with the ttl fact for swept objects', async () => {
    const objects = objectService({
      readMediaObject: vi.fn(async () => ({ kind: 'expired', ttlHours: 168 })),
    } as never);
    const origin = await start({ objectService: objects as ObjectService });
    const response = await fetch(`${origin}/v1/media/${UUID}`, { redirect: 'manual' });
    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toEqual({ error: 'media_expired', ttlHours: 168 });
  });

  it('never exposes a pending object and a missing id is 404', async () => {
    const pending = objectService({ readMediaObject: vi.fn(async () => ({ kind: 'pending' })) } as never);
    const origin = await start({ objectService: pending as ObjectService });
    expect((await fetch(`${origin}/v1/media/${UUID}`)).status).toBe(404);

    const absent = objectService({ readMediaObject: vi.fn(async () => undefined) } as never);
    const origin2 = await start({ objectService: absent as ObjectService });
    const legacy = await fetch(`${origin2}/v1/media/${MEDIA_UUID}`);
    expect(legacy.status).toBe(404);
    await expect(legacy.json()).resolves.toMatchObject({ error: 'media_not_found' });
  });

  it('the link endpoint is authenticated, object-backed, and ours to host', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    expect((await fetch(`${origin}/v1/media/${UUID}/link`)).status).toBe(401);
    const authorized = await fetch(`${origin}/v1/media/${UUID}/link`, {
      headers: { authorization: PHONE_TOKEN },
    });
    expect(authorized.status).toBe(200);
    await expect(authorized.json()).resolves.toMatchObject({
      url: expect.stringContaining('server.usebeeline.app/v1/media/'),
      expiresIn: 600,
    });
    expect(objects.mediaLink).toHaveBeenCalledWith(UUID);

    const unknown = objectService({ mediaLink: vi.fn(async () => undefined) } as never);
    const origin2 = await start({ objectService: unknown as ObjectService });
    expect(
      (await fetch(`${origin2}/v1/media/${UUID}/link`, { headers: { authorization: PHONE_TOKEN } }))
        .status,
    ).toBe(404);
  });

  it('the open endpoint redeems a capability token without identity', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    const open = await fetch(
      `${origin}/v1/media/${UUID}/open?expires=123&token=${'a'.repeat(64)}`,
      { redirect: 'manual' },
    );
    expect(open.status).toBe(302);
    expect(open.headers.get('location')).toBe('https://s3/get');
    expect(objects.openMediaLink).toHaveBeenCalledWith(UUID, 123, 'a'.repeat(64));
  });

  it('the open endpoint maps verdicts onto status codes', async () => {
    const verdict = async (kind: string, body: Record<string, unknown>) => {
      const objects = objectService({
        openMediaLink: vi.fn(async () => body),
      } as never);
      const origin = await start({ objectService: objects as ObjectService });
      return fetch(`${origin}/v1/media/${UUID}/open?expires=1&token=${'a'.repeat(64)}`, {
        redirect: 'manual',
      });
    };
    expect((await verdict('redirect', { kind: 'redirect', location: 'https://s3/get' })).status).toBe(302);
    expect((await verdict('expired', { kind: 'expired' })).status).toBe(410);
    expect((await verdict('missing', { kind: 'missing' })).status).toBe(404);
    expect((await verdict('pending', { kind: 'pending' })).status).toBe(404);
    expect((await verdict('invalid', { kind: 'invalid' })).status).toBe(403);
  });

  it.each([
    ['expired', 410, 'media_expired', 'This file has expired'],
    ['missing', 404, 'media_not_found', 'This file is not available'],
    ['pending', 404, 'media_not_found', 'This file is not available'],
    ['invalid', 403, 'link_invalid_or_expired', 'This link has expired or is not valid'],
  ])('a browser opening a %s link gets a readable page; API clients keep JSON', async (kind, status, error, title) => {
    const origin = await start({
      objectService: objectService({ openMediaLink: vi.fn(async () => ({ kind })) } as never) as ObjectService,
    });
    const url = `${origin}/v1/media/${UUID}/open?expires=1&token=${'a'.repeat(64)}`;
    const page = await fetch(url, {
      headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    expect(page.status).toBe(status);
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(page.headers.get('cache-control')).toBe('no-store');
    const html = await page.text();
    expect(html).toContain(`<h1>${title}</h1>`);
    expect(html).not.toContain(UUID);
    expect(html).not.toContain('a'.repeat(64));
    expect(html).not.toMatch(/<script|<link /);

    const api = await fetch(url, { headers: { accept: 'application/json' } });
    expect(api.status).toBe(status);
    expect(api.headers.get('content-type')).toBe('application/json');
    await expect(api.json()).resolves.toEqual({ error });

    const refused = await fetch(url, { headers: { accept: 'application/json, text/html;q=0' } });
    expect(refused.status).toBe(status);
    expect(refused.headers.get('content-type')).toBe('application/json');
    await expect(refused.json()).resolves.toEqual({ error });
  });

  it('uploads small artifacts through the server with a title header', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    expect(
      (
        await fetch(`${origin}/v1/daemon/artifacts`, {
          method: 'POST',
          body: '<p>hi</p>',
          headers: { 'content-type': 'text/html' },
        })
      ).status,
    ).toBe(401);
    const response = await fetch(`${origin}/v1/daemon/artifacts`, {
      method: 'POST',
      body: '<p>hi</p>',
      headers: {
        authorization: AGENT_TOKEN,
        'content-type': 'text/html',
        'x-artifact-title': 'Mock Page',
      },
    });
    expect(response.status).toBe(201);
    expect(objects.uploadArtifact).toHaveBeenCalledWith(
      'agent-1',
      expect.any(Uint8Array),
      'text/html',
      'Mock Page',
    );
  });

  it('decodes a percent-encoded em dash and non-Latin title from the artifact header', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    const title = '設計メモ — リリース';
    const response = await fetch(`${origin}/v1/daemon/artifacts`, {
      method: 'POST',
      body: '<p>hi</p>',
      headers: {
        authorization: AGENT_TOKEN,
        'content-type': 'text/html',
        'x-artifact-title': encodeArtifactTitleHeader(title),
      },
    });
    expect(response.status).toBe(201);
    expect(objects.uploadArtifact).toHaveBeenCalledWith(
      'agent-1',
      expect.any(Uint8Array),
      'text/html',
      title,
    );
  });

  it('refuses oversized artifact bodies with 413 before reading storage', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    const response = await fetch(`${origin}/v1/daemon/artifacts`, {
      method: 'POST',
      body: Buffer.alloc(25 * 1024 * 1024 + 1, 1),
      headers: { authorization: AGENT_TOKEN, 'content-type': 'text/html' },
    });
    expect(response.status).toBe(413);
    expect(objects.uploadArtifact).not.toHaveBeenCalled();
  });

  it('object writes answer 503 when no storage is configured', async () => {
    const origin = await start({});
    const artifact = await fetch(`${origin}/v1/daemon/artifacts`, {
      method: 'POST',
      body: 'x',
      headers: { authorization: AGENT_TOKEN, 'content-type': 'text/html' },
    });
    expect(artifact.status).toBe(503);
    const mint = await fetch(`${origin}/v1/daemon/uploads`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'media', mimeType: 'application/pdf', size: 10, sha256: 'a'.repeat(64) }),
      headers: { authorization: AGENT_TOKEN, 'content-type': 'application/json' },
    });
    expect(mint.status).toBe(503);
  });

  it('mints and finalizes large-media uploads over the daemon boundary', async () => {
    const objects = objectService();
    const origin = await start({ objectService: objects });
    const mint = await fetch(`${origin}/v1/daemon/uploads`, {
      method: 'POST',
      body: JSON.stringify({
        kind: 'media',
        mimeType: 'application/pdf',
        size: 1024,
        sha256: 'a'.repeat(64),
      }),
      headers: { authorization: AGENT_TOKEN, 'content-type': 'application/json' },
    });
    expect(mint.status).toBe(201);
    await expect(mint.json()).resolves.toMatchObject({ objectId: UUID, deduped: false });

    const finalize = await fetch(`${origin}/v1/daemon/uploads/${UUID}/finalize`, {
      method: 'POST',
      headers: { authorization: AGENT_TOKEN },
    });
    expect(finalize.status).toBe(200);
    await expect(finalize.json()).resolves.toEqual({ state: 'ready' });

    const missing = objectService({
      finalizeUpload: vi.fn(async () => {
        throw new Error('object not found');
      }),
    } as never);
    const origin3 = await start({ objectService: missing as ObjectService });
    const notFound = await fetch(
      `${origin3}/v1/daemon/uploads/99999999-9999-4999-8999-999999999999/finalize`,
      { method: 'POST', headers: { authorization: AGENT_TOKEN } },
    );
    expect(notFound.status).toBe(404);
  });
});
