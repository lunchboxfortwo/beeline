import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { type TurnTokenFigure } from './harness-turn-tokens.js';
import { maskCredentialResult } from './mask-credential-result.js';



/** Bound on the stderr tail kept for an exit-failure error message. */
export const STDERR_TAIL_MAX_CHARS = 2_000;


export function braceDelta(line: string): number {
  let delta = 0;
  for (const char of line) {
    if (char === '{') delta += 1;
    else if (char === '}') delta -= 1;
  }
  return delta;
}


/**
 * Harness stderr worth carrying into a failure reason.
 *
 * pi-acp 0.0.33 answers our ACP `notifications/initialized` with `-32601
 * Method not found` and dumps the whole notification to stderr on EVERY
 * session, then serves the session fine. Gluing that block onto every timeout
 * made each pi failure read as a handshake fault it never was, so a dumped
 * notification-handling block is dropped here and the client no longer sends
 * that notification to pi at all. Anything else the harness wrote is kept: a
 * real cause still belongs in the reason.
 */
export function meaningfulHarnessStderr(tail: string): string {
  const lines = tail.split(/\r?\n/);
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!/error handling notification/i.test(line)) {
      kept.push(line);
      continue;
    }
    const block = [line];
    let depth = braceDelta(line);
    // The dumped notification is either braced on the header line or on the
    // lines that follow it; consume the whole object either way.
    if (depth === 0 && lines[index + 1]?.trimStart().startsWith('{')) {
      index += 1;
      block.push(lines[index]!);
      depth = braceDelta(lines[index]!);
    }
    while (depth > 0 && index + 1 < lines.length) {
      index += 1;
      block.push(lines[index]!);
      depth += braceDelta(lines[index]!);
    }
    if (!/notifications\/initialized/.test(block.join('\n'))) kept.push(...block);
  }
  return kept.join('\n').trim();
}


/** One Room line: a multiline quota dump must keep its reset time through first-line distill. */
export function flattenHarnessCause(tail: string): string {
  return meaningfulHarnessStderr(tail).replace(/\s+/g, ' ').trim();
}


/** Preserve the remote JSON-RPC code for callers classifying a precise refusal. */
export class AcpRequestError extends Error {
  constructor(readonly code: number | undefined, message: string) {
    super(message);
  }
}


export class AcpRuntimeExitedError extends Error {
  override readonly cause = 'runtime_exited';
  constructor(detail: string) {
    super(`runtime_exited: ${detail}`);
    this.name = 'AcpRuntimeExitedError';
  }
}


export class AcpResourceLimitError extends Error {
  override readonly cause = 'resource_limit';
  constructor(memoryMaxBytes: number) {
    super(`resource_limit: ACP session likely hit its ${Math.floor(memoryMaxBytes / 1024 / 1024)} MiB memory limit (exit 137 or signal 9)`);
    this.name = 'AcpResourceLimitError';
  }
}


export function killChildProcessGroup(
  child: Pick<ChildProcessWithoutNullStreams, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    // The harness may have exited between the liveness check and the signal.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}


export interface McpServerWire {
  name: string;
  command: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
}


export interface SessionUpdate {
  sessionId: string;
  update: Record<string, unknown>;
}


export interface ToolCallOrigin {
  kind: 'subagent';
  label?: string;
  sessionId?: string;
}

export interface ToolCallEntry {
  id?: string;
  sessionId?: string;
  origin?: ToolCallOrigin;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  resultReceived?: boolean;
  rawInput?: unknown;
  content?: unknown;
  /** Some harnesses (grok) put a failed call's reason here and nowhere else. */
  rawOutput?: unknown;
  locations?: unknown;
}


export interface PromptResult {
  stopReason: string;
  updates: SessionUpdate[];
  /** Concatenated agent text from message chunks. */
  agentText: string;
  /** Provider text from a terminal model error in the harness's turn record. */
  providerError?: string;
  toolCalls: ToolCallEntry[];
  /** Present only when the harness result included a token figure. */
  tokenUsage?: TurnTokenFigure;
}


/** One `session/prompt` content block: text, or an inline image for a harness that advertises `promptCapabilities.image`. */
export type AcpPromptBlock =
  { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };


export interface SteerResult {
  runId: string;
  messageId: string;
}


export interface AcpPermissionOption {
  kind?: string;
  optionId?: string;
  name?: string;
}


/** One command/skill an ACP harness advertises via `available_commands_update`. */
export interface AcpAvailableCommand {
  name: string;
  description?: string;
  inputHint?: string;
}


/**
 * Defensively parse an `available_commands_update` payload. Malformed entries
 * are dropped, never thrown — a harness advertising junk must not break the
 * session-update pipeline that activity projection rides on.
 */
export function parseAvailableCommands(value: unknown): AcpAvailableCommand[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: AcpAvailableCommand[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const rawName = typeof record.name === 'string' ? record.name.trim().replace(/^\/+/, '') : '';
    if (!rawName || rawName.length > 80 || seen.has(rawName)) continue;
    seen.add(rawName);
    const description =
      typeof record.description === 'string' && record.description.trim()
        ? record.description.trim().slice(0, 300)
        : undefined;
    const input = record.input as { hint?: unknown } | undefined;
    const hintRaw = input && typeof input.hint === 'string' ? input.hint : undefined;
    const inputHint = hintRaw && hintRaw.trim() ? hintRaw.trim().slice(0, 120) : undefined;
    result.push({
      name: rawName,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    });
    if (result.length >= 200) break;
  }
  return result;
}


export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
    [key: string]: unknown;
  };
  options?: AcpPermissionOption[];
  [key: string]: unknown;
}


