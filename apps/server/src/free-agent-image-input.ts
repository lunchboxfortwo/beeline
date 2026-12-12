export const IMAGE_TOKEN_RESERVATION = 131_072;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES = 8;

/** Images reserve a conservative fixed input estimate; settlement uses provider usage.
 * A remote URL is forwarded, never fetched by the server. The wire-body cap still applies. */
export function imageInput(body: Record<string, unknown>): number {
  let count = 0;
  let bytes = 0;
  for (const message of (Array.isArray(body.messages) ? body.messages : []) as Array<{ content?: unknown }>) {
    if (!message || typeof message !== 'object') throw new Error('invalid message');
    const content = message.content;
    if (!Array.isArray(content)) {
      if (typeof content === 'string' && /data:[^\s,]+;base64,[a-z0-9+/=]{64}/i.test(content))
        throw new Error('free agent model requests do not support inline binary data');
      continue;
    }
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        if (/data:[^\s,]+;base64,[a-z0-9+/=]{64}/i.test(part.text))
          throw new Error('free agent model requests do not support inline binary data');
        continue;
      }
      if (part?.type !== 'image_url')
        throw new Error('free agent model requests support text content only for this model');
      if (Object.keys(part).some(key => !['type', 'image_url'].includes(key)) ||
          !part.image_url || typeof part.image_url !== 'object' ||
          Object.keys(part.image_url).some(key => !['url', 'detail'].includes(key)) ||
          (part.image_url.detail !== undefined && !['auto', 'low', 'high'].includes(part.image_url.detail)))
        throw new Error('invalid image part');
      const url = part.image_url?.url;
      if (typeof url !== 'string') throw new Error('invalid image URL');
      if (url.startsWith('data:')) {
        const match = /^data:image\/(?:png|jpeg|webp|gif);base64,([a-z0-9+/]*={0,2})$/i.exec(url);
        if (!match || !match[1] || match[1].length % 4 !== 0) throw new Error('invalid image data URI');
        bytes += Buffer.from(match[1], 'base64').length;
      } else {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('invalid image URL');
      }
      if (++count > MAX_IMAGES || bytes > MAX_IMAGE_BYTES) throw new Error('image input too large');
    }
  }
  return count * IMAGE_TOKEN_RESERVATION;
}

const OMITTED = 'beeline-omitted:';
type Part = { type?: string; image_url?: { url?: unknown } };

/** Read an owned model request without holding every image of its history. Session
 * history keeps every image, so one unusable image would fail every later turn. While
 * reading, each data URI image that is not png/jpeg/webp/gif, is over 4 MiB, or is older
 * than the newest 8 images within 4 MiB in total becomes a short text note. Everything
 * else counts toward the text limit. Bytes are handled as latin1, so text passes unchanged. */
export async function readModelRequest(request: AsyncIterable<Buffer | string>, maxText: number): Promise<Record<string, unknown>> {
  const out: string[] = [];
  const kept: Array<{ at: number; bytes: number }> = [];
  let keptBytes = 0;
  let text = 0;
  let pending = '';
  let uri: string | undefined;
  let overflow = false;
  const emit = (value: string) => {
    text += value.length;
    if (text > maxText) throw new Error('model request too large');
    if (value) out.push(value);
  };
  const endUri = (closed: boolean) => {
    const type = closed ? /^data:image\/([^;,]*);base64,/i.exec(uri!)?.[1] : undefined;
    if (type === undefined) {
      if (overflow) throw new Error('model request too large');
      emit(uri!);
    } else if (!/^(?:png|jpeg|webp|gif)$/i.test(type))
      out.push(`${OMITTED}${/^[\w.+-]{1,20}$/.test(type) ? `image/${type.toLowerCase()}` : 'its format'} is not supported`);
    else if (overflow) out.push(`${OMITTED}it is larger than 4 MiB`);
    else {
      const bytes = (uri!.length - uri!.indexOf(',') - 1) * 3 / 4;
      kept.push({ at: out.push(uri!) - 1, bytes });
      keptBytes += bytes;
      while (kept.length > 8 || keptBytes > MAX_IMAGE_BYTES) {
        const old = kept.shift()!;
        keptBytes -= old.bytes;
        out[old.at] = `${OMITTED}only the newest 8 images, up to 4 MiB in total, are sent`;
      }
    }
    uri = undefined;
    overflow = false;
  };
  for await (const chunk of request) {
    pending += Buffer.from(chunk).toString('latin1');
    for (;;) {
      if (uri !== undefined) {
        const end = pending.search(/["\\]/);
        const part = end < 0 ? pending : pending.slice(0, end);
        overflow ||= uri.length + part.length > MAX_IMAGE_BYTES / 3 * 4 + 64;
        uri = overflow ? (uri + part).slice(0, 64) : uri + part;
        pending = end < 0 ? '' : pending.slice(end);
        if (end < 0) break;
        endUri(pending[0] === '"');
        continue;
      }
      const start = pending.indexOf('"data:');
      if (start < 0) {
        emit(pending.slice(0, -5));
        pending = pending.slice(-5);
        break;
      }
      const escaped = (start ? pending[start - 1] : out.at(-1)?.at(-1)) === '\\';
      emit(pending.slice(0, start + 1));
      pending = pending.slice(start + 1);
      if (!escaped) uri = '';
    }
  }
  if (uri !== undefined) endUri(false);
  emit(pending);
  const body = JSON.parse(Buffer.from(out.join(''), 'latin1').toString('utf8')) as Record<string, unknown>;
  if (!Array.isArray(body?.messages)) throw new Error('messages required');
  return mapParts(body, part => {
    const url = part?.image_url?.url;
    return typeof url === 'string' && url.startsWith(OMITTED) ?
      { type: 'text', text: `[An image was left out of this message: ${url.slice(OMITTED.length, 200)}.]` } : part;
  });
}

function mapParts(body: Record<string, unknown>, map: (part: Part) => unknown): Record<string, unknown> {
  return { ...body, messages: Array.isArray(body.messages) ? body.messages.map(message =>
    message && Array.isArray(message.content) ? { ...message, content: message.content.map(map) } : message) : body.messages };
}

/** Binary strings are not text tokens. Retain structure for the text bound. */
export function withoutImageData(body: Record<string, unknown>): Record<string, unknown> {
  return mapParts(body, part => part?.type === 'image_url' ? { type: 'image_url' } : part);
}
