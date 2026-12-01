/**
 * Pure preview-decoding constants, ThumbHash encoder, SVG sanitizer, and the
 * self-contained ESM child-process decoder script used by `ObjectPreviewWorker`.
 */

export const PREVIEW_LIMIT_INPUT_PIXELS = 40_000_000;
export const PREVIEW_MAX_DIMENSION = 640;
export const PREVIEW_BYTE_THRESHOLD = 200 * 1024;
export const PREVIEW_MAX_CONCURRENCY = 2;
export const PREVIEW_DEFAULT_TIMEOUT_MS = 5_000;
export const PREVIEW_MAX_QUEUED_JOBS = 64;
export const PREVIEW_WORKER_MAX_QUEUE = 8;
export const PREVIEW_WORKER_MAX_QUEUED_BYTES = 64 * 1024 * 1024;

export const RASTER_PREVIEW_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const DOCUMENT_PREVIEW_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/svg+xml',
  'text/markdown',
  'text/html',
  'application/vnd.beeline.game+html',
  'application/pdf',
]);

export function isPreviewableMimeType(mimeType: string): boolean {
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  return RASTER_PREVIEW_MIME_TYPES.has(mime) || DOCUMENT_PREVIEW_MIME_TYPES.has(mime);
}

/**
 * Pure-JS ThumbHash encoder (Evan Wallace's public-domain specification).
 * Input: `w <= 100`, `h <= 100`, RGBA byte buffer of length `w * h * 4`.
 */
export function rgbaToThumbHash(w: number, h: number, rgba: Uint8Array): Uint8Array {
  if (w < 1 || h < 1 || w > 100 || h > 100) {
    throw new Error(`${w}x${h} doesn't fit in 100x100`);
  }
  const { PI, round, max, cos, abs } = Math;
  let avgR = 0;
  let avgG = 0;
  let avgB = 0;
  let avgA = 0;
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const alpha = rgba[j + 3]! / 255;
    avgR += (alpha / 255) * rgba[j]!;
    avgG += (alpha / 255) * rgba[j + 1]!;
    avgB += (alpha / 255) * rgba[j + 2]!;
    avgA += alpha;
  }
  if (avgA) {
    avgR /= avgA;
    avgG /= avgA;
    avgB /= avgA;
  }
  const hasAlpha = avgA < w * h;
  const lLimit = hasAlpha ? 5 : 7;
  const lx = max(1, round((lLimit * w) / max(w, h)));
  const ly = max(1, round((lLimit * h) / max(w, h)));
  const l: number[] = [];
  const p: number[] = [];
  const q: number[] = [];
  const a: number[] = [];
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const alpha = rgba[j + 3]! / 255;
    const r = avgR * (1 - alpha) + (alpha / 255) * rgba[j]!;
    const g = avgG * (1 - alpha) + (alpha / 255) * rgba[j + 1]!;
    const b = avgB * (1 - alpha) + (alpha / 255) * rgba[j + 2]!;
    l[i] = (r + g + b) / 3;
    p[i] = (r + g) / 2 - b;
    q[i] = r - g;
    a[i] = alpha;
  }
  const encodeChannel = (channel: number[], nx: number, ny: number): [number, number[], number] => {
    let dc = 0;
    const ac: number[] = [];
    let scale = 0;
    const fx: number[] = [];
    for (let cy = 0; cy < ny; cy++) {
      for (let cx = 0; cx * ny < nx * (ny - cy); cx++) {
        let f = 0;
        for (let x = 0; x < w; x++) fx[x] = cos((PI / w) * cx * (x + 0.5));
        for (let y = 0; y < h; y++) {
          const fy = cos((PI / h) * cy * (y + 0.5));
          for (let x = 0; x < w; x++) f += channel[x + y * w]! * fx[x]! * fy;
        }
        f /= w * h;
        if (cx || cy) {
          ac.push(f);
          scale = max(scale, abs(f));
        } else {
          dc = f;
        }
      }
    }
    if (scale) {
      for (let i = 0; i < ac.length; i++) ac[i] = 0.5 + (0.5 / scale) * ac[i]!;
    }
    return [dc, ac, scale];
  };
  const [lDc, lAc, lScale] = encodeChannel(l, max(3, lx), max(3, ly));
  const [pDc, pAc, pScale] = encodeChannel(p, 3, 3);
  const [qDc, qAc, qScale] = encodeChannel(q, 3, 3);
  const [aDc, aAc, aScale] = hasAlpha ? encodeChannel(a, 5, 5) : [0, [], 0];
  const isLandscape = w > h ? 1 : 0;
  const header24 =
    round(63 * lDc) |
    (round(31.5 + 31.5 * pDc) << 6) |
    (round(31.5 + 31.5 * qDc) << 12) |
    (round(31 * lScale) << 18) |
    ((hasAlpha ? 1 : 0) << 23);
  const header16 =
    (isLandscape ? ly : lx) |
    (round(63 * pScale) << 3) |
    (round(63 * qScale) << 9) |
    (isLandscape << 15);
  const hash: number[] = [
    header24 & 255,
    (header24 >> 8) & 255,
    header24 >> 16,
    header16 & 255,
    header16 >> 8,
  ];
  const acStart = hasAlpha ? 6 : 5;
  let acIndex = 0;
  if (hasAlpha) hash.push(round(15 * aDc) | (round(15 * aScale) << 4));
  for (const ac of hasAlpha ? [lAc, pAc, qAc, aAc] : [lAc, pAc, qAc]) {
    for (const f of ac) {
      const idx = acStart + (acIndex >> 1);
      hash[idx] = (hash[idx] ?? 0) | (round(15 * f) << ((acIndex++ & 1) << 2));
    }
  }
  return new Uint8Array(hash);
}

