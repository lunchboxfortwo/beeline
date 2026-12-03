/** Open-link helpers: the capability token and the download name a signed media link carries. */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ARTIFACT_EXTENSIONS_BY_MIME, type ArtifactMimeType } from '@beeline/api-contract/daemon';
import { splitTitle } from './artifact-byte-metadata.js';

/**
 * The HMAC key for open-link capability tokens. The storage credential is
 * already the secret that authorizes open-by-URL reads (every presigned GET is
 * derived from it), so it keys these tokens too unless an explicit
 * `MEDIA_LINK_SECRET` is set. Resolved per call so tests can pin it.
 */
function mediaLinkKey(env = process.env): Buffer | undefined {
  const secret = env.MEDIA_LINK_SECRET ?? env.AWS_SECRET_ACCESS_KEY;
  if (!secret) return undefined;
  return createHash('sha256').update(`beeline-media-link-v1:${secret}`).digest();
}

/** The open-link token for an object and expiry; undefined when no key is configured. */
export function signMediaLinkToken(mediaId: string, expires: number): string | undefined {
  const key = mediaLinkKey();
  return key && createHmac('sha256', key).update(`beeline-media-link:${mediaId}:${expires}`).digest('hex');
}

export function verifyMediaLinkToken(mediaId: string, expires: number, token: string): boolean {
  const expected = Buffer.from(signMediaLinkToken(mediaId, expires) ?? '', 'hex');
  const presented = Buffer.from(token, 'hex');
  return expected.length > 0 && expected.length === presented.length && timingSafeEqual(expected, presented);
}

/**
 * The `Content-Disposition` for opening an object. A header value must be
 * plain ASCII, so `filename=` carries a safe ASCII name and `filename*`
 * (RFC 5987) carries the real UTF-8 title. A title without an extension for
 * its type gets one, so the saved file opens on the device.
 */
export function contentDisposition(title: string | null, mime: string): string {
  const [stem, suffix] = splitTitle(
    (title ?? '').trim(),
    // Own entries only: a MIME such as `constructor` must not reach a prototype member.
    Object.hasOwn(ARTIFACT_EXTENSIONS_BY_MIME, mime) ? ARTIFACT_EXTENSIONS_BY_MIME[mime as ArtifactMimeType] : [],
  );
  const ascii = stem
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    // Anything else, control characters included, never reaches the header.
    .replace(/[^A-Za-z0-9._-]+/g, ' ')
    .replace(/^[. ]+| +$/g, '');
  // encodeURIComponent leaves `'()*`, which RFC 5987 does not allow unencoded.
  return `inline; filename="${ascii || 'download'}${suffix}"; filename*=UTF-8''${encodeURIComponent(
    `${stem || 'download'}${suffix}`,
  ).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}`;
}