export type AcpPermissionDecision = 'allow' | 'reject';

export type AcpPermissionHandler = (
  request: AcpPermissionRequest,
) => Promise<AcpPermissionDecision>;

/** A fail-closed list of host-owned permission requests for restricted sessions. */
export type AcpPermissionAllowlist = (request: AcpPermissionRequest) => boolean;


/** Delivers the current assistant message after each text chunk. */
export type AcpTextChunkHandler = (currentRun: string) => void;


export type AcpStreamSnapshot = {
  /** The one currently accumulating durable answer run. */
  messageText: string;
  /** The latest replace-in-place reasoning/progress line. */
  thoughtText?: string;
};


/** Invoked on every ACP update so a tool boundary can move progress out of message. */
export type AcpStreamHandler = (snapshot?: AcpStreamSnapshot) => void;


/**
 * True when an `agent_message_chunk` is pi-acp's own relay of a Pi extension's
 * `ctx.ui.notify()` call (tagged `_meta.piAcp.notify`), not model output. Pi's
 * bundled MCP extension calls `notify()` with "MCP servers need attention:
 * …\nRun /mcp to fix." whenever a mounted server (CodeGraph among them) is
 * `failed` or `needs-auth` at session start, and pi-acp has no ACP vocabulary
 * for an extension-level notice other than `agent_message_chunk` — so without
 * this check that infrastructure text is indistinguishable from the model's
 * own words and can stand in as the agent's entire reply when it is the only
 * chunk the turn produced.
 */
export function isHarnessNotifyChunk(update: Record<string, unknown>): boolean {
  const meta = update._meta as Record<string, unknown> | undefined;
  const piAcp = meta?.piAcp as Record<string, unknown> | undefined;
  return Boolean(piAcp?.notify);
}


/** Extract the text delta of an `agent_message_chunk` update, harness-agnostic. */
export function agentMessageChunkText(update: Record<string, unknown>): string {
  if (update.sessionUpdate !== 'agent_message_chunk') return '';
  if (isHarnessNotifyChunk(update)) return '';
  const content = update.content as { type?: string; text?: string } | undefined;
  if (content?.type === 'text') return content.text ?? '';
  if (typeof update.content === 'string') return update.content;
  return '';
}


/**
 * A delta that binds to the word right before it, so it can only be a
 * continuation of the same sentence and never the start of a fresh thought:
 * an elided-word apostrophe ("I" + "'ll"), a hyphen, closing or sentence
 * punctuation, or its own leading whitespace (which already separates the two
 * runs on its own).
 *
 * This is the stream-head defect that made a corner's first message render as
 * `'ll take a look at the README first.` — a non-text update landing between
 * the model's first token and its second one earned a synthetic paragraph
 * break mid-word, and the growing draft then presented the one-character head
 * (`I`) as if it were a complete thought.
 */
