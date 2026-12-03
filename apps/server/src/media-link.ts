/** Open-link helpers: the capability token and the download name a signed media link carries. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ARTIFACT_EXTENSIONS_BY_MIME } from '@beeline/api-contract/daemon';

/**
 * The HMAC key for open-link capability tokens. The storage credential is
 * already the secret that authorizes open-by-URL reads (every presigned GET is
 * derived from it), so it keys these tokens too unless an explicit
 * `MEDIA_LINK_SECRET` is set. Resolved per call so tests can pin it.
 */
export function mediaLinkKey(env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  const secret = env.MEDIA_LINK_SECRET ?? env.AWS_SECRET_ACCESS_KEY;
  if (!secret) return undefined;
  return createHash('sha256').update(`beeline-media-link-v1:${secret}`).digest();
}

export function signMediaLinkToken(key: Buffer, mediaId: string, expires: number): string {
  return createHmac('sha256', key).update(`beeline-media-link:${mediaId}:${expires}`).digest('hex');
}

export function verifyMediaLinkToken(
  key: Buffer,
  mediaId: string,
  expires: number,
  token: string,
): boolean {
  const expected = Buffer.from(signMediaLinkToken(key, mediaId, expires), 'hex');
  const presented = Buffer.from(token, 'hex');
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

const EXTENSIONS_BY_MIME: Readonly<Record<string, readonly string[]>> = {
  ...ARTIFACT_EXTENSIONS_BY_MIME,
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
};

/**
 * The `Content-Disposition` for opening an object. A header value must be
 * plain ASCII, so `filename=` carries a safe ASCII name and `filename*`
 * (RFC 5987) carries the real UTF-8 title. A title without an extension for
 * its type gets one, so the saved file opens on the device.
 */
export function contentDisposition(title: string | null, mime: string): string {
  // Control characters (CR/LF included) must never reach the header.
  const name = (title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const extensions = EXTENSIONS_BY_MIME[mime] ?? [];
  const existing = extensions.find((extension) => name.toLowerCase().endsWith(extension));
  const stem = existing ? name.slice(0, -existing.length) : name;
  const suffix = existing ? name.slice(-existing.length) : (extensions[0] ?? '');
  const ascii = stem
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, ' ')
    .replace(/^[. ]+| +$/g, '');
  // encodeURIComponent leaves `'()*!`, which RFC 5987 does not allow unencoded.
  const encoded = encodeURIComponent(`${stem || 'download'}${suffix}`).replace(
    /['()*!]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `inline; filename="${ascii || 'download'}${suffix}"; filename*=UTF-8''${encoded}`;
}
