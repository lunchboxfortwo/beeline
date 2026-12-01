import { Worker } from 'node:worker_threads';
import type { SqlDatabase } from './database.js';
import type { LiveHub } from './live.js';
import type { ObjectStorage } from './object-storage.js';
import { finishLiveClose } from './shutdown.js';

export const RASTER_PREVIEW_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export const DOCUMENT_PREVIEW_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/markdown',
  'text/html',
  'application/vnd.beeline.game+html',
  'application/pdf',
]);

export const PREVIEW_MAX_DIMENSION = 640;
export const PREVIEW_BYTE_THRESHOLD = 65_536;
export const PREVIEW_LIMIT_INPUT_PIXELS = 40_000_000;
export const PREVIEW_DEFAULT_TIMEOUT_MS = 5_000;
export const PREVIEW_MAX_CONCURRENCY = 2;

export function isPreviewableMimeType(mimeType: string): boolean {
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  return RASTER_PREVIEW_MIME_TYPES.has(mime) || DOCUMENT_PREVIEW_MIME_TYPES.has(mime);
}

/**
 * Encode a <= 100x100 RGBA pixel buffer into a standard ThumbHash Uint8Array.
 * Matches Evan Wallace's reference ThumbHash layout consumed by `thumbhash` and `expo-image`.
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
  const l = new Float64Array(w * h);
  const p = new Float64Array(w * h);
  const q = new Float64Array(w * h);
  const a = new Float64Array(w * h);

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

  const encodeChannel = (channel: Float64Array, nx: number, ny: number): [number, number[], number] => {
    let dc = 0;
    const ac: number[] = [];
    let scale = 0;
    const fx = new Float64Array(w);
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

function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const lines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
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

function extractDocumentCardLines(
  mimeType: string,
  title: string,
  bytes: Uint8Array,
): { badge: string; heading: string; subtitle: string; lines: string[] } {
  const mime = mimeType.split(';')[0]!.trim().toLowerCase();
  const sample = Buffer.from(bytes.subarray(0, 65_536)).toString('utf8');
  const sizeLabel = bytes.byteLength < 1024
    ? `${bytes.byteLength} B`
    : bytes.byteLength < 1024 * 1024
      ? `${Math.ceil(bytes.byteLength / 1024)} KB`
      : `${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MB`;

  if (mime === 'application/pdf') {
    const header = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
    const scan = Buffer.from(bytes.subarray(0, 131_072)).toString('latin1');
    const titleMatch = /\/Title\s*\(([^()\\]{1,120})\)/.exec(scan);
    const pageMatches = scan.match(/\/Type\s*\/Page\b/g);
    const pageCount = pageMatches?.length ?? 0;
    const version = /^%PDF-([0-9.]+)/.exec(header)?.[1];
    const heading = titleMatch?.[1]?.trim() || title || 'PDF Document';
    const metaParts = [
      ...(pageCount > 0 ? [`${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`] : []),
      ...(version ? [`PDF ${version}`] : []),
      sizeLabel,
    ];
    return {
      badge: 'PDF',
      heading: heading.slice(0, 64),
      subtitle: metaParts.join(' · '),
      lines: [
        'Static document preview',
        ...(title && title !== heading ? [`File: ${title}`] : []),
        ...(pageCount > 0 ? [`Detected ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`] : []),
        `Size: ${sizeLabel}`,
      ],
    };
  }

  if (mime === 'text/html' || mime === 'application/vnd.beeline.game+html') {
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(sample);
    const heading = (titleMatch?.[1]?.replace(/\s+/g, ' ').trim() || title || 'HTML Document').slice(0, 64);
    const stripped = sample
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<\/(?:p|div|h[1-6]|li|tr|br|section|article|header|footer)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \t]+/g, ' ');
    return {
      badge: mime === 'application/vnd.beeline.game+html' ? 'INTERACTIVE' : 'HTML',
      heading,
      subtitle: sizeLabel,
      lines: wrapLines(stripped, 64, 9),
    };
  }

  if (mime === 'text/markdown') {
    const firstHeading = /^#{1,3}\s+(.+)$/m.exec(sample)?.[1]?.trim();
    const heading = (firstHeading || title || 'Markdown').slice(0, 64);
    const plain = sample
      .replace(/```[\s\S]*?```/g, '[code block]')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`~]/g, '');
    return {
      badge: 'MARKDOWN',
      heading,
      subtitle: sizeLabel,
      lines: wrapLines(plain, 64, 9),
    };
  }

  return {
    badge: 'SVG',
    heading: (title || 'Vector Graphic').slice(0, 64),
    subtitle: sizeLabel,
    lines: ['Static vector preview'],
  };
}

/** Render a deterministic, script-free 640x400 SVG preview card for document artifacts. */
function renderDocumentPreviewCardSvg(
  mimeType: string,
  title: string,
  bytes: Uint8Array,
): string {
  const { badge, heading, subtitle, lines } = extractDocumentCardLines(mimeType, title, bytes);
  const bodyLines = (lines.length ? lines : [title || 'Document']).slice(0, 9);
  const textNodes = bodyLines
    .map((line, index) => {
      const y = 148 + index * 24;
      return `<text x="40" y="${y}" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="15" fill="#44403c">${escapeXml(line)}</text>`;
    })
    .join('');
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">',
    '<rect width="640" height="400" fill="#f5f3ef"/>',
    '<rect x="20" y="20" width="600" height="360" rx="16" fill="#ffffff" stroke="#e5e0d8" stroke-width="2"/>',
    '<rect x="40" y="42" width="116" height="26" rx="13" fill="#efe9df"/>',
    `<text x="98" y="60" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="12" font-weight="700" fill="#6b5e4c">${escapeXml(badge)}</text>`,
    `<text x="172" y="60" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="13" fill="#78716c">${escapeXml(subtitle)}</text>`,
    `<text x="40" y="104" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="22" font-weight="700" fill="#1c1917">${escapeXml(heading)}</text>`,
    '<line x1="40" y1="120" x2="600" y2="120" stroke="#ece7df" stroke-width="1"/>',
    textNodes,
    '</svg>',
  ].join('');
}