export const CHUNK_CONTINUES_PREVIOUS_WORD = /^[\s'\u2018\u2019\u02bc.,!?;:%)\]}-]/;


/**
 * Whether `delta` continues the word `current` stops on, so the non-text
 * update between them was interleaved metadata rather than a message
 * boundary. Only `CHUNK_CONTINUES_PREVIOUS_WORD` qualifies — a head that
 * binds backwards and cannot open a message. A letter or digit head does
 * not; see UNRESOLVED PROTOCOL AMBIGUITY below before widening this.
 *
 * ── UNRESOLVED PROTOCOL AMBIGUITY: a word-character resume ────────────────
 *
 * When a run stops part-way through a word and the next delta opens with a
 * letter or a digit, the two readings are indistinguishable, in either case:
 *
 *     "Using Git"        + tool_call + "Hub works."        → one name, split
 *     "Checking Docker"  + tool_call + "Found it."         → two messages
 *     "The ans"          + tool_call + "wer is 42."        → one word, split
 *     "Checking package" + tool_call + "npm test passes."  → two messages
 *
 * Same text; from a harness that emits a bare `tool_call`, the same update
 * stream. Capitalization does not separate the first pair and lowercase does
 * not separate the second — `npm`, `ls` and `git` open messages exactly as
 * `Found` does. A single string-valued final message therefore has three
 * possible values at that seam, and all three were built and run end to end
 * on the branch that added this guard:
 *
 *   1. join with no separator — fuses two real messages ("DockerFound it.")
 *   2. end the run — the split word loses its head ("Hub works.")   ← chosen
 *   3. join across a paragraph break — keeps both, but promotes unpunctuated
 *      interim narration into the reply, changing the final-message contract
 *
 * Reading 2 is in force by decision, to hold that contract: interim
 * narration stays in the live draft and only the final post-tool message is
 * the reply. The cost is real and is asserted in `leaves a word-character
 * resume ambiguous instead of guessing at it` — a word split across such a
 * seam still loses its head, exactly as before this guard existed.
 *
 * Resolving it needs a structural signal, and the repository was searched
 * for one before settling on reading 2. There is none to be had today:
 *
 *   - Nothing in ACP groups message deltas. `toolCallId` is exactly the key
 *     message chunks lack, which is why `toolCallEntries` below is trivially
 *     correct and this function cannot be.
 *   - The only verbatim harness captures held here are
 *     `fixtures/grok-use-tool-permissions.ts` and
 *     `fixtures/claude-agent-acp-permissions.ts`, both `tool_call` and
 *     `session/request_permission` frames. Neither records a message chunk.
 *   - The `_meta` a real harness does send is tool identity (`x.ai/tool`) or
 *     per-turn identity (`goose.activeRunId`, read at
 *     `activeRunIdFromUpdate`). Neither is per-message. `messageId` exists in
 *     ACP only as a steer RPC's result, never on a stream update.
 *   - The `_meta.goose.created` stamp that appears in `acp.test.ts` is
 *     invented by a hand-written fake; no production code reads it.
 *   - PRODUCTION-CORPUS REPLAY does not cover this. Its fixture is sanitized
 *     relay events whose ACP payloads were replaced before commit.
 *
 * A harness message id or stop marker on `agent_message_chunk` would end the
 * ambiguity outright, since two deltas of one message would then be
 * identifiable as such. Settling whether any installed harness already sends
 * one means capturing raw `session/update` frames per harness — the old
 * `packages/scripts/capture-acp-permissions.mjs` (deleted; see git history) did
 * exactly that and is the shape of the job.
 *
 * Until then do not reach for the text. Capitalization was tried four ways —
 * the word's own case, a prefix allowlist, the fragment's length, whether
 * the word had already turned over — and lowercase once; each reading
 * resolved one pair above by corrupting the other.
 */
export function continuesPreviousWord(current: string, delta: string, afterTool = false): boolean {
  if (/\s$/.test(current)) return false;
  // A tool call ends a message when the text that resumes opens on a line
  // break: a word cannot continue across one, so the break is the model
  // starting its next text block. Claude's post-tool text can open with
  // `\n\n`, and joining it kept the pre-tool sentence at the top of the
  // reply. Other metadata keeps the old reading.
  if (afterTool && /^\r?\n/.test(delta)) return false;
  return CHUNK_CONTINUES_PREVIOUS_WORD.test(delta);
}


export const TOOL_UPDATE_TYPES = new Set(['tool_call', 'tool_call_update', 'tool_result']);


export const PI_ACP_HARNESS = /(^|[/\\])pi-acp(?:\.[a-z]+)?$/i;


/** Whether the configured harness label is pi's ACP adapter (`pi-acp`). */
export function isPiAcpHarness(agentLabel: string | undefined): boolean {
  return Boolean(agentLabel && PI_ACP_HARNESS.test(agentLabel));
}


/**
 * pi-acp 0.0.33 forwards the model's text deltas verbatim (`handlePiEvent` →
 * `text_delta` → `text: ame.delta`, no line-ending framing), so no
 * normalization is needed. This remains the named seam for the stream-delta
 * pipeline; the previous `withoutOneTrailingLineEnding` framing workaround
 * was deleted after that check — it ate authored line endings and glued
 * numbered-list items together.
 */
export function normalizeStreamDelta(text: string, _agentLabel?: string): string {
  return text;
}


/** Group streaming text into assistant-message runs separated by tool,
 * reasoning, or plan updates. Consecutive deltas are one message. A resuming
 * delta that binds to the prior word remains in that message too, since some
 * harnesses interleave metadata in the middle of a token.
 *
 * The split is decided when the next delta arrives, never when the non-text
 * update lands: a tool call used to close the run on sight, so a tool call
 * between a word's first and second token broke the word in two and the head
 * stopped being part of the final message. Whether the run ended is only
 * knowable from what resumes it. */
export function agentMessageRuns(updates: readonly SessionUpdate[], agentLabel?: string): string[] {
  return agentMessageRunSpans(updates, agentLabel).map((run) => run.text);
}


type AgentMessageRun = { text: string; at: number };

/** Fold public message deltas while retaining the same run breaks as final history. */
export class AgentMessageRunProjection {
  private current = '';
  private at = 0;
  private lastWasText = false;
  private toolSinceText = false;
  private readonly completed = new Map<string, AgentMessageRun>();
  private lastCompleted?: AgentMessageRun;

  constructor(private readonly agentLabel?: string) {}

  push({ update }: SessionUpdate, index: number): string | undefined {
    const delta = normalizeStreamDelta(agentMessageChunkText(update), this.agentLabel);
    if (!delta) {
      this.lastWasText = false;
      if (TOOL_UPDATE_TYPES.has(String(update.sessionUpdate))) this.toolSinceText = true;
      return;
    }
    if (!this.lastWasText && this.current && !continuesPreviousWord(this.current, delta, this.toolSinceText)) {
      if (!this.completed.has(this.current)) {
        this.lastCompleted = { text: this.current, at: this.at };
        this.completed.set(this.current, this.lastCompleted);
      }
      this.current = '';
    }
    if (!this.current) this.at = index;
    this.current += delta;
    this.lastWasText = true;
    this.toolSinceText = false;
    return this.completed.has(this.current) ? this.lastCompleted?.text : this.current;
  }

  spans(): AgentMessageRun[] {
    const runs = [...this.completed.values()];
    // A reconnecting harness can replay a completed run. Preserve the first
    // occurrence and keep repeated tokens within a single run intact.
    if (this.current && !this.completed.has(this.current)) runs.push({ text: this.current, at: this.at });
    return runs;
  }
}

/** Each message run with the index of the update that opened it. */
export function agentMessageRunSpans(
  updates: readonly SessionUpdate[],
  agentLabel?: string,
): AgentMessageRun[] {
  const projection = new AgentMessageRunProjection(agentLabel);
  for (const [index, update] of updates.entries()) projection.push(update, index);
  return projection.spans();
}


/**
 * Harness retry/backoff narration (pi flaking mid-turn is the live case:
 * `Retrying (attempt 1/3, waiting 2s)...Retrying...Retry finished, resuming.`)
 * arrives as ordinary `agent_message_chunk` text, so structurally it is
 * indistinguishable from prose. Classification is therefore by CONTENT, and
 * deliberately narrow: a message counts as pure narration only when, after
 * removing recognized retry-narration fragments, nothing but separators
 * remains. A genuine answer that merely mentions retries keeps most of its
 * words and never classifies as narration.
 */
export const RETRY_NARRATION_FRAGMENTS: RegExp[] = [
  // `Retrying (attempt 2/3, waiting 4s)` — the pi/ox-alpha shape.
  /retrying\s*\((?:attempt|try)\s*\d+\s*\/\s*\d+(?:,\s*(?:waiting|backoff)\s*\d+(?:\.\d+)?s)?\)/gi,
  // A bare `(attempt 2/3...)` or `[attempt 2/3]` qualifier on its own.
  /[([](?:attempt|try)\s*\d+\s*\/\s*\d+(?:,\s*(?:waiting|backoff)\s*\d+(?:\.\d+)?s)?[))]\s*/gi,
  // Standalone narration words with their optional trailing ellipsis.
  /retrying\s*\.{0,3}/gi,
  /retried\s*\.{0,3}/gi,
  /retry\s+finished,?\s*/gi,
  /retry\s+failed,?\s*/gi,
  /resuming\.?/gi,
  /waiting\s+\d+(?:\.\d+)?s/gi,
];


/** True only when the WHOLE text is harness retry/backoff narration. Empty
 *  text is not narration (callers treat emptiness separately), and any message
 *  with a single word of its own content left over is genuine prose. */
export function isPureRetryNarration(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  let rest = trimmed;
  for (const fragment of RETRY_NARRATION_FRAGMENTS) {
    rest = rest.replace(fragment, '');
  }
  return !/[\w]/.test(rest);
}


/** Only the LAST assistant-message run is the turn's durable final output;
 *  earlier runs are progress narration around tool work and never join it
 *  (a corner may record those runs independently as durable output activity).
 *  Retry/backoff narration can never be the answer either: classify that last
 *  run and return empty when it is pure narration, so a flaked turn selects
 *  nothing (background work settles quietly; an unanswered request stays owed) while
 *  genuine prose — including prose that merely mentions retries — is kept.
 *  Never scan backwards past the last run: an earlier pre-tool progress
 *  sentence is not the answer just because the turn later degraded into
 *  retry narration. */
export function finalAgentMessageText(
  updates: readonly SessionUpdate[],
  agentLabel?: string,
): string {
  const runs = agentMessageRunSpans(updates, agentLabel);
  return runs[finalMessageRunIndex(updates, runs)]?.text ?? '';
}


function finalMessageRunIndex(
  updates: readonly SessionUpdate[],
  runs: readonly { text: string }[],
  calls?: readonly { at: number }[],
): number {
  const final = finalRunIndex(runs);
  const last = runs[final]?.text;
  if (!last || isPureRetryNarration(last)) return -1;
  // A prompt can end after tools without ever producing closing prose. Its
  // earlier progress sentence is not an answer. Use the last text delta so
  // metadata interleaved inside a word and late results for an older tool do
  // not discard a real closing message.
  const lastText = updates.reduce((last, {update}, index) => agentMessageChunkText(update).trim() ? index : last, -1);
  const openings = calls ?? projectToolCalls(updates, () => undefined);
  return openings.some(({ at }) => at > lastText) ? -1 : final;
}


/** The last run with any text in it: a whitespace-only run is not an answer. */
function finalRunIndex(runs: readonly { text: string }[]): number {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    if (runs[index]!.text.trim()) return index;
  }
  return -1;
}


