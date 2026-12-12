import { OWNED_MODEL_KEEPALIVE, OwnedModelProviderError, OwnedModelStream, upstreamGenerationId } from './owned-model-stream.js';
import { imageInput, prepareImageInput, withoutImageData } from './free-agent-image-input.js';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEFAULT_FREE_AGENT_LIMITS, FREE_AGENT_BUDGET_MESSAGE, freeAgentTokenCapAt, type FreeAgentLimits } from './free-agent-limits.js';
import type { SqlDatabase } from './database.js';
import { recordFreeAgentEvent, type FreeAgentConfig } from './free-agents.js';
import { FreeAgentPromptCache, promptTextBytes } from './free-agent-prompt-budget.js';
import { OwnedModelAttempts, OwnedModelUnknownPayload, type OwnedModelAttemptReceipt, type OwnedModelEvidence, type OwnedModelReservation } from './owned-model-attempt.js';
import { OwnedModelCredentials, type AuthenticatedOwnedModel } from './owned-model-credential.js';
import { OwnedModelRefusal } from './owned-model-errors.js';
import { CommandRefusalError } from './command-refusal.js';
import { failAgentTurn } from './agent-turn-end.js';
import type { CommandRow } from './agent-command.js';
import { captureServerError } from './sentry.js';
import { AllowanceRefusal as OwnedModelAllowanceRefusal, DEFAULT_OUTPUT_RESERVATION, reserveAllowance, reserveAllowanceInTransaction, settleAllowance } from './free-agent-accounting.js';
export { reserveAllowance } from './free-agent-accounting.js';

const promptCache = new FreeAgentPromptCache();

/**
 * The only model access a free agent's Machine has: an OpenAI-compatible
 * `chat/completions` endpoint authenticated by the agent's revocable model
 * token. The server pins the model, adds the OpenRouter key and charges the
 * owner's daily allowance (and a lifetime one, when configured), including
 * weighted cached reads. A live turn and shared dollar budget are required.
 */