export interface ObjectPreviewInput {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly title: string;
}

export interface ObjectPreviewResult {
  readonly width: number;
  readonly height: number;
  readonly thumbhash: string;
  readonly preview?: {
    readonly bytes: Uint8Array;
    readonly mimeType: 'image/webp';
  };
}

/**
 * Isolated worker script executed with `env: {}` (zero secrets, zero DB handles,
 * zero network access). Runs `sharp` and pure-JS ThumbHash encoding only.
 */
const WORKER_SCRIPT = `
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';

// Defense in depth: neutralize global fetch inside the isolated preview worker.
if (typeof globalThis.fetch === 'function') {
  globalThis.fetch = () => { throw new Error('network access is disabled in preview worker'); };
}

const req = createRequire(workerData.resolveFrom);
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
  const l = new Float64Array(w * h);
  const p = new Float64Array(w * h);
  const q = new Float64Array(w * h);
  const a = new Float64Array(w * h);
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
    const ac = [];
    const fx = new Float64Array(w);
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

function extractDocumentCardLines(mimeType, title, bytes) {
  const mime = mimeType.split(';')[0].trim().toLowerCase();
  const sample = Buffer.from(bytes.subarray(0, 65536)).toString('utf8');
  const sizeLabel = bytes.byteLength < 1024
    ? bytes.byteLength + ' B'
    : bytes.byteLength < 1024 * 1024
      ? Math.ceil(bytes.byteLength / 1024) + ' KB'
      : (bytes.byteLength / (1024 * 1024)).toFixed(1) + ' MB';
  if (mime === 'application/pdf') {
    const header = Buffer.from(bytes.subarray(0, 2048)).toString('latin1');
    const scan = Buffer.from(bytes.subarray(0, 131072)).toString('latin1');
    const titleMatch = /\\/Title\\s*\\(([^()\\\\]{1,120})\\)/.exec(scan);
    const pageMatches = scan.match(/\\/Type\\s*\\/Page\\b/g);
    const pageCount = pageMatches ? pageMatches.length : 0;
    const versionMatch = /^%PDF-([0-9.]+)/.exec(header);
    const version = versionMatch ? versionMatch[1] : undefined;
    const heading = (titleMatch && titleMatch[1].trim()) || title || 'PDF Document';
    const metaParts = [];
    if (pageCount > 0) metaParts.push(pageCount + ' ' + (pageCount === 1 ? 'page' : 'pages'));
    if (version) metaParts.push('PDF ' + version);
    metaParts.push(sizeLabel);
    const lines = ['Static document preview'];
    if (title && title !== heading) lines.push('File: ' + title);
    if (pageCount > 0) lines.push('Detected ' + pageCount + ' ' + (pageCount === 1 ? 'page' : 'pages'));
    lines.push('Size: ' + sizeLabel);
    return { badge: 'PDF', heading: heading.slice(0, 64), subtitle: metaParts.join(' · '), lines };
  }
  if (mime === 'text/html' || mime === 'application/vnd.beeline.game+html') {
    const titleMatch = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.exec(sample);
    const heading = ((titleMatch && titleMatch[1].replace(/\\s+/g, ' ').trim()) || title || 'HTML Document').slice(0, 64);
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
    return {
      badge: mime === 'application/vnd.beeline.game+html' ? 'INTERACTIVE' : 'HTML',
      heading,
      subtitle: sizeLabel,
      lines: wrapLines(stripped, 64, 9),
    };
  }
  if (mime === 'text/markdown') {
    const firstHeadingMatch = /^#{1,3}\\s+(.+)$/m.exec(sample);
    const heading = ((firstHeadingMatch && firstHeadingMatch[1].trim()) || title || 'Markdown').slice(0, 64);
    const plain = sample
      .replace(/\`\`\`[\\s\\S]*?\`\`\`/g, '[code block]')
      .replace(/^#{1,6}\\s+/gm, '')
      .replace(/!\\[[^\\]]*\\]\\([^)]*\\)/g, '')
      .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, '$1')
      .replace(/[*_\`~]/g, '');
    return { badge: 'MARKDOWN', heading, subtitle: sizeLabel, lines: wrapLines(plain, 64, 9) };
  }
  return { badge: 'SVG', heading: (title || 'Vector Graphic').slice(0, 64), subtitle: sizeLabel, lines: ['Static vector preview'] };
}

function renderDocumentPreviewCardSvg(mimeType, title, bytes) {
  const { badge, heading, subtitle, lines } = extractDocumentCardLines(mimeType, title, bytes);
  const bodyLines = (lines.length ? lines : [title || 'Document']).slice(0, 9);
  const textNodes = bodyLines
    .map((line, index) => {
      const y = 148 + index * 24;
      return '<text x="40" y="' + y + '" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="15" fill="#44403c">' + escapeXml(line) + '</text>';
    })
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

async function processJob(msg) {
  const bytes = Buffer.from(msg.bytes.buffer, msg.bytes.byteOffset, msg.bytes.byteLength);
  const mime = String(msg.mimeType || '').split(';')[0].trim().toLowerCase();
  const title = String(msg.title || '');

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
    let preview;
    if (Math.max(width, height) > MAX_DIMENSION || bytes.byteLength > PREVIEW_BYTE_THRESHOLD) {
      const previewBuf = await sharp(bytes, {
        limitInputPixels: LIMIT_INPUT_PIXELS,
        sequentialRead: true,
      })
        .rotate()
        .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
      preview = { bytes: previewBuf, mimeType: 'image/webp' };
    }
    return { width, height, thumbhash, preview };
  }

  let previewBuf;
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
        previewBuf = rendered.data;
        width = rendered.info.width;
        height = rendered.info.height;
      }
    } catch {
      // Fall through to deterministic static SVG card below.
    }
  }

  if (!previewBuf) {
    const cardSvg = renderDocumentPreviewCardSvg(mime, title, bytes);
    const rendered = await sharp(Buffer.from(cardSvg, 'utf8'), {
      limitInputPixels: LIMIT_INPUT_PIXELS,
      sequentialRead: true,
    })
      .resize({ width: 640, height: 400, fit: 'fill' })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    previewBuf = rendered.data;
    width = rendered.info.width;
    height = rendered.info.height;
  }

  const thumbhash = await computeThumbhashFromBuffer(previewBuf);
  return {
    width,
    height,
    thumbhash,
    preview: { bytes: previewBuf, mimeType: 'image/webp' },
  };
}

parentPort.on('message', async (msg) => {
  try {
    const result = await processJob(msg);
    parentPort.postMessage({ id: msg.id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      id: msg.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
`;