/** One step of a turn, in stream order: an earlier text run or a tool call. */
export type AgentTurnStep =
  | { kind: 'note'; text: string }
  | { kind: 'tool'; call: ToolCallEntry };


function normalizePlanEntries(update: Record<string, unknown>): Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }> {
  const raw = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.items)
      ? update.items
      : [];
  const items: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }> = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const step =
      (typeof rec.content === 'string' && rec.content.trim()) ||
      (typeof rec.step === 'string' && rec.step.trim()) ||
      (typeof rec.title === 'string' && rec.title.trim()) ||
      '';
    if (!step) continue;
    const rawStatus = typeof rec.status === 'string' ? rec.status.toLowerCase() : '';
    const status: 'pending' | 'in_progress' | 'completed' =
      rawStatus === 'completed' || rawStatus === 'done'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'working'
          ? 'in_progress'
          : 'pending';
    items.push({ step, status });
  }
  return items;
}

function planSpans(updates: readonly SessionUpdate[]): { at: number; call: ToolCallEntry }[] {
  let latest: { at: number; call: ToolCallEntry } | undefined;
  for (const [index, { update }] of updates.entries()) {
    if (update.sessionUpdate !== 'plan') continue;
    const items = normalizePlanEntries(update);
    if (!items.length) continue;
    const objective =
      typeof update.objective === 'string' && update.objective.trim()
        ? update.objective.trim()
        : undefined;
    const call: ToolCallEntry = {
      id: 'acp-plan',
      name: 'plan',
      title: 'Updated plan',
      kind: 'plan',
      status: 'completed',
      rawInput: { ...(objective ? { objective } : {}), items },
    };
    if (latest) latest.call = call;
    else latest = { at: index, call };
  }
  return latest ? [latest] : [];
}