export interface FreeAgentModelProxyOptions {
  database: SqlDatabase;
  config: Pick<FreeAgentConfig, 'model' | 'dailyTokenCap' | 'firstDayTokenCap' | 'lifetimeTokenCap' | 'limits'>;
  upstreamKey: string;
  upstreamBaseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

interface Usage {
  cost?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

/**
 * Request fields a Machine may set. Everything else is dropped, so it cannot
 * name fallback models (`models`), pick providers or plugins, or ask for
 * several replies (`n`) on the server's key.
 */
const FORWARDED_FIELDS = [
  'messages',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'stream',
  'temperature',
  'top_p',
  'stop',
  'seed',
  'frequency_penalty',
  'presence_penalty',
  'response_format',
  'reasoning',
  'reasoning_effort',
] as const;

/** The caller's request reduced to the fields a Machine may set. */
export function forwardedFields(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(FORWARDED_FIELDS.filter((key) => key in body).map((key) => [key, body[key]]));
}

/** Tokens one response charges against the allowance. */
export function chargedTokens(usage: Usage | undefined, weight = 0.25): number {
  if (!usage) return 0;
  const prompt = Math.max(0, Number(usage.prompt_tokens) || 0);
  const cached = Math.min(prompt, Math.max(0, Number(usage.prompt_tokens_details?.cached_tokens) || 0));
  const completion = Math.max(0, Number(usage.completion_tokens) || 0);
  return prompt - cached + completion + Math.ceil(cached * weight);
}

export function allowanceMessage(
  kind: 'daily' | 'lifetime',
  config: Pick<FreeAgentConfig, 'dailyTokenCap' | 'lifetimeTokenCap'>,
  used?: number,
): string {
  const tokens = (value: number) =>
    value >= 1_000_000 ? `${value / 1_000_000}M` : `${Math.round(value / 1000)}K`;
  const cap = kind === 'daily' ? config.dailyTokenCap : config.lifetimeTokenCap;
  if (used !== undefined && used < cap) return `This request is too large for my remaining free allowance (${tokens(used)} of ${tokens(cap)} tokens used). I have to pause ${kind === 'daily' ? 'until it resets at midnight UTC' : 'until you connect your own agent from Members'}.`;
  return kind === 'daily'
    ? `I've used today's free allowance (${tokens(config.dailyTokenCap)} tokens), so I have to pause until it resets at midnight UTC. To keep going now, connect your own agent: open Members, tap Add agent, and follow the steps.`
    : `I've used all of my free allowance (${tokens(config.lifetimeTokenCap)} tokens in total), so I can't take on more work. To keep going, connect your own agent: open Members, tap Add agent, and follow the steps.`;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('model request too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

/** The one existing model transport leaf. Both adapters supply final bytes;
 * no caller authorization/identity header is ever forwarded upstream. */
function requestModelUpstream(options: FreeAgentModelProxyOptions, body: string, signal: AbortSignal): Promise<Response> {
  const upstreamBase = (options.upstreamBaseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  return (options.fetchImpl ?? fetch)(`${upstreamBase}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.upstreamKey}`, 'content-type': 'application/json',
      'x-title': 'Beeline free agent', 'http-referer': 'https://usebeeline.app',
    },
    body, signal,
  });
}

function modelPayload(body: Record<string, unknown>, model: string, maxOutput: number, openRouter: boolean): Record<string, unknown> {
  return {
    ...forwardedFields(body),
    ...(openRouter ? {} : { messages: (body.messages as unknown[]).map(message => {
      if (!message || typeof message !== 'object') return message;
      const { reasoning_content: _reasoning, ...rest } = message as Record<string, unknown>;
      return rest;
    }) }),
    model, max_tokens: maxOutput,
    ...(openRouter ? { usage: { include: true } } : {}),
    ...(body.stream === true ? { stream_options: { include_usage: true } } : {}),
  };
}

export async function freeAgentAllowance(
  database: Pick<SqlDatabase, 'query'>,
  ownerId: string,
  now: Date,
): Promise<{ today: number; lifetime: number }> {
  const row = (
    await database.query<{ today: string | number; lifetime: string | number }>(
      `SELECT COALESCE(SUM(tokens) FILTER (WHERE day=$2::date),0) today,
              COALESCE(SUM(tokens),0) lifetime
       FROM free_agent_usage WHERE owner_id=$1`,
      [ownerId, now.toISOString().slice(0, 10)],
    )
  ).rows[0];
  return { today: Number(row?.today ?? 0), lifetime: Number(row?.lifetime ?? 0) };
}

/**
 * Estimate model-facing text plus framing overhead. Count schemas and tool
 * selectors, but not repeated reasoning-fragment transport envelopes.
 * DeepSeek v4.1 flash measurements gave
 * 6.0 bytes/token for English and 4.9 for Arabic; dividing by 3 leaves margin.
 * This is an estimate, not a tokenizer guarantee for arbitrary input.
 */
export function promptTokenBound(body: Record<string, unknown>): number {
  return Math.ceil(promptTextBytes(withoutImageData(forwardedFields(body))) / 3) + 256 + imageInput(body, true);
}


/** Find the last `usage` object in an OpenAI-style SSE stream. */
export class StreamUsageReader {
  #buffer = '';
  usage: Usage | undefined;
  done = false;

  push(text: string): void {
    this.#buffer += text;
    let newline = this.#buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.startsWith('data:')) {
        const data = line.slice(5).trim();
        if (data === '[DONE]') this.done = true;
        if (data && data !== '[DONE]' && data.includes('"usage"')) {
          try {
            const parsed = JSON.parse(data) as { usage?: Usage };
            if (parsed.usage) this.usage = parsed.usage;
          } catch {
            // A partial or foreign line carries no usage.
          }
        }
      }
      newline = this.#buffer.indexOf('\n');
    }
  }
}

/**
 * Handle `POST /v1/free-agents/model/chat/completions`. Returns false when the
 * path is not this proxy's.
 */
export async function handleFreeAgentModelRequest(
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  options: FreeAgentModelProxyOptions,
): Promise<boolean> {
  if (!pathname.startsWith('/v1/free-agents/model/')) return false;
  if (request.method !== 'POST' || pathname !== '/v1/free-agents/model/chat/completions') {
    sendJson(response, 404, { error: { message: 'not found' } });
    return true;
  }
  const header = request.headers.authorization;
  const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  return handleOwnedFreeAgentModel(request, response, token, options);
}

interface ModelAgent { agent_id: string; owner_id: string; model: string | null }
interface ModelTurn { id: string; started: Date | string; room_id: string; turn_request_id: string }

function ownedOutcome(response: ServerResponse, receipt: OwnedModelAttemptReceipt): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) { response.destroy(); return; }
  sendJson(response, 409, { error: {
    code: receipt.state === 'unknown' ? 'owned_model_unknown' : 'owned_model_recorded',
    message: receipt.state === 'unknown' ? 'Model request outcome is UNKNOWN.' :
      receipt.evidence?.kind==='provider-refused' ? `The model provider refused this invocation (HTTP ${receipt.evidence.status}).` :
      'Model request already has a recorded outcome.',
  }, receipt });
}
function waitOwned<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => { cleanup(); reject(new Error('Owned model request ended')); };
    const cleanup = () => signal.removeEventListener('abort', stop);
    pending.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
}
function ownedUsage(value: Usage | undefined, limits: FreeAgentLimits): { tokens: number; usd: number } | undefined {
  if (!value || ![value.prompt_tokens, value.completion_tokens, value.prompt_tokens_details?.cached_tokens ?? 0]
    .every(count => Number.isSafeInteger(count) && Number(count) >= 0)) return;
  const tokens = chargedTokens(value, limits.cachedTokenWeight);
  const usd = typeof value.cost === 'number' && Number.isFinite(value.cost) && value.cost >= 0 ? value.cost :
    (value.prompt_tokens! * limits.inputUsdPerMillion + value.completion_tokens! * limits.outputUsdPerMillion) / 1_000_000;
  if (!Number.isSafeInteger(tokens) || !Number.isFinite(usd) || usd < 0) return;
  return { tokens, usd };
}