const WORKER_MODULE_URL = new URL(
  `data:text/javascript;charset=utf-8,${encodeURIComponent(WORKER_SCRIPT)}`,
);

interface QueuedTask {
  readonly input: ObjectPreviewInput;
  readonly resolve: (value: ObjectPreviewResult | null) => void;
}

/**
 * Bounded pool of isolated credential-free `node:worker_threads` workers for
 * raster and document preview + ThumbHash generation.
 */
export class ObjectPreviewWorker {
  readonly #maxConcurrency: number;
  readonly #timeoutMs: number;
  readonly #queue: QueuedTask[] = [];
  readonly #activeWorkers = new Set<Worker>();
  #running = 0;
  #closed = false;
  #nextId = 1;

  constructor(options: { concurrency?: number; timeoutMs?: number } = {}) {
    this.#maxConcurrency = Math.min(
      PREVIEW_MAX_CONCURRENCY,
      Math.max(1, options.concurrency ?? PREVIEW_MAX_CONCURRENCY),
    );
    this.#timeoutMs = Math.max(100, options.timeoutMs ?? PREVIEW_DEFAULT_TIMEOUT_MS);
  }

  generate(input: ObjectPreviewInput): Promise<ObjectPreviewResult | null> {
    if (this.#closed || !isPreviewableMimeType(input.mimeType) || !input.bytes.byteLength) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      this.#queue.push({ input, resolve });
      this.#pump();
    });
  }

  #pump(): void {
    while (!this.#closed && this.#running < this.#maxConcurrency && this.#queue.length > 0) {
      const task = this.#queue.shift()!;
      this.#running += 1;
      void this.#runTask(task).finally(() => {
        this.#running -= 1;
        this.#pump();
      });
    }
  }

  async #runTask(task: QueuedTask): Promise<void> {
    if (this.#closed) {
      task.resolve(null);
      return;
    }
    const id = this.#nextId++;
    const worker = new Worker(WORKER_MODULE_URL, {
      env: {},
      workerData: { resolveFrom: import.meta.url },
    });
    worker.unref();
    this.#activeWorkers.add(worker);
    let settled = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const finish = (value: ObjectPreviewResult | null) => {
      if (settled) return;
      settled = true;
      this.#activeWorkers.delete(worker);
      void worker.terminate().catch(() => undefined);
      resolveDone();
      task.resolve(value);
    };
    const deadline = finishLiveClose(done, () => finish(null), this.#timeoutMs, true);
    worker.once('message', (response: {
      id?: number;
      ok?: boolean;
      result?: {
        width: number;
        height: number;
        thumbhash: string;
        preview?: { bytes: Uint8Array; mimeType: 'image/webp' };
      };
    }) => {
      if (response.id !== id || !response.ok || !response.result) {
        finish(null);
        return;
      }
      const { width, height, thumbhash, preview } = response.result;
      finish({
        width,
        height,
        thumbhash,
        ...(preview
          ? { preview: { bytes: new Uint8Array(preview.bytes), mimeType: preview.mimeType } }
          : {}),
      });
    });
    worker.once('error', () => finish(null));
    worker.once('exit', () => finish(null));
    try {
      worker.postMessage({
        id,
        bytes: task.input.bytes,
        mimeType: task.input.mimeType,
        title: task.input.title,
      });
    } catch {
      finish(null);
    }
    await deadline;
  }

  async close(): Promise<void> {
    this.#closed = true;
    while (this.#queue.length > 0) {
      this.#queue.shift()!.resolve(null);
    }
    const workers = [...this.#activeWorkers];
    this.#activeWorkers.clear();
    await Promise.all(workers.map((worker) => worker.terminate().catch(() => undefined)));
  }
}

