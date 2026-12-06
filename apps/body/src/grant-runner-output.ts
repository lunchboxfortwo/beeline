import { StringDecoder } from 'node:string_decoder';

export interface GrantOutputLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

export function scrubSecrets(value: string, secrets: ReadonlyMap<string, string>): string {
  const needles = new Map<string, string>();
  for (const [name, secret] of secrets) {
    if (!secret) continue;
    const tag = `[${name}]`;
    if (!needles.has(secret)) needles.set(secret, tag);
    for (const part of secret.split(/\r\n|\r|\n/)) {
      if (part && !needles.has(part)) needles.set(part, tag);
    }
  }
  if (needles.size === 0 || !value) return value;
  const spans: Array<{ start: number; end: number; tag: string }> = [];
  for (const [needle, tag] of needles) {
    for (let pos = 0; (pos = value.indexOf(needle, pos)) !== -1; pos += 1) {
      spans.push({ start: pos, end: pos + needle.length, tag });
    }
  }
  if (spans.length === 0) return value;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number; tag: string; maxLen: number }> = [];
  for (const span of spans) {
    const len = span.end - span.start;
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      if (span.end > last.end) last.end = span.end;
      if (len > last.maxLen) {
        last.tag = span.tag;
        last.maxLen = len;
      }
    } else {
      merged.push({ ...span, maxLen: len });
    }
  }
  let out = '';
  let cursor = 0;
  for (const span of merged) {
    out += value.slice(cursor, span.start) + span.tag;
    cursor = span.end;
  }
  return out + value.slice(cursor);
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