/**
 * Everything a turn did besides its reply, in the order it happened: every
 * text run except the final one (`finalAgentMessageText`) as a note, and
 * every tool call (plus any ACP plan update). A Room posts the final run as
 * the reply and these as the reply's steps, so text written before a tool call
 * is kept without leading the answer. Retry narration is harness noise, not
 * the agent's text, and is dropped.
 */
export function agentTurnSteps(
  updates: readonly SessionUpdate[],
  agentLabel?: string,
): AgentTurnStep[] {
  const runs = agentMessageRunSpans(updates, agentLabel);
  const calls = toolCallSpans(updates);
  const plans = planSpans(updates);
  const final = finalMessageRunIndex(updates, runs, calls);
  const steps: { at: number; step: AgentTurnStep }[] = runs.flatMap((run, index) =>
    index === final || !run.text.trim() || isPureRetryNarration(run.text)
      ? []
      : [{ at: run.at, step: { kind: 'note' as const, text: run.text.trim() } }],
  );
  for (const { at, call } of calls) steps.push({ at, step: { kind: 'tool', call } });
  for (const { at, call } of plans) steps.push({ at, step: { kind: 'tool', call } });
  return steps.sort((left, right) => left.at - right.at).map(({ step }) => step);
}


function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractSubagentOrigin(
  sessionId: string | undefined,
  update: Record<string, unknown>,
  rootSessionId: string | undefined,
): ToolCallOrigin | undefined {
  const meta = asPlainObject(update._meta);
  const metaSubagent = asPlainObject(meta?.subagent) ?? asPlainObject(meta?.origin);
  const directOrigin = asPlainObject(update.origin) ?? asPlainObject(update.subagent);
  const subagentSession =
    (typeof metaSubagent?.sessionId === 'string' && metaSubagent.sessionId.trim()) ||
    (typeof directOrigin?.sessionId === 'string' && directOrigin.sessionId.trim()) ||
    (typeof update.subagentSessionId === 'string' && update.subagentSessionId.trim()) ||
    (sessionId && rootSessionId && sessionId !== rootSessionId ? sessionId : undefined);
  const rawLabel =
    (typeof metaSubagent?.label === 'string' && metaSubagent.label.trim()) ||
    (typeof metaSubagent?.role === 'string' && metaSubagent.role.trim()) ||
    (typeof metaSubagent?.name === 'string' && metaSubagent.name.trim()) ||
    (typeof directOrigin?.label === 'string' && directOrigin.label.trim()) ||
    (typeof directOrigin?.role === 'string' && directOrigin.role.trim()) ||
    (typeof directOrigin?.name === 'string' && directOrigin.name.trim()) ||
    (typeof update.subagent === 'string' && update.subagent.trim()) ||
    (typeof update.subagentRole === 'string' && update.subagentRole.trim()) ||
    (typeof update.agentName === 'string' && update.agentName.trim()) ||
    undefined;
  const hasParent =
    (typeof update.parentToolCallId === 'string' && update.parentToolCallId.trim().length > 0) ||
    (typeof meta?.parentToolCallId === 'string' && meta.parentToolCallId.trim().length > 0) ||
    (typeof update.parentSessionId === 'string' && update.parentSessionId.trim().length > 0) ||
    (typeof meta?.parentSessionId === 'string' && meta.parentSessionId.trim().length > 0);
  if (!subagentSession && !rawLabel && !hasParent && metaSubagent?.kind !== 'subagent' && directOrigin?.kind !== 'subagent') {
    return undefined;
  }
  return {
    kind: 'subagent',
    ...(rawLabel ? { label: rawLabel.slice(0, 80) } : {}),
    ...(subagentSession ? { sessionId: subagentSession.slice(0, 128) } : {}),
  };
}