type IncompleteModelResponse = 'handoff-uncertain' | 'upstream-read' | 'upstream-status' |
  'downstream-close' | 'lost-authority' | 'authority-check' | 'provider-error-frame' |
  'invalid-response' | 'missing-delimiter' | 'missing-usage' | 'settlement';

/** Authorize and account for one request from the provisioned agent. */
async function handleOwnedFreeAgentModel(request: IncomingMessage, response: ServerResponse, token: string,
  options: FreeAgentModelProxyOptions): Promise<boolean> {
  const credentials = new OwnedModelCredentials(options.config.model);
  const room = request.headers['x-beeline-model-room'];
  let actor: AuthenticatedOwnedModel;
  try {
    actor = await credentials.authenticate(options.database, token, typeof room === 'string' ? room : '');
  } catch {
    sendJson(response, 401, { error: { code: 'owned_model_authority', message: 'Owned model authority is unavailable' } });
    return true;
  }
  const id = request.headers['x-beeline-model-request'];
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
    sendJson(response, 400, { error: { message: 'Owned model request identity is required' } }); return true;
  }
  const binding = actor.binding, limits = options.config.limits ?? DEFAULT_FREE_AGENT_LIMITS;
  let modelSucceeded = false;
  const respondOutcome = (receipt: OwnedModelAttemptReceipt) => {
    modelSucceeded = receipt.state === 'succeeded';
    ownedOutcome(response, receipt);
  };
  // A failed hosted call ends its item through the same owner as answers and
  // Stop, with the visible failed-turn line. UNKNOWN billing evidence stays retained.
  const failTurn = async (reason = 'Model request did not complete') => {
    try {
      await options.database.transaction(async db => {
        const command = (await db.query<CommandRow>('SELECT * FROM agent_commands WHERE id=$1', [binding.commandId])).rows[0];
        if (command) await failAgentTurn(db, command, binding.agentId, reason);
      });
    } catch (error) { captureServerError(error, { operation: 'free-agent-model-failure' }); }
  };
  let body: Record<string, unknown>;
  try {
    body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) throw new Error('messages required');
    body = prepareImageInput(body);
    imageInput(body, true);
  } catch (error) {
    const reason = error instanceof SyntaxError ? 'malformed JSON' : error instanceof Error ? error.message : 'unreadable body';
    const message = `Invalid owned model request: ${reason}`;
    await failTurn(message);
    sendJson(response,400,{error:{message}});return true;
  }
  const stream = body.stream === true;
  const requested = [body.max_tokens, body.max_completion_tokens].map(Number).filter(value => Number.isFinite(value) && value > 0);
  const requestedOutput = requested.length ? Math.min(...requested) : undefined;
  const upstreamBase = (options.upstreamBaseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  const openRouter = new URL(upstreamBase).hostname.endsWith('openrouter.ai');
  const semantic = modelPayload(body, binding.model, requestedOutput ?? DEFAULT_OUTPUT_RESERVATION, openRouter);
  const cacheBody = { ...forwardedFields(body), model: binding.model, upstream: upstreamBase };
  const estimated = promptTokenBound(body);
  const coldPromptBound = Buffer.byteLength(JSON.stringify(withoutImageData(forwardedFields(body))), 'utf8') + 256 + imageInput(body, true);
  const promptBytes = promptTextBytes(withoutImageData(forwardedFields(body))) + 256 + imageInput(body, true);
  const attempts = new OwnedModelAttempts(options.database, credentials);
  const downstream = new AbortController();
  const close = () => { if (!response.writableFinished) downstream.abort(); };
  response.once('close', close);
  if (response.destroyed) downstream.abort();
  let finalizeFailure = true;
  const startResponse = (upstream: Response) => {
    if (response.headersSent || response.destroyed) return;
    response.writeHead(upstream.status, {
      'content-type': stream ? 'text/event-stream' : upstream.headers.get('content-type') ?? 'application/json',
      'cache-control': stream ? 'no-store, no-transform' : 'no-store',
    });
    // Flush accepted SSE headers and send subsequent keepalives on provider activity.
    if (stream) response.write(OWNED_MODEL_KEEPALIVE);
  };

  const runAttempt = async (attemptId: string, allowRetry: boolean): Promise<'retry' | void> => {
    const now = options.now?.() ?? new Date();
    const day = now.toISOString().slice(0, 10);
    const cacheKey = `${binding.agentId}:${day}`;
    const cached = Math.min(estimated, promptCache.cached(cacheKey, cacheBody, now.getTime()));
    let admitted: Awaited<ReturnType<OwnedModelAttempts['reserve']>>;
    try {
      admitted = await attempts.reserve(actor, attemptId, semantic, async tx => {
        const config = { ...options.config, dailyTokenCap: await freeAgentTokenCapAt(tx, binding.ownerId, now, options.config) };
        const reserved = await reserveAllowanceInTransaction(tx, binding.ownerId, now, config,
          estimated - cached + Math.ceil(cached * limits.cachedTokenWeight), requestedOutput, limits, coldPromptBound, promptBytes);
        return { reservation: { ...reserved, day }, payload: modelPayload(body, binding.model, reserved.maxOutput, openRouter) };
      });
    } catch (error) {
      captureServerError(error, { operation: 'free-agent-model-admission' });
      await failTurn(error instanceof CommandRefusalError ? error.message : 'Model request admission is uncertain');
      finalizeFailure = false;
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else if (error instanceof CommandRefusalError) sendJson(response, error.status, { error: {
        code: error instanceof OwnedModelAllowanceRefusal ? 'owned_model_allowance' :
          error instanceof OwnedModelUnknownPayload ? 'owned_model_unknown' : 'owned_model_refused', message: error.message,
      } });
      else sendJson(response, 503, { error: { code: 'owned_model_unknown', message: 'Model request admission is uncertain.' } });
      return;
    }
    if (!admitted.permit) {
      respondOutcome(admitted.receipt);
      // The invocation holding the one-shot permit owns terminalization, including its recovery attempt.
      finalizeFailure = false;
      return;
    }
    const permit = admitted.permit;
    const reconcile = async () => {
      // The existing model leaf owns lost-result reads. This never creates a
      // reservation, another provider request, or a helper-side HTTP boundary.
      try {
        await credentials.assertCurrent(options.database,actor);
        const row=(await options.database.query<{state:OwnedModelAttemptReceipt['state'];evidence:OwnedModelAttemptReceipt['evidence']|null}>(
          `SELECT state,evidence FROM owned_model_attempts WHERE credential_id=$1 AND model_request_id=$2`,[binding.agentId,attemptId])).rows[0];
        respondOutcome(row ? {requestId:attemptId,state:row.state,...(row.evidence ? {evidence:row.evidence} : {})} : admitted.receipt);
      } catch { respondOutcome(admitted.receipt); }
    };
    const settle = async (tx: SqlDatabase, reservation: OwnedModelReservation, evidence: OwnedModelEvidence): Promise<void> => {
      const tokens = evidence.kind === 'usage' ? evidence.tokens : 0, usd = evidence.kind === 'usage' ? evidence.usd : 0;
      await settleAllowance(tx,binding.ownerId,binding.agentId,reservation.day,
        tokens-reservation.reserved,-reservation.credit,usd-reservation.reservedUsd,
        { day:reservation.day,tokens,usd,modelRequestId:attemptId });
    };
    let category: IncompleteModelResponse | undefined;
    let upstreamHeadersSeen = false, upstreamReadFailed = false, retrying = false;
    let filtered: OwnedModelStream | undefined, bodyDataAt: number | undefined, generationId: string | undefined;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, downstream.signal]);
    const canRetry = () => allowRetry && !downstream.signal.aborted && !response.destroyed;
    const knownNonentry = async (reason: 'authority' | 'queue' | 'cancelled' | 'deadline') => {
      try { respondOutcome(await attempts.refuseBeforeHandoff(permit, reason, settle)); }
      catch { respondOutcome(admitted.receipt); }
    };
    try {
      if (signal.aborted) {
        await knownNonentry('cancelled');
        return;
      }
      let started: { state: 'started'; completion: Promise<Response> } | { state: 'unknown'; completion?: Promise<Response> };
      try { started = await attempts.handoff(permit, bytes => {
        if (signal.aborted) throw new Error('Owned model invocation cancelled');
        return requestModelUpstream(options, bytes, signal);
      }); }
      catch (error) {
        captureServerError(error, { operation: 'free-agent-model-handoff' });
        await knownNonentry('authority');
        return;
      }
      if (started.state === 'unknown') {
        category = 'handoff-uncertain';
        abort.abort();
        void started.completion?.then(upstream => upstream.body?.cancel()).catch(() => {});
        await reconcile(); return;
      }
      let upstream: Response;
      void started.completion.then(result => {
        if (signal.aborted) void result.body?.cancel().catch(() => {});
      }).catch(() => {});
      try { upstream = await waitOwned(started.completion, signal); }
      catch {
        category = downstream.signal.aborted ? 'downstream-close' : 'upstream-read';
        await reconcile(); return;
      }
      upstreamHeadersSeen = true;
      if (!upstream.ok) {
        void upstream.body?.cancel().catch(() => {});
        if ([400, 401, 402, 403, 404, 413, 422, 429].includes(upstream.status)) {
          try { respondOutcome(await attempts.refuseFromProvider(actor, attemptId, upstream.status, settle)); }
          catch { category = 'settlement'; respondOutcome(admitted.receipt); }
        } else {
          category = 'upstream-status';
          respondOutcome(admitted.receipt);
        }
        return;
      }
      if (!upstream.body) {
        category = stream ? 'missing-delimiter' : 'invalid-response';
        if (canRetry()) { retrying = true; return 'retry'; }
        respondOutcome(admitted.receipt);
        return;
      }
      const reader = upstream.body.getReader(), decoder = new TextDecoder(), usage = new StreamUsageReader();
      const streamReader = new OwnedModelStream();
      filtered = streamReader;
      let whole = '', complete = false, reported: Usage | undefined, answer: Record<string, unknown> | undefined;
      let receipt: OwnedModelAttemptReceipt | undefined;
      startResponse(upstream);
      try {
        for (;;) {
          category = 'upstream-read';
          const next = await waitOwned(reader.read(), signal);
          if (!stream && !next.done && next.value.byteLength) bodyDataAt = performance.now();
          category = 'authority-check';
          await credentials.assertCurrent(options.database, actor);
          if (next.done) break;
          category = 'invalid-response';
          const text = decoder.decode(next.value, { stream: true });
          if (stream) {
            usage.push(text);
            for (const frame of streamReader.push(text)) response.write(frame);
          } else whole += text;
        }
        category = 'invalid-response';
        const trailing = decoder.decode();
        if (stream) {
          usage.push(trailing); for (const frame of streamReader.push(trailing)) response.write(frame);
          reported = usage.usage;
          complete = streamReader.complete();
          if (!complete && !streamReader.done) category = 'missing-delimiter';
        } else {
          answer = JSON.parse(whole + trailing) as Record<string, unknown>;
          if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('Invalid owned model answer');
          generationId = upstreamGenerationId(answer.id);
          delete answer.id;
          reported = answer.usage as Usage | undefined;
          complete = Array.isArray(answer.choices);
          if (!complete && 'error' in answer) category = 'provider-error-frame';
        }
      } catch (error) {
        if (category === 'upstream-read') {
          upstreamReadFailed = !downstream.signal.aborted;
          if (downstream.signal.aborted) category = 'downstream-close';
        } else if (error instanceof OwnedModelProviderError) category = 'provider-error-frame';
        else if (error instanceof OwnedModelRefusal) category = 'lost-authority';
      }
      finally { if (!complete) { abort.abort(); void reader.cancel().catch(() => {}); } reader.releaseLock(); }
      const observed = ownedUsage(reported ?? usage.usage, limits);
      // Only complete terminal evidence can release any of this reservation.
      // A usage object before a lost delimiter does not prove final billing.
      if (observed && complete && !signal.aborted) {
        category = 'settlement';
        try {
          receipt = await attempts.settleUsage(actor, attemptId, observed, 'succeeded', settle);
          promptCache.observe(cacheKey, cacheBody, Math.min(Math.max(0, Number((reported ?? usage.usage)?.prompt_tokens) || 0),
            Math.max(0, Number((reported ?? usage.usage)?.prompt_tokens_details?.cached_tokens) || 0)), now.getTime());
        } catch { complete = false; }
      } else if (complete) category = downstream.signal.aborted ? 'downstream-close' : 'missing-usage';
      // Even a clean stream without valid usage leaves conservative UNKNOWN and
      // its original reservation. A lost answer is never reconstructed/replayed.
      if (!complete || !receipt || receipt.state !== 'succeeded') {
        const interrupted = category === 'upstream-read' || category === 'provider-error-frame' ||
          category === 'missing-delimiter' || category === 'invalid-response';
        if (interrupted && !streamReader.hasUsableOutput && canRetry()) {
          retrying = true;
          return 'retry';
        }
        response.destroy();
      } else {
        modelSucceeded = true;
        category = downstream.signal.aborted ? 'downstream-close' : undefined;
        if (stream) response.end(streamReader.terminal(id));
        else response.end(JSON.stringify({ ...answer, id }));
      }
      return;
    } finally {
      if (category) {
        const lastDataFrameAt = filtered?.lastDataFrameAt ?? bodyDataAt;
        const upstreamId = filtered?.generationId ?? generationId;
        console.warn('[free-agent-model] incomplete response', JSON.stringify({
          commandId: binding.commandId, modelRequestId: attemptId, category,
          ...(retrying ? { retrying } : {}),
          ...(attemptId !== id ? { retryOfModelRequestId: id } : {}),
          upstreamHeadersSeen, upstreamDataSeen: filtered?.dataSeen || bodyDataAt !== undefined,
          msSinceLastDataFrame: lastDataFrameAt === undefined ? null : Math.round(performance.now() - lastDataFrameAt),
          closedSide: downstream.signal.aborted ? 'downstream' : upstreamReadFailed || category === 'missing-delimiter' ? 'upstream' : null,
          ...(upstreamId ? { upstreamGenerationId: upstreamId } : {}),
        }));
      }
    }
  };

  try {
    if (await runAttempt(id, true) === 'retry' && !downstream.signal.aborted && !response.destroyed) {
      // The first provider invocation may still have incurred spend. Retain its
      // UNKNOWN reservation and re-admit the same input with a fresh identity.
      await runAttempt(randomUUID(), false);
    }
  } finally {
    response.removeListener('close', close);
    if (!modelSucceeded && finalizeFailure) await failTurn();
  }
  return true;
}