/** Strip scripts, foreignObject, XXE declarations, event handlers, and external URLs from SVG. */
export function sanitizeSvgForPreview(rawSvg: string): string {
  return rawSvg
    .replace(/<!DOCTYPE[\s\S]*?(?:\]>|>)/gi, '')
    .replace(/<!ENTITY[\s\S]*?>/gi, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/<foreignObject\b[^>]*\/>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s(?:xlink:)?(?:href|src)\s*=\s*(?:"\s*(?:https?:|\/\/|file:|ftp:|javascript:|vbscript:)[^"]*"|'\s*(?:https?:|\/\/|file:|ftp:|javascript:|vbscript:)[^']*')/gi,
      '',
    )
    .replace(/url\(\s*['"]?\s*(?:https?:|\/\/|file:|ftp:|javascript:|vbscript:)[^)]*\)/gi, 'none')
    .replace(/@import\b[^;]*;?/gi, '');
}

/**
 * Self-contained ESM decoder executed inside a network-denied, empty-env child
 * process. Reads `[4-byte jsonLen][json header][raw bytes]` from stdin and
 * writes `[4-byte jsonLen][json response][optional webp bytes]` to stdout.
 */
export const PREVIEW_WORKER_SCRIPT = `
import { createRequire } from 'node:module';

// Defense in depth on top of the OS network-denied execution boundary.
if (typeof globalThis.fetch === 'function') {
  globalThis.fetch = () => { throw new Error('network access is disabled in preview worker'); };
}

const req = createRequire(process.argv[1]);
const sharp = req('sharp');

const LIMIT_INPUT_PIXELS = ${PREVIEW_LIMIT_INPUT_PIXELS};
const MAX_DIMENSION = ${PREVIEW_MAX_DIMENSION};
const PREVIEW_BYTE_THRESHOLD = ${PREVIEW_BYTE_THRESHOLD};
const RASTERS = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

function rgbaToThumbHash(w, h, rgba) {
  if (w < 1 || h < 1 || w > 100 || h > 100) {
    throw new Error(w + 'x' + h + " doesn't fit in 100x100");
  }
  const { PI, round, max, cos, abs } = Math;
  let avgR = 0, avgG = 0, avgB = 0, avgA = 0;
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const alpha = rgba[j + 3] / 255;
    avgR += (alpha / 255) * rgba[j];
    avgG += (alpha / 255) * rgba[j + 1];
    avgB += (alpha / 255) * rgba[j + 2];
    avgA += alpha;
  }
  if (avgA) {
    avgR /= avgA;
    avgG /= avgA;
    avgB /= avgA;
  }
  const hasAlpha = avgA < w * h;
  const lLimit = hasAlpha ? 5 : 7;
  const lx = max(1, round((lLimit * w) / max(w, h)));
  const ly = max(1, round((lLimit * h) / max(w, h)));
  const l = [], p = [], q = [], a = [];
  for (let i = 0, j = 0; i < w * h; i++, j += 4) {
    const alpha = rgba[j + 3] / 255;
    const r = avgR * (1 - alpha) + (alpha / 255) * rgba[j];
    const g = avgG * (1 - alpha) + (alpha / 255) * rgba[j + 1];
    const b = avgB * (1 - alpha) + (alpha / 255) * rgba[j + 2];
    l[i] = (r + g + b) / 3;
    p[i] = (r + g) / 2 - b;
    q[i] = r - g;
    a[i] = alpha;
  }
  const encodeChannel = (channel, nx, ny) => {
    let dc = 0, scale = 0;
    const ac = [], fx = [];
    for (let cy = 0; cy < ny; cy++) {
      for (let cx = 0; cx * ny < nx * (ny - cy); cx++) {
        let f = 0;
        for (let x = 0; x < w; x++) fx[x] = cos((PI / w) * cx * (x + 0.5));
        for (let y = 0; y < h; y++) {
          const fy = cos((PI / h) * cy * (y + 0.5));
          for (let x = 0; x < w; x++) f += channel[x + y * w] * fx[x] * fy;
        }
        f /= w * h;
        if (cx || cy) {
          ac.push(f);
          scale = max(scale, abs(f));
        } else {
          dc = f;
        }
      }
    }
    if (scale) {
      for (let i = 0; i < ac.length; i++) ac[i] = 0.5 + (0.5 / scale) * ac[i];
    }
    return [dc, ac, scale];
  };
  const [lDc, lAc, lScale] = encodeChannel(l, max(3, lx), max(3, ly));
  const [pDc, pAc, pScale] = encodeChannel(p, 3, 3);
  const [qDc, qAc, qScale] = encodeChannel(q, 3, 3);
  const [aDc, aAc, aScale] = hasAlpha ? encodeChannel(a, 5, 5) : [0, [], 0];
  const isLandscape = w > h ? 1 : 0;
  const header24 =
    round(63 * lDc) |
    (round(31.5 + 31.5 * pDc) << 6) |
    (round(31.5 + 31.5 * qDc) << 12) |
    (round(31 * lScale) << 18) |
    ((hasAlpha ? 1 : 0) << 23);
  const header16 =
    (isLandscape ? ly : lx) |
    (round(63 * pScale) << 3) |
    (round(63 * qScale) << 9) |
    (isLandscape << 15);
  const hash = [
    header24 & 255,
    (header24 >> 8) & 255,
    header24 >> 16,
    header16 & 255,
    header16 >> 8,
  ];
  const acStart = hasAlpha ? 6 : 5;
  let acIndex = 0;
  if (hasAlpha) hash.push(round(15 * aDc) | (round(15 * aScale) << 4));
  for (const ac of hasAlpha ? [lAc, pAc, qAc, aAc] : [lAc, pAc, qAc]) {
    for (const f of ac) {
      const idx = acStart + (acIndex >> 1);
      hash[idx] = (hash[idx] || 0) | (round(15 * f) << ((acIndex++ & 1) << 2));
    }
  }
  return new Uint8Array(hash);
}

function sanitizeSvgForPreview(rawSvg) {
  return rawSvg
    .replace(/<!DOCTYPE[\\s\\S]*?(?:\\]>|>)/gi, '')
    .replace(/<!ENTITY[\\s\\S]*?>/gi, '')
    .replace(/<script\\b[\\s\\S]*?<\\/script>/gi, '')
    .replace(/<script\\b[^>]*\\/>/gi, '')
    .replace(/<foreignObject\\b[\\s\\S]*?<\\/foreignObject>/gi, '')
    .replace(/<foreignObject\\b[^>]*\\/>/gi, '')
    .replace(/\\son[a-z]+\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)/gi, '')
    .replace(/\\s(?:xlink:)?(?:href|src)\\s*=\\s*(?:"\\s*(?:https?:|\\/\\/|file:|ftp:|javascript:|vbscript:)[^"]*"|'\\s*(?:https?:|\\/\\/|file:|ftp:|javascript:|vbscript:)[^']*')/gi, '')
    .replace(/url\\(\\s*['"]?\\s*(?:https?:|\\/\\/|file:|ftp:|javascript:|vbscript:)[^)]*\\)/gi, 'none')
    .replace(/@import\\b[^;]*;?/gi, '');
}

function escapeXml(value) {
  return value
    .replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapLines(text, maxChars, maxLines) {
  const lines = [];
  for (const rawLine of text.split(/\\r?\\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
      continue;
    }
    let remaining = trimmed;
    while (remaining.length > 0 && lines.length < maxLines) {
      if (remaining.length <= maxChars) {
        lines.push(remaining);
        break;
      }
      let cut = remaining.lastIndexOf(' ', maxChars);
      if (cut < Math.floor(maxChars / 2)) cut = maxChars;
      lines.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    if (lines.length >= maxLines) break;
  }
  return lines.slice(0, maxLines);
}

function renderDocumentPreviewCardSvg(mime, title, bytes) {
  const sample = bytes.subarray(0, 65536).toString('utf8');
  const sizeLabel = bytes.byteLength < 1024
    ? bytes.byteLength + ' B'
    : bytes.byteLength < 1024 * 1024
      ? Math.ceil(bytes.byteLength / 1024) + ' KB'
      : (bytes.byteLength / (1024 * 1024)).toFixed(1) + ' MB';

  let badge = 'SVG';
  let heading = (title || 'Vector Graphic').slice(0, 64);
  let subtitle = sizeLabel;
  let lines = ['Static vector preview'];

  if (mime === 'application/pdf') {
    const header = bytes.subarray(0, 2048).toString('latin1');
    const scan = bytes.subarray(0, 131072).toString('latin1');
    const titleMatch = /\\/Title\\s*\\(([^()\\\\]{1,120})\\)/.exec(scan);
    const pageMatches = scan.match(/\\/Type\\s*\\/Page\\b/g);
    const pageCount = pageMatches ? pageMatches.length : 0;
    const versionMatch = /^%PDF-([0-9.]+)/.exec(header);
    badge = 'PDF';
    heading = ((titleMatch && titleMatch[1] ? titleMatch[1].trim() : '') || title || 'PDF Document').slice(0, 64);
    const meta = [];
    if (pageCount > 0) meta.push(pageCount + (pageCount === 1 ? ' page' : ' pages'));
    if (versionMatch && versionMatch[1]) meta.push('PDF ' + versionMatch[1]);
    meta.push(sizeLabel);
    subtitle = meta.join(' \\u00b7 ');
    lines = ['Static document preview'];
    if (title && title !== heading) lines.push('File: ' + title);
    if (pageCount > 0) lines.push('Detected ' + pageCount + (pageCount === 1 ? ' page' : ' pages'));
    lines.push('Size: ' + sizeLabel);
  } else if (mime === 'text/html' || mime === 'application/vnd.beeline.game+html') {
    const titleMatch = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.exec(sample);
    badge = mime === 'application/vnd.beeline.game+html' ? 'INTERACTIVE' : 'HTML';
    heading = ((titleMatch && titleMatch[1] ? titleMatch[1].replace(/\\s+/g, ' ').trim() : '') || title || 'HTML Document').slice(0, 64);
    const stripped = sample
      .replace(/<script\\b[\\s\\S]*?<\\/script>/gi, ' ')
      .replace(/<style\\b[\\s\\S]*?<\\/style>/gi, ' ')
      .replace(/<noscript\\b[\\s\\S]*?<\\/noscript>/gi, ' ')
      .replace(/<\\/(?:p|div|h[1-6]|li|tr|br|section|article|header|footer)>/gi, '\\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \\t]+/g, ' ');
    lines = wrapLines(stripped, 64, 9);
  } else if (mime === 'text/markdown') {
    const firstHeading = /^#{1,3}\\s+(.+)$/m.exec(sample);
    badge = 'MARKDOWN';
    heading = ((firstHeading && firstHeading[1] ? firstHeading[1].trim() : '') || title || 'Markdown').slice(0, 64);
    const plain = sample
      .replace(/\`\`\`[\\s\\S]*?\`\`\`/g, '[code block]')
      .replace(/^#{1,6}\\s+/gm, '')
      .replace(/!\\[[^\\]]*\\]\\([^)]*\\)/g, '')
      .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, '$1')
      .replace(/[*_\`~]/g, '');
    lines = wrapLines(plain, 64, 9);
  }

  const bodyLines = (lines.length ? lines : [title || 'Document']).slice(0, 9);
  const textNodes = bodyLines
    .map((line, index) => '<text x="40" y="' + (148 + index * 24) + '" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="15" fill="#44403c">' + escapeXml(line) + '</text>')
    .join('');

  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">',
    '<rect width="640" height="400" fill="#f5f3ef"/>',
    '<rect x="20" y="20" width="600" height="360" rx="16" fill="#ffffff" stroke="#e5e0d8" stroke-width="2"/>',
    '<rect x="40" y="42" width="116" height="26" rx="13" fill="#efe9df"/>',
    '<text x="98" y="60" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="12" font-weight="700" fill="#6b5e4c">' + escapeXml(badge) + '</text>',
    '<text x="172" y="60" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="13" fill="#78716c">' + escapeXml(subtitle) + '</text>',
    '<text x="40" y="104" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="22" font-weight="700" fill="#1c1917">' + escapeXml(heading) + '</text>',
    '<line x1="40" y1="120" x2="600" y2="120" stroke="#ece7df" stroke-width="1"/>',
    textNodes,
    '</svg>',
  ].join('');
}

async function computeThumbhashFromBuffer(buffer) {
  const { data, info } = await sharp(buffer, {
    limitInputPixels: LIMIT_INPUT_PIXELS,
    sequentialRead: true,
  })
    .rotate()
    .resize({ width: 100, height: 100, fit: 'inside', withoutEnlargement: true })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return Buffer.from(rgbaToThumbHash(info.width, info.height, data)).toString('base64');
}

async function processJob(header, bytes) {
  const mime = String(header.mimeType || '').split(';')[0].trim().toLowerCase();
  const title = String(header.title || '');

  if (RASTERS.has(mime)) {
    const meta = await sharp(bytes, {
      limitInputPixels: LIMIT_INPUT_PIXELS,
      sequentialRead: true,
    }).metadata();
    if (!meta.width || !meta.height) {
      throw new Error('raster image missing dimensions');
    }
    const swap = typeof meta.orientation === 'number' && meta.orientation >= 5 && meta.orientation <= 8;
    const width = swap ? meta.height : meta.width;
    const height = swap ? meta.width : meta.height;
    const thumbhash = await computeThumbhashFromBuffer(bytes);
    let previewBytes;
    if (Math.max(width, height) > MAX_DIMENSION || bytes.byteLength > PREVIEW_BYTE_THRESHOLD) {
      previewBytes = await sharp(bytes, {
        limitInputPixels: LIMIT_INPUT_PIXELS,
        sequentialRead: true,
      })
        .rotate()
        .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
    }
    return { width, height, thumbhash, previewBytes };
  }

  let previewBytes;
  let width = 640;
  let height = 400;

  if (mime === 'image/svg+xml') {
    const sanitized = sanitizeSvgForPreview(bytes.toString('utf8'));
    try {
      const rendered = await sharp(Buffer.from(sanitized, 'utf8'), {
        limitInputPixels: LIMIT_INPUT_PIXELS,
        sequentialRead: true,
      })
        .resize({ width: 640, height: 400, fit: 'inside', withoutEnlargement: false })
        .flatten({ background: '#ffffff' })
        .webp({ quality: 82 })
        .toBuffer({ resolveWithObject: true });
      if (rendered.info.width > 0 && rendered.info.height > 0) {
        previewBytes = rendered.data;
        width = rendered.info.width;
        height = rendered.info.height;
      }
    } catch {
      // Fall through to deterministic static SVG card below.
    }
  }

  if (!previewBytes) {
    const cardSvg = renderDocumentPreviewCardSvg(mime, title, bytes);
    const rendered = await sharp(Buffer.from(cardSvg, 'utf8'), {
      limitInputPixels: LIMIT_INPUT_PIXELS,
      sequentialRead: true,
    })
      .resize({ width: 640, height: 400, fit: 'fill' })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    previewBytes = rendered.data;
    width = rendered.info.width;
    height = rendered.info.height;
  }

  const thumbhash = await computeThumbhashFromBuffer(previewBytes);
  return { width, height, thumbhash, previewBytes };
}

function writeFrame(headerObj, payloadBytes) {
  const headerBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(headerBuf.byteLength, 0);
  process.stdout.write(lenBuf);
  process.stdout.write(headerBuf);
  if (payloadBytes && payloadBytes.byteLength > 0) {
    process.stdout.write(payloadBytes);
  }
}

const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', async () => {
  try {
    const raw = Buffer.concat(chunks);
    if (raw.byteLength < 4) throw new Error('truncated preview input');
    const headerLen = raw.readUInt32BE(0);
    if (4 + headerLen > raw.byteLength) throw new Error('corrupt preview header');
    const header = JSON.parse(raw.subarray(4, 4 + headerLen).toString('utf8'));
    const bytes = raw.subarray(4 + headerLen);
    const result = await processJob(header, bytes);
    writeFrame(
      {
        ok: true,
        width: result.width,
        height: result.height,
        thumbhash: result.thumbhash,
        ...(result.previewBytes ? { previewMimeType: 'image/webp' } : {}),
      },
      result.previewBytes,
    );
  } catch (error) {
    writeFrame({ ok: false, error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
});
`;
