/**
 * Pi's native record of a turn, read after the ACP prompt settles.
 *
 * pi-acp can return `end_turn` even when Pi recorded a provider error, and
 * uses the same ACP text channel for assistant deltas and retry notices.
 * The native transcript records roles and stop reasons in
 * `$PI_CODING_AGENT_DIR/sessions/<cwd>/<ts>_<sessionId>.jsonl`. pi-acp indexes
 * it at `$HOME/.pi/pi-acp/session-map.json` in the Room's isolated agent home.
 */
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export type PiTurnRecord =
  /** pi recorded a provider/model error for this turn. */
  | { kind: 'error'; reason: string; text?: string; status?: number }
  /** Pi recorded no closing assistant text. */
  | { kind: 'empty'; stopReason: string }
  /** Pi recorded closing assistant text. */
  | { kind: 'answer'; text: string }
  /** pi recorded the prompt but no assistant message at all. */
  | { kind: 'missing' };

interface PiRecordedMessage {
  role?: unknown;
  content?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
  timestamp?: unknown;
}

export function isPiRetryNotice(text: string): boolean {
  return /^(?:Retrying(?: \(attempt \d+\/\d+, waiting \d+s\))?\.\.\.|Retry finished, resuming\.)\s*$/.test(text);
}

const DELIVERY_CONTEXT_HEADING = 'New messages here since your last turn, oldest first:';

/** Remove a verbatim prompt or a copied excerpt of its rendered chat history. */
export function stripPiPromptEcho(output: string, prompt: string): string {
  if (!output) return '';
  const delivery = prompt.replace(/\r\n/g, '\n').trim();
  const reply = output.replace(/\r\n/g, '\n');
  const withoutPrompt = delivery.includes('\n') ? reply.replaceAll(delivery, '') : reply;
  const contextStart = delivery.indexOf(`${DELIVERY_CONTEXT_HEADING}\n`);
  if (contextStart === -1 || !withoutPrompt.includes(DELIVERY_CONTEXT_HEADING)) return withoutPrompt.trim();

  const context = delivery.slice(contextStart).split('\n').filter(line => line.trim());
  if (!context[1]?.startsWith('[message id: ')) return withoutPrompt.trim();
  const lines = withoutPrompt.split('\n');
  const clean: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (lines[index] === DELIVERY_CONTEXT_HEADING) {
      let matched = 1;
      let end = index;
      for (let next = index + 1; next < lines.length; next++) {
        if (!lines[next]!.trim()) continue;
        if (lines[next] !== context[matched]) break;
        matched++;
        end = next;
      }
      if (end > index) {
        index = end;
        continue;
      }
    }
    clean.push(lines[index]!);
  }
  return clean.join('\n').trim();
}

/**
 * Pi records provider refusals with a colon or space between the HTTP status
 * and the body. Keep the status separate from the diagnostic detail.
 */
export function summarizeProviderError(errorMessage: string): { reason: string; text?: string; status?: number } {
  const trimmed = errorMessage.trim();
  const statusMatch = /^([45]\d{2})(?::\s*|\s+|$)([\s\S]*)$/.exec(trimmed);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  let body = statusMatch ? statusMatch[2]!.trim() : trimmed;
  if (body.startsWith('{')) {
    try {
      const parsed = JSON.parse(body) as {
        message?: unknown;
        error?: { message?: unknown; type?: unknown; code?: unknown } | string;
        type?: unknown;
        code?: unknown;
      };
      const nested = typeof parsed.error === 'object' ? parsed.error : undefined;
      const message =
        typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : typeof nested?.message === 'string'
              ? nested.message
              : undefined;
      const code = [nested?.code, parsed.code, nested?.type, parsed.type]
        .find(value => typeof value === 'string' && /^[a-z][\w.-]{0,79}$/i.test(value));
      body = message || (typeof code === 'string' ? code : '');
    } catch {
      /* not JSON; keep the text */
    }
  }
  const text = body.trim();
  const firstLine = text.split(/\r?\n/, 1)[0];
  const reason = `provider error${status === undefined ? '' : ` ${status}`}${
    firstLine ? `: ${firstLine.trim()}` : ''
  }`;
  return { reason, ...(text ? { text } : {}), ...(status === undefined ? {} : { status }) };
}

/**
 * The pi session file for one ACP session id, by pi-acp's own map or by pi's
 * session layout. Exported because the turn's real token usage lives in the
 * same file the turn's outcome does.
 */
export async function piSessionFilePath(
  agentEnv: Record<string, string>,
  sessionId: string,
): Promise<string | undefined> {
  const piDir = agentEnv.PI_CODING_AGENT_DIR;
  if (!piDir || !sessionId) return undefined;
  return (
    (agentEnv.HOME ? await sessionFileFromMap(agentEnv.HOME, sessionId) : undefined) ??
    (await sessionFileFromLayout(piDir, sessionId))
  );
}

async function sessionFileFromMap(home: string, sessionId: string): Promise<string | undefined> {
  try {
    const raw = await readFile(resolve(home, '.pi', 'pi-acp', 'session-map.json'), 'utf8');
    const map = JSON.parse(raw) as { sessions?: Record<string, { sessionFile?: unknown }> };
    const file = map.sessions?.[sessionId]?.sessionFile;
    return typeof file === 'string' && file ? file : undefined;
  } catch {
    return undefined;
  }
}

async function sessionFileFromLayout(
  piDir: string,
  sessionId: string,
): Promise<string | undefined> {
  const sessionsRoot = resolve(piDir, 'sessions');
  const suffix = `_${sessionId}.jsonl`;
  let projects: string[];
  try {
    projects = await readdir(sessionsRoot);
  } catch {
    return undefined;
  }
  for (const project of projects) {
    const dir = resolve(sessionsRoot, project);
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    const match = files.find((file) => file.endsWith(suffix));
    if (match) return resolve(dir, match);
  }
  return undefined;
}

function messageText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) =>
      block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '')
        : '',
    )
    .join('')
    .trim();
}

/**
 * The record of the latest turn in a pi session, or undefined when this env
 * has no pi home or pi left no readable session file.
 */
export async function readPiTurnRecord(input: {
  agentEnv: Record<string, string>;
  sessionId: string;
  /** Ignore a previous turn if the current prompt did not reach Pi's session log. */
  startedAt?: number;
}): Promise<PiTurnRecord | undefined> {
  const file = await piSessionFilePath(input.agentEnv, input.sessionId);
  if (!file) return undefined;
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return undefined;
  }
  let sawUser = false;
  let last: PiRecordedMessage | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: { type?: unknown; message?: PiRecordedMessage };
    try {
      entry = JSON.parse(line) as { type?: unknown; message?: PiRecordedMessage };
    } catch {
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    if (entry.message.role === 'user') {
      sawUser = true;
      last = undefined;
    } else if (entry.message.role === 'assistant') {
      last = entry.message;
    }
  }
  if (!sawUser && !last) return undefined;
  if (!last) return { kind: 'missing' };
  if (input.startedAt !== undefined &&
    (typeof last.timestamp !== 'number' || last.timestamp < input.startedAt)) return undefined;
  if (last.stopReason === 'error') {
    return {
      kind: 'error',
      ...summarizeProviderError(typeof last.errorMessage === 'string' ? last.errorMessage : ''),
    };
  }
  const text = messageText(last.content);
  if (text && last.stopReason !== 'toolUse' && last.stopReason !== 'aborted') return { kind: 'answer', text };
  return {
    kind: 'empty',
    stopReason: typeof last.stopReason === 'string' ? last.stopReason : 'unknown',
  };
}