export interface ObjectPreviewTrigger {
  schedule(job: ObjectPreviewJob): void;
  drain(): Promise<void>;
  close(): Promise<void>;
}

export interface ObjectPreviewJob {
  readonly objectId: string;
  readonly ownerId: string;
  readonly mimeType: string;
  readonly title: string;
  readonly kind: 'media' | 'artifact';
  readonly bytes?: Uint8Array;
}

export interface PreviewObjectStore {
  storePreviewObject(
    ownerId: string,
    bytes: Uint8Array,
    mimeType: 'image/webp',
    title: string,
    kind: 'media' | 'artifact',
  ): Promise<{ objectId: string }>;
}

/**
 * Off-critical-path coordinator connecting ObjectService uploads to the isolated
 * ObjectPreviewWorker, stamping width/height/thumbhash/preview_object_id onto
 * `objects` and bumping already-posted referencing messages.
 */
export class ObjectPreviewScheduler implements ObjectPreviewTrigger {
  readonly #worker: ObjectPreviewWorker;
  readonly #ownsWorker: boolean;
  readonly #inFlight = new Set<string>();
  readonly #pending = new Set<Promise<void>>();
  #closed = false;

  constructor(
    private readonly database: SqlDatabase,
    private readonly storage: ObjectStorage | undefined,
    private readonly objects: PreviewObjectStore,
    private readonly live?: LiveHub,
    worker?: ObjectPreviewWorker,
  ) {
    this.#worker = worker ?? new ObjectPreviewWorker();
    this.#ownsWorker = !worker;
  }

