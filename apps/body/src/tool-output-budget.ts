import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENT_TOOL_OUTPUT_CAP_BYTES } from '@beeline/api-contract/daemon';

export const TOOL_OUTPUT_CAP_BYTES = AGENT_TOOL_OUTPUT_CAP_BYTES;

export const textToolResult = (text: string) => ({ content: [{ type: 'text' as const, text }] });

/** A checkout location with an independently bounded diagnostic. */
export class CheckoutPreparationError extends Error {}

/** Leave room for the rest of the result, including the MCP envelope. */
export function compactPreparationText(value: unknown, limit = 3_072): string {
  const text = value instanceof Error ? value.message : String(value);
  // A UTF-16 code unit can take up to seven bytes after both MCP JSON encodings.
  return value instanceof CheckoutPreparationError || text.length <= limit ? text : text.slice(0, limit) + '… [truncated]';
}

/** One model-facing MCP result. Save the original before replacing its body. */
export async function boundToolResult<T>(result: T, root = process.env.BEELINE_ATTACH_SCRATCH_ROOT ?? homedir()) {
  // Images and audio have their own model accounting. Preserve them rather
  // than turning a screenshot into an unreadable fragment of base64.
  const { content, isError } = (result ?? {}) as { content?: { type: string; text?: string }[]; isError?: boolean };
  const blocks = Array.isArray(content) ? content : [];
  const media = blocks.filter(block => block?.type === 'image' || block?.type === 'audio');
  const original = Buffer.from(JSON.stringify(result));
  const textBytes = media.length
    ? Buffer.from(JSON.stringify({ ...result, content: blocks.filter(block => !media.includes(block)) }))
    : original;
  if (textBytes.byteLength <= TOOL_OUTPUT_CAP_BYTES) return result;
  const directory = join(root, 'tool-output');
  const path = join(directory, `${randomUUID()}.json`);
  let recovery: string;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(path, original, { mode: 0o600, flag: 'wx' });
    recovery = `Full result saved at ${JSON.stringify(path)}. Read it in bounded byte ranges with native file tools or shell (dd if=PATH bs=1 skip=OFFSET count=4096).`;
  } catch {
    recovery = 'The full result could not be saved. Repeat the call using provider pagination, a narrower query, or a smaller shell output range.';
  }
  const text = `[Tool result capped: original ${original.byteLength} UTF-8 bytes.] ${recovery}\nHEAD:\n${textBytes.subarray(0, 6_144).toString('utf8')}\n[... omitted ...]\nTAIL:\n${textBytes.subarray(-6_144).toString('utf8')}`;
  return { content: [{ type: 'text', text }, ...media], _meta: { originalOutputBytes: original.byteLength },
    ...(isError === true ? { isError } : {}) };
}

/** Correlated transport responses only; never rewrite protocol or schema messages. */
export async function boundToolResponse(message: Record<string, unknown>): Promise<string> {
  const { result } = message;
  if (result && typeof result === 'object' && 'content' in result)
    message = { ...message, result: await boundToolResult(result) };
  return JSON.stringify(message);
}
