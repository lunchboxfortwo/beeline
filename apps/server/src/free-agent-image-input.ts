export const IMAGE_TOKEN_RESERVATION = 131_072;

/** Validates structure and finds the images a request cannot carry: unsupported formats,
 * and, newest first, any image past the 8-image / 4 MiB request limit. */
function scanImages(body: Record<string, unknown>) {
  const left = new Map<object, string>();
  let count = 0;
  let bytes = 0;
  for (const message of [...body.messages as Array<{ content?: unknown }>].reverse()) {
    if (!message || typeof message !== 'object') throw new Error('invalid message');
    const content = message.content;
    for (const part of Array.isArray(content) ? [...content].reverse() : [{ type: 'text', text: String(content) }]) {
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
      const url = part.image_url.url;
      if (typeof url !== 'string') throw new Error('invalid image URL');
      let size = 0;
      if (url.startsWith('data:')) {
        const match = /^data:(image\/[^;,]+);base64,([a-z0-9+/]*={0,2})$/i.exec(url);
        if (!match || !match[2] || match[2].length % 4 !== 0) throw new Error('invalid image data URI');
        if (!/^image\/(?:png|jpeg|webp|gif)$/i.test(match[1]!)) {
          left.set(part, `unsupported image format ${match[1]!.toLowerCase()}`);
          continue;
        }
        size = Buffer.from(match[2], 'base64').length;
      } else {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('invalid image URL');
      }
      if (count >= 8 || bytes + size > 4 * 1024 * 1024) left.set(part, 'image input too large, over the 8-image / 4 MiB request limit');
      else {
        count++;
        bytes += size;
      }
    }
  }
  return { count, left };
}

/** Images reserve a conservative fixed input estimate; settlement uses provider usage.
 * A remote URL is forwarded, never fetched by the server. The wire-body cap still applies. */
export function imageInput(body: Record<string, unknown>): number {
  const { count, left } = scanImages(body);
  for (const reason of left.values()) throw new Error(reason);
  return count * IMAGE_TOKEN_RESERVATION;
}

/** Parse an owned model request. Session history keeps every image, so one unusable image
 * would fail every later turn: replace each image the request cannot carry with a short
 * text note and keep the newest that fit. */
export function preparedModelRequest(text: string): Record<string, unknown> {
  const body = JSON.parse(text) as Record<string, unknown>;
  if (!Array.isArray(body?.messages)) throw new Error('messages required');
  const { left } = scanImages(body);
  return mapParts(body, part => left.has(part) ? { type: 'text', text: `[An image was left out of this message: ${left.get(part)}.]` } : part);
}

function mapParts(body: Record<string, unknown>, map: (part: { type?: string }) => unknown): Record<string, unknown> {
  return { ...body, messages: Array.isArray(body.messages) ? body.messages.map(message =>
    message && Array.isArray(message.content) ? { ...message, content: message.content.map(map) } : message) : body.messages };
}

/** Binary strings are not text tokens. Retain structure for the text bound. */
export function withoutImageData(body: Record<string, unknown>): Record<string, unknown> {
  return mapParts(body, part => part?.type === 'image_url' ? { type: 'image_url' } : part);
}
