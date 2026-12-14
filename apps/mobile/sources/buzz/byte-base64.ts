const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
let base64Pairs: string[] | undefined;

/** Portable encoder for byte-only hosts and older installed native runtimes. */
export function bytesToBase64(bytes: Uint8Array): string {
  // Two lookups per triple keep large PDF encodes off the per-character path.
  const pairs = base64Pairs ??= Array.from({ length: 4096 }, (_, index) =>
    BASE64_CHARS[index >> 6]! + BASE64_CHARS[index & 63]!);
  const chunks: string[] = [];
  const complete = bytes.byteLength - bytes.byteLength % 3;
  for (let start = 0; start < complete; start += 12_288) {
    let chunk = '';
    const end = Math.min(complete, start + 12_288);
    for (let index = start; index < end; index += 3) {
      const first = bytes[index]!;
      const second = bytes[index + 1]!;
      const third = bytes[index + 2]!;
      chunk += pairs[(first << 4) | (second >> 4)]! + pairs[((second & 15) << 8) | third]!;
    }
    chunks.push(chunk);
  }
  if (complete < bytes.byteLength) {
    const first = bytes[complete]!;
    const second = bytes[complete + 1];
    const pair = pairs[(first << 4) | ((second ?? 0) >> 4)]!;
    chunks.push(pair + (second === undefined ? '=' : BASE64_CHARS[(second & 15) << 2]!) + '=');
  }
  return chunks.join('');
}

export function base64ToBytes(value: string): Uint8Array {
  if (value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new Error('Invalid cached file bytes.');
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array(value.length / 4 * 3 - padding);
  let offset = 0;
  for (let index = 0; index < value.length; index += 4) {
    const bits = BASE64_CHARS.indexOf(value[index]!) << 18 | BASE64_CHARS.indexOf(value[index + 1]!) << 12 |
      Math.max(0, BASE64_CHARS.indexOf(value[index + 2]!)) << 6 | Math.max(0, BASE64_CHARS.indexOf(value[index + 3]!));
    if (offset < bytes.length) bytes[offset++] = bits >> 16 & 255;
    if (offset < bytes.length) bytes[offset++] = bits >> 8 & 255;
    if (offset < bytes.length) bytes[offset++] = bits & 255;
  }
  return bytes;
}
