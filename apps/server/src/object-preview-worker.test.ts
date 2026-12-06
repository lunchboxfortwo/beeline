import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readThumbhash } from '@beeline/api-contract/phone';
import {
  buildPreviewBoundaryCommand,
  detectNetworkDeniedBoundary,
  ObjectPreviewScheduler,
  ObjectPreviewWorker,
} from './object-preview-worker.js';
import { ObjectService } from './object-service.js';
import { PhoneService } from './phone-service.js';
import { LiveHub, type LiveEvent } from './live.js';
import { createBeelineServer } from './server.js';
import { MemoryObjectStorage, migratedDatabase, type PgliteDatabase } from './test-support.js';
import type { TokenAuth } from './auth.js';
import type { DaemonService } from './daemon-service.js';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const VIEWER = 'a'.repeat(64);
const AGENT = 'c'.repeat(64);

function hexId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

describe('isolated object preview worker', () => {
  it('renders the same SVG preview after stripping a foreign object', async () => {
    const worker = new ObjectPreviewWorker();
    const svgStart = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">';
    const svgEnd = '<rect width="200" height="100" fill="#2563eb"/></svg>';
    // The unescaped ampersand makes the renderer fall back to a card if sanitization is skipped.
    const foreignObject = '<foreignObject><div>notes & labels</div></foreignObject>';
    const input = { mimeType: 'image/svg+xml', title: 'diagram.svg' };

    try {
      const baseline = await worker.generate({ ...input, bytes: Buffer.from(svgStart + svgEnd) });
      const withExtra = await worker.generate({
        ...input,
        bytes: Buffer.from(svgStart + foreignObject + svgEnd),
      });
      const renderedSvg = { width: 640, height: 320, preview: { mimeType: 'image/webp' } };
      expect(baseline).toMatchObject(renderedSvg);
      expect(withExtra).toMatchObject({ ...renderedSvg, thumbhash: baseline?.thumbhash });

      const baselinePixels = await sharp(baseline!.preview!.bytes).raw().toBuffer();
      const withExtraPixels = await sharp(withExtra!.preview!.bytes).raw().toBuffer();
      expect(withExtraPixels.equals(baselinePixels)).toBe(true);
    } finally {
      await worker.close();
    }
  });

  it('survives corrupt raster bytes cleanly without crashing the worker pool', async () => {
    const worker = new ObjectPreviewWorker({ concurrency: 2, timeoutMs: 5_000 });
    try {
      const corrupt = await worker.generate({
        bytes: Buffer.from('not-a-valid-png-header'),
        mimeType: 'image/png',
        title: 'broken.png',
      });
      expect(corrupt).toBeNull();

      // Pool remains healthy for subsequent valid jobs.
      const validPng = await sharp({
        create: { width: 32, height: 24, channels: 3, background: { r: 40, g: 120, b: 200 } },
      })
        .png()
        .toBuffer();
      const ok = await worker.generate({
        bytes: validPng,
        mimeType: 'image/png',
        title: 'good.png',
      });
      expect(ok).toMatchObject({
        width: 32,
        height: 24,
        thumbhash: 'XmQBBYBpeIh4eIhwd4h3h4aHD4h3',
      });
      expect(ok?.preview).toBeUndefined();
    } finally {
      await worker.close();
    }
  });
});

