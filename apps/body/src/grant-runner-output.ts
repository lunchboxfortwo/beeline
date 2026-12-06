import { StringDecoder } from 'node:string_decoder';

export interface GrantOutputLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

export function scrubSecrets(value: string, secrets: ReadonlyMap<string, string>): string {
  if (!value || secrets.size === 0) return value;
  const tags: string[] = [];
  const needles = new Map<string, number>();
  for (const [name, secret] of secrets) {
    if (!secret) continue;
    const tagIdx = tags.push(`[${name}]`) - 1;
    if (!needles.has(secret)) needles.set(secret, tagIdx);
    for (const part of secret.split(/\r\n|\r|\n/)) {
      if (part && !needles.has(part)) needles.set(part, tagIdx);
    }
  }
  if (needles.size === 0) return value;
  const n = value.length;
  let reach: Int32Array | undefined;
  let tagAt: Int32Array | undefined;
  for (const [needle, tagIdx] of needles) {
    const len = needle.length;
    for (let pos = 0; (pos = value.indexOf(needle, pos)) !== -1; pos += 1) {
      if (!reach) {
        reach = new Int32Array(n);
        tagAt = new Int32Array(n);
      }
      const end = pos + len;
      if (end > reach[pos]!) {
        reach[pos] = end;
        tagAt![pos] = tagIdx;
      }
    }
  }
  if (!reach) return value;
  const chunks: string[] = [];
  let cursor = 0;
  let i = 0;
  while (i < n) {
    let spanEnd = reach[i]!;
    if (spanEnd === 0) {
      i += 1;
      continue;
    }
    let bestLen = spanEnd - i;
    let bestTag = tagAt![i]!;
    for (let j = i + 1; j < spanEnd; j += 1) {
      const nextEnd = reach[j]!;
      if (nextEnd > spanEnd) spanEnd = nextEnd;
      if (nextEnd - j > bestLen) {
        bestLen = nextEnd - j;
        bestTag = tagAt![j]!;
      }
    }
    if (i > cursor) chunks.push(value.slice(cursor, i));
    chunks.push(tags[bestTag]!);
    cursor = spanEnd;
    i = spanEnd;
  }
  if (cursor < n) chunks.push(value.slice(cursor));
  return chunks.join('');
}

export function grantOutputLines(
  secrets: ReadonlyMap<string, string>,
  emit?: (line: GrantOutputLine) => void,
  sandboxMarker?: string,
) {
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  const pending = { stdout: '', stderr: '' };
  const line = (stream: 'stdout' | 'stderr', text: string) => {
    if (sandboxMarker && text.trimEnd() === sandboxMarker) return;
    if (sandboxMarker) text = text.replace(sandboxMarker, '');
    emit?.({ stream, text: scrubSecrets(text, secrets) });
  };
  return {
    chunk(stream: 'stdout' | 'stderr', bytes: Buffer) {
      if (!emit) return;
      pending[stream] += decoders[stream].write(bytes);
      let end: number;
      while ((end = pending[stream].indexOf('\n')) >= 0) {
        line(stream, pending[stream].slice(0, end + 1));
        pending[stream] = pending[stream].slice(end + 1);
      }
    },
    close() {
      if (!emit) return;
      for (const stream of ['stdout', 'stderr'] as const) {
        pending[stream] += decoders[stream].end();
        if (pending[stream]) line(stream, pending[stream]);
      }
    },
  };
}