export async function executeFreeAgentModel(response: ServerResponse, body: Record<string, unknown>,
  agent: ModelAgent, turn: ModelTurn, options: FreeAgentModelProxyOptions, signal?: AbortSignal): Promise<boolean> {
  const now = options.now?.() ?? new Date();
  const limits = options.config.limits ?? DEFAULT_FREE_AGENT_LIMITS;
  options = { ...options, config: { ...options.config, model: agent.model ?? options.config.model } };
  const config = { ...options.config,
    dailyTokenCap: await freeAgentTokenCapAt(options.database, agent.owner_id, now, options.config) };
  const stream = body.stream === true;
  const requested = [body.max_tokens, body.max_completion_tokens]
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  const forwarded = forwardedFields(body);
  const cacheBody = { ...forwarded, model: options.config.model,
    upstream: options.upstreamBaseUrl ?? 'https://openrouter.ai/api/v1' };
  const cacheKey = `${agent.agent_id}:${now.toISOString().slice(0, 10)}`;
  const estimated = promptTokenBound(body);
  const cached = Math.min(estimated, promptCache.cached(cacheKey, cacheBody, now.getTime()));
  const reservation = await reserveAllowance(
    options.database,
    agent.owner_id,
    now,
    config,
    estimated - cached + Math.ceil(cached * limits.cachedTokenWeight),
    requested.length ? Math.min(...requested) : undefined,
    limits,
    // Keep the dollar budget's existing byte-based worst-case reservation.
    Buffer.byteLength(JSON.stringify(withoutImageData(forwarded)), 'utf8') + 256 + imageInput(body, true),
    promptTextBytes(withoutImageData(forwarded)) + 256 + imageInput(body, true),
  );
  if ('limit' in reservation) {
    if (reservation.limit === 'budget') {
      await recordFreeAgentEvent(options.database, agent.agent_id, 'budget_reached');
      sendJson(response,403,{error:{message:FREE_AGENT_BUDGET_MESSAGE}});
      return true;
    }
    await recordFreeAgentEvent(options.database, agent.agent_id, 'allowance_reached', {
      limit: reservation.limit, roomId: turn.room_id, requestId: turn.turn_request_id,
    });
    const used = await freeAgentAllowance(options.database, agent.owner_id, now);
    sendJson(response,403,{error:{message:allowanceMessage(reservation.limit,config,reservation.limit === 'daily' ? used.today : used.lifetime)}});
    return true;
  }
  const day = now.toISOString().slice(0, 10);
  // Settle the reservation once: the reported usage when known, nothing for a
  // failed or interrupted call. Never keep a worst-case dollar reservation for an aborted reply.
  const settle = (spent: number, usd: number) =>
    options.database.transaction(async db => {
      await settleAllowance(db,agent.owner_id,agent.agent_id,day,spent-reservation.reserved,
        -reservation.credit,usd-reservation.reservedUsd,{ day,tokens:spent,usd });
    }).catch(error => console.error('[free-agents] usage charge failed', error));
  const upstreamBase = (options.upstreamBaseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/$/, '');
  const openRouter = new URL(upstreamBase).hostname.endsWith('openrouter.ai');
  const upstreamBody = modelPayload(body, options.config.model, reservation.maxOutput, openRouter);
  const abort = new AbortController();
  response.on('close', () => abort.abort());
  signal?.addEventListener('abort', () => abort.abort(), { once: true });
  if (signal?.aborted) abort.abort();
  const forwardUpstream = async (): Promise<void> => {
    let upstream: Response;
    try {
      upstream = await requestModelUpstream(options, JSON.stringify(upstreamBody), abort.signal);
    } catch (error) {
      await settle(0, 0);
      if (!response.headersSent)
        sendJson(response, 502, { error: { message: `model upstream unavailable: ${String(error)}` } });
      return;
    }
    if (upstream.status === 402) {
      const refusal = await upstream.text().catch(() => '');
      await settle(0, 0);
      const retryAfter = upstream.headers.get('retry-after');
      response.writeHead(402, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
        ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      });
      response.end(refusal);
      return;
    }
    const contentType = upstream.headers.get('content-type') ?? 'application/json';
    response.writeHead(upstream.status, { 'content-type': contentType, 'cache-control': 'no-store' });
    if (!upstream.body) {
      await settle(upstream.ok ? reservation.reserved : 0, upstream.ok ? reservation.reservedUsd : 0);
      response.end();
      return;
    }
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    const usage = new StreamUsageReader();
    let whole = '';
    let interrupted = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        if (stream) usage.push(text);
        else if (whole.length < MAX_REQUEST_BYTES) whole += text;
        response.write(value);
      }
    } catch {
      // Refund token reservations when an interrupted reply has no reported usage.
      interrupted = true;
    } finally {
      if (interrupted) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    let reported: Usage | undefined = usage.usage;
    if (!stream && upstream.ok) {
      try {
        reported = (JSON.parse(whole) as { usage?: Usage }).usage;
      } catch {
        reported = undefined;
      }
    }
    // Settle before the reply completes, so the next request sees this one.
    promptCache.observe(cacheKey, cacheBody,
      upstream.ok && reported ? Math.min(Math.max(0, Number(reported.prompt_tokens) || 0),
        Math.max(0, Number(reported.prompt_tokens_details?.cached_tokens) || 0)) : 0,
      now.getTime());
    await settle(
      reported ? chargedTokens(reported, limits.cachedTokenWeight)
        : upstream.ok && !interrupted && !abort.signal.aborted ? reservation.reserved : 0,
      !upstream.ok ? 0 : reported
        ? (typeof reported.cost === 'number' && Number.isFinite(reported.cost) && reported.cost >= 0
          ? reported.cost
          : (Math.max(0, Number(reported.prompt_tokens) || 0) * limits.inputUsdPerMillion +
             Math.max(0, Number(reported.completion_tokens) || 0) * limits.outputUsdPerMillion) / 1_000_000)
        : interrupted || abort.signal.aborted ? 0 : reservation.reservedUsd,
    );
    response.end();
  };
  await forwardUpstream();
  return true;
}

