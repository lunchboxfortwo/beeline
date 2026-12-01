import { createHash } from 'node:crypto';
import { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readThumbhash } from '@beeline/api-contract/phone';
import {
  ObjectPreviewScheduler,
  ObjectPreviewWorker,
  rgbaToThumbHash,
  sanitizeSvgForPreview,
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

describe('object preview helpers and isolated worker', () => {
  it('encodes RGBA buffers into valid base64 ThumbHashes and strips dangerous SVG content', () => {
    const rgba = new Uint8Array(16 * 12 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 220;
      rgba[i + 1] = 140;
      rgba[i + 2] = 60;
      rgba[i + 3] = 255;
    }
    const base64 = Buffer.from(rgbaToThumbHash(16, 12, rgba)).toString('base64');
    expect(readThumbhash(base64)).toBe(base64);

    const dirtySvg =
      '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>' +
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">' +
      '<script>fetch("https://evil.example")</script>' +
      '<foreignObject><div>bad</div></foreignObject>' +
      '<image href="https://evil.example/track.png" width="10" height="10"/>' +
      '<rect width="100" height="100" fill="url(https://evil.example/grad)"/>' +
      '</svg>';
    const cleanSvg = sanitizeSvgForPreview(dirtySvg);
    expect(cleanSvg).not.toMatch(/DOCTYPE|ENTITY|<script|<foreignObject|onload=|evil\.example/i);
    expect(cleanSvg).toContain('<rect');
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
      expect(ok).toMatchObject({ width: 32, height: 24 });
      expect(readThumbhash(ok?.thumbhash)).toBe(ok?.thumbhash);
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

  it('generates deterministic static previews for SVG, Markdown, HTML, and PDF artifacts and handles finalizeUpload', async () => {
    const docs = [
      {
        mime: 'image/svg+xml',
        title: 'Diagram',
        bytes: Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120">' +
            '<script>evil()</script><image href="https://evil.example/x.png"/>' +
            '<rect width="200" height="120" fill="#2563eb"/></svg>',
        ),
      },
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
        mime: 'application/pdf',
        title: 'Spec.pdf',
        bytes: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Title (Architecture Spec) /Type /Page >>\nendobj\n%%EOF'),
      },
    ];

    const uploadedIds: string[] = [];
    for (const doc of docs) {
      const uploaded = await objects.uploadArtifact(AGENT, doc.bytes, doc.mime, doc.title);
      uploadedIds.push(uploaded.objectId);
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
    uploadedIds.push(created.objectId);

    await scheduler.drain();

    for (const id of uploadedIds) {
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
  }, 20_000);
});