describe('async object preview generation, projection, HTTP delivery, and cleanup', () => {
  let database: PgliteDatabase;
  let storage: MemoryObjectStorage;
  let live: LiveHub;
  let objects: ObjectService;
  let scheduler: ObjectPreviewScheduler;
  let phone: PhoneService;
  let server: ReturnType<typeof createBeelineServer>;
  let origin: string;

  beforeEach(async () => {
    database = await migratedDatabase();
    await database.query(
      `INSERT INTO identities(id,kind,name,handle)
       VALUES($1,'human','Alice','alice'),($2,'agent','Crayon','crayon')`,
      [VIEWER, AGENT],
    );
    await database.query(`INSERT INTO workspaces(id,name) VALUES($1,'Hive')`, [WORKSPACE]);
    await database.query(
      `INSERT INTO rooms(id,workspace_id,created_by,name) VALUES($1,$2,$3,'general')`,
      [ROOM, WORKSPACE, VIEWER],
    );
    for (const id of [VIEWER, AGENT]) {
      await database.query(
        `INSERT INTO memberships(workspace_id,room_id,identity_id,role)
         VALUES($1,NULL,$2,'member'),($1,$3,$2,'member')`,
        [WORKSPACE, id, ROOM],
      );
    }

    storage = new MemoryObjectStorage();
    await storage.listen();
    live = new LiveHub();
    const auth = {
      authenticatePhone: vi.fn(async () => VIEWER),
      authenticateDaemon: vi.fn(async () => null),
      retiredDaemonAgent: vi.fn(async () => null),
    } as unknown as TokenAuth;

    // Bind server once, then construct ObjectService/PhoneService with the real origin.
    const serverOptions: Parameters<typeof createBeelineServer>[0] = {
      database,
      auth,
      phone: {} as PhoneService,
      daemon: {} as DaemonService,
      live,
      mediaMaximumBytes: 25 * 1024 * 1024,
    };
    server = createBeelineServer(serverOptions);
    origin = await new Promise<string>((resolve) =>
      server.listen(0, '127.0.0.1', () =>
        resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
      ),
    );
    objects = new ObjectService(database, storage.asStorage(), origin, 25 * 1024 * 1024);
    scheduler = new ObjectPreviewScheduler(database, storage.asStorage(), objects, live);
    objects.setPreviewScheduler(scheduler);
    phone = new PhoneService(database, origin, undefined, undefined, live, false, database, objects);
    serverOptions.objectService = objects;
    serverOptions.phone = phone;
  });

  afterEach(async () => {
    await scheduler.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await storage.close();
    await database.close();
  });

  it('generates raster preview + thumbhash asynchronously, serves /v1/media/<preview_object_id> directly, and deletes both on deleteOwnedBytes', async () => {
    const bigPng = await sharp({
      create: { width: 1200, height: 800, channels: 3, background: { r: 24, g: 130, b: 210 } },
    })
      .png()
      .toBuffer();

    const uploaded = await objects.uploadSharedFile(VIEWER, bigPng, 'image/png', 'landscape.png');
    // Upload returns immediately without blocking on preview generation.
    const msgId = hexId(1);
    await database.query(
      `INSERT INTO messages(id,room_id,author_id,text,attachments) VALUES($1,$2,$3,'Look',$4::jsonb)`,
      [
        msgId,
        ROOM,
        VIEWER,
        JSON.stringify([{ url: uploaded.url, name: 'landscape.png', mimeType: 'image/png', size: uploaded.size }]),
      ],
    );

    const events: LiveEvent[] = [];
    const stopLive = live.subscribe(ROOM, (event) => events.push(event));
    await scheduler.drain();
    stopLive();

    // Already-posted message was bumped and notified.
    expect(events.some((e) => e.type === 'invalidate' && e.messageId === msgId)).toBe(true);

    const objectRow = (
      await database.query<{
        width: number | null;
        height: number | null;
        thumbhash: string | null;
        preview_object_id: string | null;
      }>(`SELECT width,height,thumbhash,preview_object_id::text preview_object_id FROM objects WHERE id=$1`, [
        uploaded.objectId,
      ])
    ).rows[0]!;
    expect(objectRow.width).toBe(1200);
    expect(objectRow.height).toBe(800);
    expect(readThumbhash(objectRow.thumbhash)).toBe(objectRow.thumbhash);
    expect(objectRow.preview_object_id).toBeTruthy();

    // RoomView, RoomHistoryView, and live delta all carry inline preview metadata and NO expiresAt.
    const previewUrl = `${origin}/v1/media/${objectRow.preview_object_id}`;
    const roomView = await phone.readRoom(ROOM, VIEWER);
    const historyView = await phone.readHistory(ROOM, VIEWER);
    const liveDelta = await phone.readLiveDelta(ROOM, VIEWER, { type: 'message', messageId: msgId });
    const attachments = [
      roomView?.messages.find((m) => m.id === msgId)?.attachments?.[0],
      historyView?.messages.find((m) => m.id === msgId)?.attachments?.[0],
      liveDelta?.type === 'message-delta' ? liveDelta.message.attachments?.[0] : undefined,
    ];
    for (const att of attachments) {
      expect(att).toMatchObject({
        url: uploaded.url,
        name: 'landscape.png',
        mimeType: 'image/png',
        size: uploaded.size,
        sha256: uploaded.sha256,
        width: 1200,
        height: 800,
        thumbhash: objectRow.thumbhash,
        thumbnailUrl: previewUrl,
      });
      expect(att).not.toHaveProperty('expiresAt');
      expect(att).not.toHaveProperty('kind');
    }

    // /v1/media/<preview_object_id> serves ready WebP preview bytes directly without permission gating.
    const mediaResp = await fetch(previewUrl);
    expect(mediaResp.status).toBe(200);
    const previewBytes = Buffer.from(await mediaResp.arrayBuffer());
    const previewMeta = await sharp(previewBytes).metadata();
    expect(previewMeta.format).toBe('webp');
    expect(previewMeta.width).toBe(640);
    expect(previewMeta.height).toBeLessThanOrEqual(640);

    // deleteOwnedBytes removes BOTH original and generated preview bytes from storage.
    expect(storage.blobs.size).toBe(2);
    await database.transaction((tx) => objects.deleteOwnedBytes([VIEWER], tx));
    expect(storage.blobs.size).toBe(0);
  }, 15_000);

  it('generates previews for SVG and finalized rasters, and skips server WebP cards for Markdown, HTML, interactive, and PDF', async () => {
    const svgDoc = {
      mime: 'image/svg+xml',
      title: 'Diagram',
      bytes: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120">' +
          '<script>evil()</script><image href="https://evil.example/x.png"/>' +
          '<rect width="200" height="120" fill="#2563eb"/></svg>',
      ),
    };
    const skippedDocs = [
      {
        mime: 'text/markdown',
        title: 'Notes',
        bytes: Buffer.from('# Release Plan\n\nShip zero-flicker watermarks and previews.'),
      },
      {
        mime: 'text/html',
        title: 'Dashboard Mock',
        bytes: Buffer.from('<!doctype html><html><head><title>Metrics</title></head><body><script>alert(1)</script><h1>Hello</h1></body></html>'),
      },
      {
        mime: 'application/vnd.beeline.game+html',
        title: 'Game Mock',
        bytes: Buffer.from('<!doctype html><html><body><canvas></canvas></body></html>'),
      },
      {
        mime: 'application/pdf',
        title: 'Spec.pdf',
        bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Title (Architecture Spec) /Type /Page >>\nendobj\n%%EOF'),
      },
    ];

    const previewedIds: string[] = [];
    const skippedIds: string[] = [];
    const uploadedSvg = await objects.uploadArtifact(AGENT, svgDoc.bytes, svgDoc.mime, svgDoc.title);
    previewedIds.push(uploadedSvg.objectId);
    for (const doc of skippedDocs) {
      const uploaded = await objects.uploadArtifact(AGENT, doc.bytes, doc.mime, doc.title);
      skippedIds.push(uploaded.objectId);
    }

    // Also test finalizeUpload path with a large raster uploaded directly to storage.
    const finalizePng = await sharp({
      create: { width: 900, height: 600, channels: 3, background: { r: 90, g: 180, b: 70 } },
    })
      .png()
      .toBuffer();
    const finalizeSha = createHash('sha256').update(finalizePng).digest('hex');
    const created = await objects.createUpload(AGENT, {
      kind: 'media',
      mimeType: 'image/png',
      size: finalizePng.byteLength,
      sha256: finalizeSha,
      title: 'finalized.png',
    });
    await storage.asStorage().putObject(`media/${AGENT}/${finalizeSha}`, finalizePng, 'image/png');
    expect(await objects.finalizeUpload(AGENT, { objectId: created.objectId })).toEqual({ state: 'ready' });
    previewedIds.push(created.objectId);

    await scheduler.drain();

    for (const id of previewedIds) {
      const row = (
        await database.query<{
          width: number | null;
          height: number | null;
          thumbhash: string | null;
          preview_object_id: string | null;
        }>(`SELECT width,height,thumbhash,preview_object_id::text preview_object_id FROM objects WHERE id=$1`, [id])
      ).rows[0]!;
      expect(row.width).toBeGreaterThan(0);
      expect(row.height).toBeGreaterThan(0);
      expect(readThumbhash(row.thumbhash)).toBe(row.thumbhash);
      expect(row.preview_object_id).toBeTruthy();

      const resp = await fetch(`${origin}/v1/media/${row.preview_object_id}`);
      expect(resp.status).toBe(200);
      const meta = await sharp(Buffer.from(await resp.arrayBuffer())).metadata();
      expect(meta.format).toBe('webp');
    }

    for (const id of skippedIds) {
      const row = (
        await database.query<{
          width: number | null;
          height: number | null;
          thumbhash: string | null;
          preview_object_id: string | null;
        }>(`SELECT width,height,thumbhash,preview_object_id::text preview_object_id FROM objects WHERE id=$1`, [id])
      ).rows[0]!;
      expect(row.width).toBeNull();
      expect(row.height).toBeNull();
      expect(row.thumbhash).toBeNull();
      expect(row.preview_object_id).toBeNull();
    }
  }, 20_000);

  it('preserves an existing uploaded artifact when a generated preview matches its digest and uses preview/ keys for new previews', async () => {
    const webpBytes = await sharp({
      create: { width: 320, height: 200, channels: 3, background: { r: 60, g: 140, b: 190 } },
    })
      .webp({ quality: 80 })
      .toBuffer();

    // Create a long-lived artifact with identical WebP bytes under the same owner.
    const longTtlObjects = new ObjectService(database, storage.asStorage(), origin, 25 * 1024 * 1024, 1, 720);
    const uploadedArtifact = await longTtlObjects.uploadArtifact(
      AGENT,
      webpBytes,
      'image/webp',
      'Keep My Artifact Title',
    );
    const before = (
      await database.query<{ kind: string; title: string; mime: string; expires_at: Date }>(
        `SELECT kind,title,mime,expires_at FROM objects WHERE id=$1`,
        [uploadedArtifact.objectId],
      )
    ).rows[0]!;

    // Storing a media-retention preview with identical bytes must NOT overwrite kind/title/mime or shorten expiry.
    const stored = await longTtlObjects.storePreviewObject(
      AGENT,
      webpBytes,
      'image/webp',
      'some-other.preview.webp',
      'media',
    );
    expect(stored?.objectId).toBe(uploadedArtifact.objectId);
    const after = (
      await database.query<{ kind: string; title: string; mime: string; expires_at: Date }>(
        `SELECT kind,title,mime,expires_at FROM objects WHERE id=$1`,
        [uploadedArtifact.objectId],
      )
    ).rows[0]!;
    expect(after.kind).toBe('artifact');
    expect(after.title).toBe('Keep My Artifact Title');
    expect(after.mime).toBe('image/webp');
    expect(after.expires_at.getTime()).toBeGreaterThanOrEqual(before.expires_at.getTime());

    // A fresh preview with unique bytes gets its own preview/ storage key.
    const uniqueWebp = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 190, g: 90, b: 40 } },
    })
      .webp({ quality: 80 })
      .toBuffer();
    const freshPreview = await longTtlObjects.storePreviewObject(
      AGENT,
      uniqueWebp,
      'image/webp',
      'fresh.preview.webp',
      'media',
    );
    expect(freshPreview?.objectId).toBeTruthy();
    const freshRow = (
      await database.query<{ key: string }>(`SELECT key FROM objects WHERE id=$1`, [
        freshPreview!.objectId,
      ])
    ).rows[0]!;
    expect(freshRow.key.startsWith(`preview/${AGENT}/`)).toBe(true);
  });

  it('bounds queued preview memory, fetches bytes only on slot admission, and recovers deferred jobs from durable state', async () => {
    const getObjectSpy = vi.fn(async (key: string) => storage.getObject(key));
    const spyStorage = {
      ...storage.asStorage(),
      getObject: getObjectSpy,
    } as unknown as ReturnType<MemoryObjectStorage['asStorage']>;

    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedCount = 0;
    let maxObservedQueue = 0;
    let boundedScheduler!: ObjectPreviewScheduler;
    const fakeWorker = {
      generateOutcome: vi.fn(async () => {
        maxObservedQueue = Math.max(maxObservedQueue, boundedScheduler.queuedCount);
        startedCount += 1;
        if (startedCount === 1) await firstBlocked;
        return { status: 'ok', result: { width: 100, height: 100, thumbhash: 'IQgGFYIHd3h4d3d4eHeHeHg=' } };
      }),
      close: vi.fn(async () => undefined),
    } as unknown as ObjectPreviewWorker;

    // 1 active slot + 2 bounded in-memory queue slots; burst of 6 uploads overflows the queue.
    boundedScheduler = new ObjectPreviewScheduler(
      database,
      spyStorage,
      objects,
      live,
      fakeWorker,
      { concurrency: 1, maxQueueSize: 2, recoverOnStart: false },
    );

    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const png = await sharp({
        create: { width: 64 + i, height: 64, channels: 3, background: { r: 10 + i * 20, g: 80, b: 140 } },
      })
        .png()
        .toBuffer();
      const sha = createHash('sha256').update(png).digest('hex');
      const created = await objects.createUpload(AGENT, {
        kind: 'media',
        mimeType: 'image/png',
        size: png.byteLength,
        sha256: sha,
        title: `burst-${i}.png`,
      });
      await storage.asStorage().putObject(`media/${AGENT}/${sha}`, png, 'image/png');
      await database.query(`UPDATE objects SET state='ready' WHERE id=$1`, [created.objectId]);
      ids.push(created.objectId);
    }

    for (let i = 0; i < ids.length; i += 1) {
      boundedScheduler.schedule({
        objectId: ids[i]!,
        ownerId: AGENT,
        mimeType: 'image/png',
        title: `burst-${i}.png`,
        kind: 'media',
      });
      maxObservedQueue = Math.max(maxObservedQueue, boundedScheduler.queuedCount);
    }

    // In-memory queue stays strictly within maxQueueSize (2) even under a burst of 6.
    expect(boundedScheduler.queuedCount).toBe(2);

    // Wait until the single admitted worker slot has fetched bytes for job 0.
    await vi.waitFor(() => {
      expect(getObjectSpy).toHaveBeenCalledTimes(1);
    });
    // Queued and deferred jobs MUST NOT have fetched bytes yet.
    expect(getObjectSpy).toHaveBeenCalledTimes(1);

    releaseFirst();
    await boundedScheduler.drain();

    // Queue never exceeded its in-memory bound, yet all 6 uploads (including the 3
    // deferred while the queue was full) were recovered from `objects` and previewed.
    expect(maxObservedQueue).toBeLessThanOrEqual(2);
    expect(boundedScheduler.queuedCount).toBe(0);
    expect(getObjectSpy).toHaveBeenCalledTimes(6);
    expect(fakeWorker.generateOutcome).toHaveBeenCalledTimes(6);
    const stamped = await database.query<{ id: string; thumbhash: string | null }>(
      `SELECT id::text AS id, thumbhash FROM objects WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    expect(stamped.rows).toHaveLength(6);
    for (const row of stamped.rows) {
      expect(row.thumbhash).toBe('IQgGFYIHd3h4d3d4eHeHeHg=');
    }
  });

  it('executes preview decoding behind an OS network-denied boundary with empty env and fails closed when unavailable', async () => {
    const previousV8Coverage = process.env.NODE_V8_COVERAGE;
    const coverageDir = mkdtempSync(join(tmpdir(), 'preview-v8-coverage-'));
    process.env.NODE_V8_COVERAGE = coverageDir;

    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer();

    try {
      const boundary = detectNetworkDeniedBoundary(true);
      expect(boundary).not.toBeNull();

      let serverConnections = 0;
      const localServer = createNetServer((socket) => {
        serverConnections += 1;
        socket.destroy();
      });
      const localPort = await new Promise<number>((resolve) =>
        localServer.listen(0, '127.0.0.1', () => resolve((localServer.address() as AddressInfo).port)),
      );
      const coverageWorker = new ObjectPreviewWorker({ boundary: boundary! });
      try {
        const probeScript = `
          import net from 'node:net';
          const attempt = (host, port) => new Promise((resolve) => {
            const s = net.connect(port, host);
            s.once('connect', () => { s.destroy(); resolve('CONNECTED'); });
            s.once('error', (err) => resolve(err.code || 'ERROR'));
          });
          const localErr = await attempt('127.0.0.1', ${localPort});
          const remoteErr = await attempt('1.1.1.1', 80);
          process.stdout.write(JSON.stringify({
            envKeys: Object.keys(process.env),
            localErr,
            remoteErr,
          }));
        `;
        const { command, args } = buildPreviewBoundaryCommand(boundary!, probeScript);
        const probe = spawnSync(command, args, { env: {}, encoding: 'utf8', timeout: 5_000 });
        expect(probe.status).toBe(0);
        const result = JSON.parse(probe.stdout) as {
          envKeys: string[];
          localErr: string;
          remoteErr: string;
        };
        expect(result.envKeys).toEqual([]);
        expect(result.localErr).not.toBe('CONNECTED');
        expect(result.remoteErr).not.toBe('CONNECTED');
        expect(serverConnections).toBe(0);

        // Raster and document decoding still succeed cleanly when NODE_V8_COVERAGE is active in the parent.
        const raster = await coverageWorker.generate({
          bytes: tinyPng,
          mimeType: 'image/png',
          title: 'tiny.png',
        });
        expect(raster).toMatchObject({ width: 16, height: 16 });
        expect(readThumbhash(raster?.thumbhash)).toBe(raster?.thumbhash);

        const svg = await coverageWorker.generate({
          bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#2563eb"/></svg>'),
          mimeType: 'image/svg+xml',
          title: 'diagram.svg',
        });
        expect(svg).toMatchObject({ width: 640, height: 320 });
        expect(readThumbhash(svg?.thumbhash)).toBe(svg?.thumbhash);
        expect(svg?.preview?.mimeType).toBe('image/webp');
        for (const mimeType of ['text/markdown', 'text/html', 'application/vnd.beeline.game+html', 'application/pdf']) {
          expect(await coverageWorker.generate({ bytes: Buffer.from('sample'), mimeType, title: 'doc' })).toBeNull();
        }
        expect(readdirSync(coverageDir)).toEqual([]);
      } finally {
        await coverageWorker.close();
        await new Promise<void>((resolve) => localServer.close(() => resolve()));
      }
    } finally {
      if (previousV8Coverage === undefined) {
        delete process.env.NODE_V8_COVERAGE;
      } else {
        process.env.NODE_V8_COVERAGE = previousV8Coverage;
      }
      rmSync(coverageDir, { recursive: true, force: true });
    }

    // Fail-closed: worker with no verified OS network boundary declines decoding.
    const failClosedWorker = new ObjectPreviewWorker({ boundary: null });
    expect(
      await failClosedWorker.generate({ bytes: tinyPng, mimeType: 'image/png', title: 'tiny.png' }),
    ).toBeNull();
    await failClosedWorker.close();
  }, 15_000);

  it('recovers pending uploads on startup and retries transient refill query failures with backoff', async () => {
    // Pause the fixture scheduler so our pre-restart upload stays pending in `objects`.
    await scheduler.close();

    const strandedPng = await sharp({
      create: { width: 800, height: 500, channels: 3, background: { r: 30, g: 160, b: 90 } },
    })
      .png()
      .toBuffer();
    const sha = createHash('sha256').update(strandedPng).digest('hex');
    const created = await objects.createUpload(AGENT, {
      kind: 'media',
      mimeType: 'image/png',
      size: strandedPng.byteLength,
      sha256: sha,
      title: 'stranded-before-restart.png',
    });
    await storage.asStorage().putObject(`media/${AGENT}/${sha}`, strandedPng, 'image/png');
    await database.query(`UPDATE objects SET state='ready' WHERE id=$1`, [created.objectId]);

    // Fail the first two durable refill queries transiently, then succeed on the third.
    let refillAttempts = 0;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const flakyDb = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes('preview_failed_at IS NULL')) {
          refillAttempts += 1;
          if (refillAttempts <= 2) {
            return Promise.reject(new Error('transient refill db error'));
          }
        }
        return database.query(sql, params);
      },
      transaction: database.transaction.bind(database),
    };

    const restartScheduler = new ObjectPreviewScheduler(
      flakyDb,
      storage.asStorage(),
      objects,
      live,
      undefined,
      { retryBaseMs: 25, retryMaxMs: 100 },
    );
    try {
      await restartScheduler.drain();
      expect(refillAttempts).toBeGreaterThanOrEqual(3);
      const row = (
        await database.query<{
          width: number | null;
          height: number | null;
          thumbhash: string | null;
          preview_object_id: string | null;
          preview_failed_at: Date | null;
        }>(
          `SELECT width,height,thumbhash,preview_object_id::text preview_object_id,preview_failed_at
           FROM objects WHERE id=$1`,
          [created.objectId],
        )
      ).rows[0]!;
      expect(row.width).toBe(800);
      expect(row.height).toBe(500);
      expect(readThumbhash(row.thumbhash)).toBe(row.thumbhash);
      expect(row.preview_object_id).toBeTruthy();
      expect(row.preview_failed_at).toBeNull();
    } finally {
      warnSpy.mockRestore();
      await restartScheduler.close();
    }
  }, 15_000);

  it('backs off exponentially across consecutive message bump query failures', async () => {
    await scheduler.close();
    // Fail the first three bump flushes, recording when each one ran.
    const flushTimes: number[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const flakyDb = {
      query: (sql: string, params?: unknown[]) => {
        if (sql.includes('WITH pending')) {
          flushTimes.push(performance.now());
          if (flushTimes.length <= 3) return Promise.reject(new Error('transient bump db error'));
        }
        return database.query(sql, params);
      },
      transaction: database.transaction.bind(database),
    };
    const flakyScheduler = new ObjectPreviewScheduler(
      flakyDb,
      storage.asStorage(),
      objects,
      live,
      undefined,
      { retryBaseMs: 40, retryMaxMs: 1_000 },
    );
    try {
      await flakyScheduler.drain();
      expect(flushTimes).toHaveLength(4);
      const gaps = flushTimes.slice(1).map((time, index) => time - flushTimes[index]!);
      // 40, 80, 160 ms: each failure doubles the wait instead of restarting it.
      expect(gaps[0]).toBeGreaterThanOrEqual(35);
      expect(gaps[1]).toBeGreaterThanOrEqual(75);
      expect(gaps[2]).toBeGreaterThanOrEqual(155);
    } finally {
      warnSpy.mockRestore();
      await flakyScheduler.close();
    }
  }, 15_000);

  it('records terminal decode failures durably so corrupt uploads never re-enter recovery or starve newer uploads', async () => {
    await scheduler.close();

    // Seed an older corrupt PNG followed by a newer valid PNG.
    const corruptBytes = Buffer.from('not-a-valid-png-payload');
    const corruptSha = createHash('sha256').update(corruptBytes).digest('hex');
    const corruptUpload = await objects.createUpload(AGENT, {
      kind: 'media',
      mimeType: 'image/png',
      size: corruptBytes.byteLength,
      sha256: corruptSha,
      title: 'corrupt-old.png',
    });
    await storage.asStorage().putObject(`media/${AGENT}/${corruptSha}`, corruptBytes, 'image/png');
    await database.query(
      `UPDATE objects SET state='ready', created_at=now() - interval '1 hour' WHERE id=$1`,
      [corruptUpload.objectId],
    );

    const validPng = await sharp({
      create: { width: 48, height: 32, channels: 3, background: { r: 100, g: 50, b: 200 } },
    })
      .png()
      .toBuffer();
    const validSha = createHash('sha256').update(validPng).digest('hex');
    const validUpload = await objects.createUpload(AGENT, {
      kind: 'media',
      mimeType: 'image/png',
      size: validPng.byteLength,
      sha256: validSha,
      title: 'valid-new.png',
    });
    await storage.asStorage().putObject(`media/${AGENT}/${validSha}`, validPng, 'image/png');
    await database.query(`UPDATE objects SET state='ready' WHERE id=$1`, [validUpload.objectId]);

    const firstScheduler = new ObjectPreviewScheduler(database, storage.asStorage(), objects, live);
    try {
      await firstScheduler.drain();
    } finally {
      await firstScheduler.close();
    }

    const corruptRow = (
      await database.query<{ thumbhash: string | null; preview_failed_at: Date | null }>(
        `SELECT thumbhash, preview_failed_at FROM objects WHERE id=$1`,
        [corruptUpload.objectId],
      )
    ).rows[0]!;
    expect(corruptRow.thumbhash).toBeNull();
    expect(corruptRow.preview_failed_at).not.toBeNull();

    const validRow = (
      await database.query<{ width: number | null; thumbhash: string | null; preview_failed_at: Date | null }>(
        `SELECT width, thumbhash, preview_failed_at FROM objects WHERE id=$1`,
        [validUpload.objectId],
      )
    ).rows[0]!;
    expect(validRow.width).toBe(48);
    expect(readThumbhash(validRow.thumbhash)).toBe(validRow.thumbhash);
    expect(validRow.preview_failed_at).toBeNull();

    // After a restart, a new scheduler must NEVER re-attempt the durably failed corrupt object.
    const spyWorker = {
      generateOutcome: vi.fn(async () => ({
        status: 'ok',
        result: { width: 32, height: 32, thumbhash: 'IQgGFYIHd3h4d3d4eHeHeHg=' },
      })),
      close: vi.fn(async () => undefined),
    } as unknown as ObjectPreviewWorker;
    const secondScheduler = new ObjectPreviewScheduler(
      database,
      storage.asStorage(),
      objects,
      live,
      spyWorker,
    );
    try {
      await secondScheduler.drain();
      expect(spyWorker.generateOutcome).not.toHaveBeenCalled();
    } finally {
      await secondScheduler.close();
    }
  }, 15_000);

  it('distinguishes invalid input from retryable worker failures and retries a valid upload after an initial timeout', async () => {
    await scheduler.close();

    const validPng = await sharp({
      create: { width: 900, height: 600, channels: 3, background: { r: 210, g: 110, b: 40 } },
    })
      .png()
      .toBuffer();

    // Direct outcome classification checks:
    // 1. Corrupt bytes -> invalid-input.
    const inspectWorker = new ObjectPreviewWorker();
    const corruptOutcome = await inspectWorker.generateOutcome({
      bytes: Buffer.from('corrupt-png-bytes'),
      mimeType: 'image/png',
      title: 'corrupt.png',
    });
    expect(corruptOutcome.status).toBe('invalid-input');

    // 2. Spawn failure -> retryable (spawn-error).
    const badSpawnWorker = new ObjectPreviewWorker({
      boundary: {
        kind: 'unshare',
        command: '/nonexistent-preview-sandbox-binary',
        prefixArgs: [],
      },
    });
    const spawnOutcome = await badSpawnWorker.generateOutcome({
      bytes: validPng,
      mimeType: 'image/png',
      title: 'valid.png',
    });
    expect(spawnOutcome).toEqual({ status: 'retryable', reason: 'spawn-error' });
    await badSpawnWorker.close();

    // 3. End-to-end scheduler retry: time out a real worker attempt on attempt 1,
    //    assert preview_failed_at is NOT set, then succeed on the backoff retry.
    const shortTimeoutWorker = new ObjectPreviewWorker({ timeoutMs: 1 });
    let attempts = 0;
    let firstAttemptOutcome: Awaited<ReturnType<ObjectPreviewWorker['generateOutcome']>> | undefined;
    const flakyTimeoutWorker = {
      generateOutcome: vi.fn(async (input: Parameters<ObjectPreviewWorker['generateOutcome']>[0]) => {
        attempts += 1;
        if (attempts === 1) {
          firstAttemptOutcome = await shortTimeoutWorker.generateOutcome(input);
          return firstAttemptOutcome;
        }
        return inspectWorker.generateOutcome(input);
      }),
      generate: vi.fn(async (input: Parameters<ObjectPreviewWorker['generate']>[0]) =>
        inspectWorker.generate(input),
      ),
      close: vi.fn(async () => undefined),
    } as unknown as ObjectPreviewWorker;

    const retryScheduler = new ObjectPreviewScheduler(
      database,
      storage.asStorage(),
      objects,
      live,
      flakyTimeoutWorker,
      { recoverOnStart: false, retryBaseMs: 25, retryMaxMs: 100 },
    );
    objects.setPreviewScheduler(retryScheduler);
    try {
      const uploaded = await objects.uploadSharedFile(VIEWER, validPng, 'image/png', 'timeout-then-ok.png');
      await retryScheduler.drain();

      expect(attempts).toBe(2);
      expect(firstAttemptOutcome).toEqual({ status: 'retryable', reason: 'timeout' });

      const row = (
        await database.query<{
          width: number | null;
          height: number | null;
          thumbhash: string | null;
          preview_object_id: string | null;
          preview_failed_at: Date | null;
        }>(
          `SELECT width,height,thumbhash,preview_object_id::text preview_object_id,preview_failed_at
           FROM objects WHERE id=$1`,
          [uploaded.objectId],
        )
      ).rows[0]!;
      expect(row.width).toBe(900);
      expect(row.height).toBe(600);
      expect(readThumbhash(row.thumbhash)).toBe(row.thumbhash);
      expect(row.preview_object_id).toBeTruthy();
      expect(row.preview_failed_at).toBeNull();
    } finally {
      await retryScheduler.close();
      await shortTimeoutWorker.close();
      await inspectWorker.close();
    }
  }, 15_000);

  it('discards stale preview writes on dedupe MIME change and runs a replacement job when the new MIME is previewable', async () => {
    await scheduler.close();
    const previewWebp = await sharp({
      create: { width: 32, height: 32, channels: 3, background: { r: 20, g: 120, b: 220 } },
    }).webp().toBuffer();
    const ok = (width: number, height: number, thumbhash: string) => ({
      status: 'ok' as const,
      result: { width, height, thumbhash, preview: { bytes: previewWebp, mimeType: 'image/webp' as const } },
    });
    const staleOk = ok(111, 222, 'IQgGFYIHd3h4d3d4eHeHeHg=');
    const freshOk = ok(640, 320, 'KQgGFYIHd3h4d3d4eHeHeHg=');
    const invalid = { status: 'invalid-input' as const, error: 'corrupt svg' };
    const empty = { width: null, height: null, thumbhash: null, preview_object_id: null, preview_failed_at: null };
    const signal = () => { let fire!: () => void; return { wait: new Promise<void>((r) => { fire = r; }), fire }; };
    const readRow = async (id: string) =>
      (await database.query(`SELECT mime,width,height,thumbhash,preview_object_id::text preview_object_id,preview_failed_at FROM objects WHERE id=$1`, [id])).rows[0]!;

    for (const [index, [nextMime, stale, replaced]] of [
      ['text/plain', staleOk, false],
      ['text/plain', invalid, false],
      ['IMAGE/SVG+XML', staleOk, true],
      ['image/svg+xml; charset=utf-8', invalid, true],
    ].entries() as IterableIterator<[number, [string, typeof staleOk | typeof invalid, boolean]]>) {
      const s1 = signal(), g1 = signal(), s2 = signal(), g2 = signal();
      let calls = 0;
      const pausedWorker = {
        generateOutcome: vi.fn(async () => (++calls === 1 ? (s1.fire(), await g1.wait, stale) : (s2.fire(), await g2.wait, freshOk))),
        close: vi.fn(async () => undefined),
      } as unknown as ObjectPreviewWorker;
      const gatedScheduler = new ObjectPreviewScheduler(
        database, storage.asStorage(), objects, live, pausedWorker, { recoverOnStart: false },
      );
      objects.setPreviewScheduler(gatedScheduler);
      try {
        const svgBytes = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><text>${index}-${nextMime}</text></svg>`);
        const uploaded = await objects.uploadSharedFile(VIEWER, svgBytes, 'image/svg+xml', 'diagram.svg');
        await s1.wait;
        expect((await objects.uploadSharedFile(VIEWER, svgBytes, nextMime, 'diagram.out')).objectId).toBe(uploaded.objectId);
        g1.fire();

        if (replaced) {
          await s2.wait;
          // Before the replacement job finishes, the stale job must have written nothing.
          expect(await readRow(uploaded.objectId)).toEqual({ mime: nextMime, ...empty });
          g2.fire();
          await gatedScheduler.drain();
          expect(pausedWorker.generateOutcome).toHaveBeenCalledTimes(2);
          expect(pausedWorker.generateOutcome).toHaveBeenNthCalledWith(2, expect.objectContaining({ mimeType: nextMime }));
          const finalRow = await readRow(uploaded.objectId);
          expect(finalRow).toMatchObject({ mime: nextMime, width: 640, height: 320, thumbhash: freshOk.result.thumbhash, preview_failed_at: null });
          expect(finalRow.preview_object_id).toBeTruthy();
        } else {
          await gatedScheduler.drain();
          expect(pausedWorker.generateOutcome).toHaveBeenCalledTimes(1);
          expect(await readRow(uploaded.objectId)).toEqual({ mime: nextMime, ...empty });
        }
      } finally {
        g1.fire();
        g2.fire();
        await gatedScheduler.close();
      }
    }

    // A duplicate request during a successful job must not remain in the deferred set after completion.
    const dupStart = signal(), dupGate = signal();
    let dupCalls = 0;
    const dupWorker = {
      generateOutcome: vi.fn(async () => (++dupCalls === 1 ? (dupStart.fire(), await dupGate.wait, freshOk) : invalid)),
      close: vi.fn(async () => undefined),
    } as unknown as ObjectPreviewWorker;
    const dupScheduler = new ObjectPreviewScheduler(
      database, storage.asStorage(), objects, live, dupWorker, { recoverOnStart: false },
    );
    objects.setPreviewScheduler(dupScheduler);
    const querySpy = vi.spyOn(database, 'query');
    try {
      const dupBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>dup-cleanup</text></svg>');
      await objects.uploadSharedFile(VIEWER, dupBytes, 'image/svg+xml', 'dup.svg');
      await dupStart.wait;
      await objects.uploadSharedFile(VIEWER, dupBytes, 'image/svg+xml', 'dup.svg');
      dupGate.fire();
      await dupScheduler.drain();

      querySpy.mockClear();
      await objects.uploadSharedFile(VIEWER, dupBytes, 'IMAGE/SVG+XML', 'dup.svg');
      await dupScheduler.drain();
      const refillQueries = querySpy.mock.calls.filter(([sql]) => String(sql).includes('SELECT id::text AS id'));
      expect(refillQueries).toHaveLength(0);
    } finally {
      dupGate.fire();
      querySpy.mockRestore();
      await dupScheduler.close();
    }
  }, 15_000);

  it('generates SVG previews when stored MIME has whitespace before its parameter separator', async () => {
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="#16a34a"/></svg>');
    const uploaded = await objects.uploadSharedFile(VIEWER, svgBytes, 'image/svg+xml ; charset=utf-8', 'spaced.svg');
    await scheduler.drain();
    const row = (await database.query(
      `SELECT mime,width,height,thumbhash,preview_object_id::text preview_object_id,preview_failed_at FROM objects WHERE id=$1`,
      [uploaded.objectId],
    )).rows[0]!;
    expect(row.mime).toBe('image/svg+xml ; charset=utf-8');
    expect(row.width).toBeGreaterThan(0);
    expect(row.height).toBeGreaterThan(0);
    expect(readThumbhash(row.thumbhash)).toBe(row.thumbhash);
    expect(row.preview_object_id).toBeTruthy();
    expect(row.preview_failed_at).toBeNull();
  }, 15_000);
});