/** Server-owned onboarding calls share admission, queueing and settlement with helper turns.
 * The persisted run binds the caller to the newly created team; HTTP callers cannot select this path.
 */
export async function completeStarterBanter(options: FreeAgentModelProxyOptions, runId: string,
  agentId: string, messages: { role: string; content: string }[], signal: AbortSignal): Promise<string> {
  const agent = (await options.database.query<ModelAgent & { room_id: string }>(
    `SELECT f.agent_id,f.owner_id,f.model,r.room_id FROM starter_onboarding_runs r
     JOIN free_agents f ON f.owner_id=r.user_id AND f.agent_id=ANY(ARRAY[r.beebee_id,r.luna_id])
     JOIN memberships m ON m.identity_id=f.agent_id AND m.room_id=r.room_id AND m.removed_at IS NULL
     WHERE r.id=$1 AND f.agent_id=$2 AND f.removed_at IS NULL AND r.status='generating'
       AND r.created_at>clock_timestamp()-interval '2 minutes'`, [runId, agentId])).rows[0];
  if (!agent) throw new Error('Onboarding generation is no longer active');
  let status = 200;
  let reply = '';
  const capture = new Writable({ write(chunk, _encoding, callback) { reply += chunk.toString(); callback(); } });
  const response = Object.assign(capture, {
    headersSent: false,
    writeHead(code: number) { status = code; this.headersSent = true; return this; },
  });
  const abort = () => capture.emit('close');
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await executeFreeAgentModel(response as unknown as ServerResponse,
      { messages, stream: false, max_tokens: 4096, reasoning: { exclude: true, ...(agent.model?.startsWith('openai/') ? { effort: 'low' } : {}) } }, agent,
      { id: runId, room_id: agent.room_id, turn_request_id: runId, started: new Date() }, options, signal);
    if (status !== 200) throw new Error(`Onboarding model returned ${status}`);
    const result = JSON.parse(reply) as { choices?: { message?: { content?: unknown } }[] };
    const text = result.choices?.[0]?.message?.content;
    return typeof text === 'string' ? text : '';
  } finally { signal.removeEventListener('abort', abort); }
}