  schedule(job: ObjectPreviewJob): void {
    if (this.#closed || !isPreviewableMimeType(job.mimeType)) return;
    if (this.#inFlight.has(job.objectId)) return;
    this.#inFlight.add(job.objectId);
    const task = this.#run(job).finally(() => {
      this.#inFlight.delete(job.objectId);
      this.#pending.delete(task);
    });
    this.#pending.add(task);
  }

  async #run(job: ObjectPreviewJob): Promise<void> {
    // Yield off the upload critical path before touching DB/worker.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (this.#closed) return;
    try {
      const existing = (
        await this.database.query<{
          key: string;
          state: string;
          thumbhash: string | null;
          preview_object_id: string | null;
        }>(
          `SELECT key,state,thumbhash,preview_object_id::text preview_object_id
           FROM objects WHERE id=$1::uuid`,
          [job.objectId],
        )
      ).rows[0];
      if (!existing || existing.state !== 'ready') return;
      if (existing.thumbhash && (RASTER_PREVIEW_MIME_TYPES.has(job.mimeType.split(';')[0]!.trim().toLowerCase()) || existing.preview_object_id)) {
        return;
      }

      const bytes = job.bytes ?? (this.storage ? await this.storage.getObject(existing.key) : undefined);
      if (!bytes?.byteLength || this.#closed) return;

      const generated = await this.#worker.generate({
        bytes,
        mimeType: job.mimeType,
        title: job.title,
      });
      if (!generated || this.#closed) return;

      let previewObjectId: string | null = null;
      if (generated.preview) {
        const stored = await this.objects.storePreviewObject(
          job.ownerId,
          generated.preview.bytes,
          generated.preview.mimeType,
          `${job.title.slice(0, 180)}.preview.webp`,
          job.kind,
        );
        if (stored.objectId !== job.objectId) {
          previewObjectId = stored.objectId;
        }
      }
      if (this.#closed) return;

      await this.database.query(
        `UPDATE objects
         SET width=COALESCE($2,width),
             height=COALESCE($3,height),
             thumbhash=COALESCE($4,thumbhash),
             preview_object_id=COALESCE($5::uuid,preview_object_id)
         WHERE id=$1::uuid AND state='ready'`,
        [job.objectId, generated.width, generated.height, generated.thumbhash, previewObjectId],
      );

      // Bump referencing non-deleted room messages so live readers and watermark
      // replay pick up the newly available preview metadata.
      const bumped = await this.database.query<{ id: string; room_id: string }>(
        `UPDATE messages
         SET version=version
         WHERE deleted_at IS NULL
           AND jsonb_typeof(attachments)='array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(attachments) a
             WHERE a->>'url' LIKE '%/v1/media/' || $1
           )
         RETURNING id, room_id::text room_id`,
        [job.objectId],
      );
      if (this.live) {
        for (const row of bumped.rows) {
          this.live.publish({
            type: 'invalidate',
            roomId: row.room_id,
            reason: 'object-preview',
            messageId: row.id,
          });
        }
      }
    } catch (error) {
      if (!this.#closed) {
        console.warn(
          '[object-preview] background preview generation failed',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async drain(): Promise<void> {
    while (this.#pending.size > 0) {
      await Promise.all([...this.#pending]);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#ownsWorker) {
      await this.#worker.close();
    }
    await this.drain();
  }
}