function mergePartialRecord(previous: unknown, next: unknown): unknown {
  if (next === undefined || next === null) return previous;
  const prevObj = asPlainObject(previous);
  const nextObj = asPlainObject(next);
  if (prevObj && nextObj) {
    if (Object.keys(nextObj).length === 0) return previous;
    const merged: Record<string, unknown> = { ...prevObj };
    for (const [k, v] of Object.entries(nextObj)) {
      if (v === undefined || v === null) continue;
      if (k === '_meta' && asPlainObject(prevObj._meta) && asPlainObject(v)) {
        merged._meta = { ...asPlainObject(prevObj._meta), ...asPlainObject(v) };
      } else {
        merged[k] = v;
      }
    }
    return merged;
  }
  if (typeof next === 'string' && next.length === 0 && previous !== undefined) return previous;
  return next;
}

function mergeToolContent(previous: unknown, next: unknown): unknown {
  if (next === undefined || next === null) return previous;
  if (Array.isArray(next)) {
    if (next.length === 0 && previous !== undefined) return previous;
    // Idempotent on repeated snapshots and preserves fuller latest snapshot.
    return next;
  }
  if (typeof next === 'string' && next.length === 0 && previous !== undefined) return previous;
  return mergePartialRecord(previous, next);
}

function locationKey(entry: unknown): string {
  if (typeof entry === 'string') return `s:${entry}`;
  const rec = asPlainObject(entry);
  if (!rec) return `j:${JSON.stringify(entry)}`;
  const path = typeof rec.path === 'string' ? rec.path : typeof rec.uri === 'string' ? rec.uri : '';
  const line = typeof rec.line === 'number' ? rec.line : typeof rec.startLine === 'number' ? rec.startLine : '';
  const endLine = typeof rec.endLine === 'number' ? rec.endLine : '';
  return `o:${path}:${line}:${endLine}`;
}

