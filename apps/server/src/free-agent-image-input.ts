export const IMAGE_TOKEN_RESERVATION = 131_072;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Validates every message part and, newest first, picks the images a request can carry:
 * png/jpeg/webp/gif or https, at most 8 images and 4 MiB of decoded image data.
 * Returns the reason each other valid image is left out. */
function scanImages(body: Record<string, unknown>) {
  const left = new Map<object, string>();
  let count = 0;
  let bytes = 0;
  for (const message of [...(Array.isArray(body.messages) ? body.messages : []) as Array<{ content?: unknown }>].reverse()) {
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
        const match = /^data:image\/([^;,]+);base64,([a-z0-9+/]*={0,2})$/i.exec(url);
        if (!match || !match[2] || match[2].length % 4 !== 0) throw new Error('invalid image data URI');
        if (!/^(?:png|jpeg|webp|gif)$/i.test(match[1]!)) {
          left.set(part, `${/^[\w.+-]{1,20}$/.test(match[1]!) ? `image/${match[1]!.toLowerCase()}` : 'its format'} is not supported`);
          continue;
        }
        size = Buffer.byteLength(match[2], 'base64');
      } else {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('invalid image URL');
      }
      if (size > MAX_IMAGE_BYTES) left.set(part, 'it is larger than 4 MiB');
      else if (count >= 8 || bytes + size > MAX_IMAGE_BYTES) left.set(part, 'only the newest 8 images, up to 4 MiB in total, are sent');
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
  for (const reason of left.values()) throw new Error(`image input too large or unsupported: ${reason}`);
  return count * IMAGE_TOKEN_RESERVATION;
}

/** Read and validate an owned model request. Session history keeps every image, so one
 * unusable image would fail every later turn: each valid image the request cannot carry
 * becomes a short text note. The raw body may hold such images up to `maxWire`; what is
 * forwarded, apart from kept inline image data, must still fit `maxText`. */
export async function readModelRequest(request: AsyncIterable<Buffer | string>, maxWire: number,
  maxText: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    size += chunks.at(-1)!.length;
    if (size > maxWire) throw new Error('model request too large');
  }
  const raw = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  if (!Array.isArray(raw?.messages)) throw new Error('messages required');
  const { left } = scanImages(raw);
  const body = mapParts(raw, part => left.has(part) ? { type: 'text', text: `[An image was left out of this message: ${left.get(part)}.]` } : part);
  const text = mapParts(body, part => part?.type === 'image_url' && typeof part.image_url?.url === 'string' &&
    part.image_url.url.startsWith('data:') ? { type: 'image_url' } : part);
  if (Buffer.byteLength(JSON.stringify(text)) > maxText) throw new Error('model request too large');
  return body;
}

function mapParts(body: Record<string, unknown>, map: (part: { type?: string; image_url?: { url?: unknown } }) => unknown): Record<string, unknown> {
  return { ...body, messages: Array.isArray(body.messages) ? body.messages.map(message =>
    message && Array.isArray(message.content) ? { ...message, content: message.content.map(map) } : message) : body.messages };
}

/** Binary strings are not text tokens. Retain structure for the text bound. */
export function withoutImageData(body: Record<string, unknown>): Record<string, unknown> {
  return mapParts(body, part => part?.type === 'image_url' ? { type: 'image_url' } : part);
}