function mergeToolLocations(previous: unknown, next: unknown): unknown {
  if (next === undefined || next === null) return previous;
  if (!Array.isArray(next)) return next;
  if (next.length === 0) return previous;
  if (!Array.isArray(previous) || previous.length === 0) return next;
  const merged = new Map<string, unknown>();
  for (const item of previous) merged.set(locationKey(item), item);
  for (const item of next) merged.set(locationKey(item), item);
  return [...merged.values()];
}

class ToolCallProjection<T> {
  private readonly calls = new Map<string, { at: number; call: T }>();
  private readonly activeAnonymousBySession = new Map<string, string>();
  private anonymous = 0;

  constructor(private readonly rootSessionId: string | undefined) {}

  push(
    { sessionId, update }: SessionUpdate,
    at: number,
    merge: (id: string, update: SessionUpdate['update'], previous: T | undefined,
      meta: { sessionId: string; origin?: ToolCallOrigin }) => T,
  ): T | undefined {
    const event = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (!TOOL_UPDATE_TYPES.has(event)) return;
    const origin = extractSubagentOrigin(sessionId, update, this.rootSessionId);
    const scopeSession = origin?.sessionId ?? sessionId ?? '';
    const id = typeof update.toolCallId === 'string' && update.toolCallId.trim() ? update.toolCallId : undefined;
    if (id) this.activeAnonymousBySession.delete(scopeSession);
    if (!id && (event === 'tool_call' || !this.activeAnonymousBySession.has(scopeSession))) {
      this.activeAnonymousBySession.set(scopeSession, `anonymous-${this.anonymous++}`);
    }
    const callId = id ?? this.activeAnonymousBySession.get(scopeSession)!;
    const key = scopeSession ? `${scopeSession}\0${callId}` : callId;
    const prior = this.calls.get(key);
    const call = merge(callId, update, prior?.call, { sessionId: scopeSession, origin });
    if (prior) prior.call = call;
    else this.calls.set(key, { at, call });
    if (!id && event === 'tool_result') this.activeAnonymousBySession.delete(scopeSession);
    return call;
  }

  spans(): { at: number; call: T }[] {
    return [...this.calls.values()];
  }
}

function projectToolCalls<T>(
  updates: readonly SessionUpdate[],
  merge: Parameters<ToolCallProjection<T>['push']>[2],
): { at: number; call: T }[] {
  const projection = new ToolCallProjection<T>(updates[0]?.sessionId);
  for (const [index, update] of updates.entries()) projection.push(update, index, merge);
  return projection.spans();
}

function mergeToolCall(
  id: string,
  update: SessionUpdate['update'],
  previous: ToolCallEntry | undefined,
  meta: { sessionId: string; origin?: ToolCallOrigin },
): ToolCallEntry {
  const nextRawInput = 'rawInput' in update ? mergePartialRecord(previous?.rawInput, update.rawInput) : previous?.rawInput;
  const nextContent = 'content' in update ? mergeToolContent(previous?.content, update.content) : previous?.content;
  const nextRawOutput = 'rawOutput' in update ? mergePartialRecord(previous?.rawOutput, update.rawOutput) : previous?.rawOutput;
  const nextLocations = 'locations' in update ? mergeToolLocations(previous?.locations, update.locations) : previous?.locations;
  const nextOrigin = meta.origin
    ? {
        kind: 'subagent' as const,
        ...(previous?.origin?.label ?? meta.origin.label
          ? { label: meta.origin.label ?? previous?.origin?.label }
          : {}),
        ...(previous?.origin?.sessionId ?? meta.origin.sessionId
          ? { sessionId: meta.origin.sessionId ?? previous?.origin?.sessionId }
          : {}),
      }
    : previous?.origin;
  return maskCredentialResult({
    ...previous,
    id,
    ...(nextOrigin && meta.sessionId ? { sessionId: meta.sessionId } : {}),
    ...(nextOrigin ? { origin: nextOrigin } : {}),
    ...(typeof update.name === 'string' && update.name.trim() ? { name: update.name } : {}),
    ...(typeof update.title === 'string' && update.title.trim() ? { title: update.title } : {}),
    ...(typeof update.kind === 'string' && update.kind.trim() ? { kind: update.kind } : {}),
    ...(typeof update.status === 'string' && update.status.trim() ? { status: update.status } : {}),
    ...(update.sessionUpdate === 'tool_result' ? { resultReceived: true } : {}),
    ...(nextRawInput !== undefined ? { rawInput: nextRawInput } : {}),
    ...(nextContent !== undefined ? { content: nextContent } : {}),
    ...(nextRawOutput !== undefined ? { rawOutput: nextRawOutput } : {}),
    ...(nextLocations !== undefined ? { locations: nextLocations } : {}),
  });
}

function toolCallSpans(updates: readonly SessionUpdate[]): { at: number; call: ToolCallEntry }[] {
  return projectToolCalls(updates, mergeToolCall);
}

/** Fold each prompt update once and keep the same call identities as final history. */
export class PromptToolCalls {
  private readonly projection: ToolCallProjection<ToolCallEntry>;

  constructor(sessionId: string) {
    this.projection = new ToolCallProjection(sessionId);
  }

  push(event: SessionUpdate, index: number): { event: SessionUpdate; call?: ToolCallEntry } {
    const call = this.projection.push(event, index, (id, update, previous, meta) => {
      const safe = maskCredentialResult(update, { ...previous, ...update });
      event = { ...event, update: safe };
      return mergeToolCall(id, safe, previous, meta);
    });
    return { event, call };
  }

  entries(): ToolCallEntry[] {
    return this.projection.spans().map(({ call }) => call);
  }
}


export function toolCallEntries(updates: readonly SessionUpdate[]): ToolCallEntry[] {
  return toolCallSpans(updates).map(({ call }) => call);
}


export function updateText(update: Record<string, unknown>): string {
  const content = update.content as { type?: string; text?: string } | string | undefined;
  if (typeof content === 'string') return content;
  return content?.type === 'text' ? (content.text ?? '') : '';
}


export const THOUGHT_UPDATE_TYPES = new Set([
  'agent_thought_chunk',
  'agent_thought',
  'reasoning',
  'reasoning_chunk',
  'thinking',
  'thinking_chunk',
  'analysis',
  'analysis_chunk',
  'progress',
  'progress_update',
]);


/** Derive the three-lane live view from the exact ordered ACP update stream. */
export function agentStreamSnapshot(
  updates: readonly SessionUpdate[],
  agentLabel?: string,
): AcpStreamSnapshot {
  const completedMessages: string[] = [];
  let messageText = '';
  let lastWasMessage = false;
  let thoughtText = '';
  let thoughtRunOpen = false;
  let toolSinceMessage = false;
  for (const { update } of updates) {
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (kind === 'agent_message_chunk') {
      const delta = normalizeStreamDelta(agentMessageChunkText(update), agentLabel);
      if (!delta) continue;
      if (
        !lastWasMessage &&
        messageText &&
        !continuesPreviousWord(messageText, delta, toolSinceMessage)
      ) {
        if (!completedMessages.includes(messageText)) completedMessages.push(messageText);
        messageText = '';
      }
      messageText += delta;
      lastWasMessage = true;
      thoughtRunOpen = false;
      toolSinceMessage = false;
      continue;
    }
    if (TOOL_UPDATE_TYPES.has(kind)) toolSinceMessage = true;
    if (lastWasMessage && messageText) {
      if (!completedMessages.includes(messageText)) completedMessages.push(messageText);
      messageText = '';
    }
    lastWasMessage = false;
    if (THOUGHT_UPDATE_TYPES.has(kind)) {
      const delta = normalizeStreamDelta(updateText(update), agentLabel);
      if (!delta) continue;
      if (!thoughtRunOpen) thoughtText = '';
      thoughtText += delta;
      thoughtRunOpen = true;
    } else {
      thoughtRunOpen = false;
    }
  }
  return {
    messageText,
    ...(thoughtText || completedMessages.length
      ? { thoughtText: thoughtText || completedMessages.at(-1)! }
      : {}),
  };
}
