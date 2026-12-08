import { AgentMessageRunProjection, PromptToolCalls } from './acp-stderr-tail-max-chars.js';
import { acpProviderTurnError, type ProviderTurnError } from './provider-turn-error.js';
import { CodexPromptDelivery } from './codex-prompt-delivery.js';


import { explainAgentProgramFailure } from './agent-command.js';
import { escapeAntigravitySlashCommands, isAntigravityAcpHarness } from './antigravity-acp.js';
import { harnessTurnTokens } from './harness-turn-tokens.js';

import { installPiSystemPrompt, piCompactionMarker } from './pi-session-instructions.js';
import { isPiRetryNotice, readPiTurnRecord, stripPiPromptEcho } from './pi-turn-record.js';

import type { SessionMode } from './config.js';
import { cornerAutonomyModeCandidates, roomModeCandidates } from './harness-capabilities.js';
import { harnessReadsMetaSystemPrompt, sessionToolScopeMeta } from './harness-tool-scope.js';
import {
  AcpClient,
  isPiAcpHarness,
  flattenHarnessCause,
  AcpRuntimeExitedError,
  AcpResourceLimitError,
  AcpRequestError,
  AcpAvailableCommand,
  McpServerWire,
  AcpPromptBlock,
  AcpTextChunkHandler,
  AcpStreamHandler,
  ToolCallEntry,
  PromptResult,
  SessionUpdate,
  agentMessageChunkText,
  asyncTaskCall,
  agentStreamSnapshot,
  finalAgentMessageText,
} from './acp.js';

export async function acpClientPreparePromptDelivery(
  ctx: AcpClient,
  sessionId: string | undefined,
): Promise<void> {
  if (!sessionId || !isPiAcpHarness(ctx.agentLabel)) return;
  const marker = await piCompactionMarker(sessionId, ctx.agentEnv);
  if (marker === undefined || ctx.piDeliveryMarkers.get(sessionId) !== marker)
    ctx.promptDeliveries.get(sessionId)?.invalidate();
  if (marker !== undefined) ctx.piDeliveryMarkers.set(sessionId, marker);
}

export function acpClientPromptDelivery(
  ctx: AcpClient,
  sessionId: string | undefined,
): CodexPromptDelivery | undefined {
  return sessionId ? ctx.promptDeliveries.get(sessionId) : undefined;
}

/**
 * One child exit: reject every in-flight request so the turn fails and is
 * reported instead of hanging, then publish the exit. A scoped SIGKILL/137
 * is a likely memory-limit hit, while an unscoped SIGKILL uses the daemon
 * cgroup's OOM counter to distinguish it from a deliberate kill.
 */
export async function acpClientHandleChildExit(
  ctx: AcpClient,
  code: number | null,
  signal: NodeJS.Signals | null,
): Promise<void> {
  const child = ctx.child;
  ctx.alive = false;
  const scope = ctx.resourceScope;
  const memoryLimitLikely = Boolean(
    scope && !ctx.stopping && (signal === 'SIGKILL' || code === 137),
  );
  const exitText = `ACP agent ${ctx.agentLabel} exited code=${code} signal=${signal}`;
  if (!scope && signal === 'SIGKILL' && !ctx.stopping)
    void ctx.oomKills
      .consume()
      .then((killed) => {
        if (killed)
          ctx.emit('stderr', `ACP agent ${ctx.agentLabel} was killed by the kernel OOM killer`);
      })
      .catch(() => undefined);
  const meaningful = flattenHarnessCause(ctx.stderrTail);
  const stderrSuffix = meaningful ? `: ${meaningful}` : '';
  for (const [, p] of ctx.pending) {
    p.reject(
      memoryLimitLikely
        ? new AcpResourceLimitError(scope!.memoryMaxBytes)
        : new AcpRuntimeExitedError(`${exitText}${stderrSuffix}`),
    );
  }
  ctx.pending.clear();
  ctx.activeRunIds.clear();
  ctx.activePromptSessions.clear();
  ctx.toolCallMetadata.clear();
  ctx.permissionNarration.clear();
  ctx.sessionCommands.clear();
  if (scope) {
    await scope
      .stop()
      .then(() => {
        if (ctx.resourceScope === scope) ctx.resourceScope = undefined;
        if (ctx.child === child) ctx.child = null;
      })
      .catch((error) => console.error('[acp] resource scope cleanup failed:', error));
  }
  ctx.emit('exit', { code, signal });
}

export function acpClientFailRuntime(ctx: AcpClient, detail: string): void {
  ctx.alive = false;
  for (const p of ctx.pending.values()) {
    p.reject(new AcpRuntimeExitedError(detail));
  }
  ctx.pending.clear();
  ctx.emit('exit', { code: null, signal: null });
  if (ctx.resourceScope)
    void ctx.resourceScope
      .stop()
      .catch((error) => console.error('[acp] resource scope cleanup failed:', error));
}

/** Host pid of the harness wrapper (bwrap when enabled). */
export function acpClientProcessPid(ctx: AcpClient): number | undefined {
  return ctx.child?.pid;
}

/** The latest command list this harness advertised for a session, if any. */
export function acpClientSessionCommandsFor(
  ctx: AcpClient,
  sessionId: string,
): AcpAvailableCommand[] {
  return ctx.sessionCommands.get(sessionId) ?? [];
}

/** Whether this live ACP process advertised the stable `session/load` method. */
export function acpClientCanLoadSession(ctx: AcpClient): boolean {
  return ctx.supportsSessionLoading;
}

/** Whether this live ACP process accepts `image` prompt blocks (`promptCapabilities.image`). */
export function acpClientCanPromptWithImages(ctx: AcpClient): boolean {
  return ctx.supportsImagePrompts;
}

export async function acpClientSessionNew(
  ctx: AcpClient,
  opts: {
    cwd: string;
    mcpServers?: McpServerWire[];
    systemPrompt?: string;
    /** Ask agents with ACP modes to enforce the Body session boundary. */
    mode?: SessionMode;
    /** Bounded startup probes use a shorter fail-fast deadline. */
  },
): Promise<{ sessionId: string; raw: unknown }> {
  const systemPrompt = opts.systemPrompt && isAntigravityAcpHarness(ctx.agentLabel)
    ? escapeAntigravitySlashCommands(opts.systemPrompt)
    : opts.systemPrompt;
  const params: Record<string, unknown> = {
    cwd: opts.cwd,
    mcpServers: ctx.mcpLaunchFiles.prepare(opts.mcpServers ?? [], ctx.agentEnv.HOME).map((s) => ({
      name: s.name,
      command: s.command,
      args: s.args ?? [],
      env: s.env ?? [],
    })),
  };
  if (systemPrompt) {
    // Current ACP SDKs validate the standard field and reject the legacy
    // string with -32602. Older harnesses retain their existing wire form.
    params.systemPrompt = ctx.supportsStructuredSystemPrompt
      ? { mode: 'append', content: [{ type: 'text', text: systemPrompt }] }
      : systemPrompt;
  }
  // The tool-scope lockdown is applied HERE, not at the call sites, so a new
  // session path cannot ship without it: every session/new this daemon sends
  // pins the harness to the servers listed on the same request. See
  // `harness-tool-scope.ts` for what each harness actually honours.
  //
  // `agentLabel`, NOT `agentCommand`: under the OS sandbox the spawn command
  // is `bwrap` and the harness is only an argument to it, so matching on the
  // command would classify every sandboxed session as an unknown harness and
  // silently send no lockdown at all.
  const meta: Record<string, unknown> = {
    ...(sessionToolScopeMeta(ctx.agentLabel, ctx.agentEnv.CLAUDE_CODE_TERMINAL_MCP_TOOLS) ?? {}),
  };
  // Older claude-agent-acp reads only `_meta.systemPrompt`. Keep its fallback;
  // versions advertising the standard field give that field precedence.
  if (systemPrompt && harnessReadsMetaSystemPrompt(ctx.agentLabel)) {
    meta.systemPrompt = { append: systemPrompt };
  }
  if (Object.keys(meta).length > 0) params._meta = meta;
  if (systemPrompt && isPiAcpHarness(ctx.agentLabel))
    await installPiSystemPrompt(ctx.agentEnv, systemPrompt);
  const raw = (await ctx.request('session/new', params).catch(async (error) => {
    throw await explainAgentProgramFailure(error, ctx.agentEnv);
  })) as Record<string, unknown>;
  const sessionId = raw.sessionId as string | undefined;
  if (!sessionId) throw new Error('session/new missing sessionId');
  if (!ctx.osSandbox) await ctx.applySessionMode(sessionId, raw, opts.mode);
  // Every adapter can invalidate its session rules by reporting compaction.
  const instructions = (ctx.supportsStructuredSystemPrompt || ctx.codexBlockDelivery) &&
    !isPiAcpHarness(ctx.agentLabel) ? systemPrompt : undefined;
  ctx.promptDeliveries.set(sessionId, new CodexPromptDelivery(instructions));
  return { sessionId, raw };
}

/**
 * Reopen a provider-persisted logical conversation in this new ACP process.
 * Unlike `session/new`, load accepts no system prompt: the harness restores
 * its own conversation and instructions instead of receiving transcript
 * text from Body again.
 */
export async function acpClientSessionLoad(
  ctx: AcpClient,
  opts: {
    sessionId: string;
    cwd: string;
    mcpServers?: McpServerWire[];
    mode?: SessionMode;
  },
): Promise<{ sessionId: string; raw: unknown }> {
  if (!ctx.supportsSessionLoading) {
    throw new Error('ACP agent does not advertise session/load');
  }
  const params: Record<string, unknown> = {
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    mcpServers: ctx.mcpLaunchFiles
      .prepare(opts.mcpServers ?? [], ctx.agentEnv.HOME)
      .map((server) => ({
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: server.env ?? [],
      })),
  };
  const meta = sessionToolScopeMeta(ctx.agentLabel);
  if (meta) params._meta = meta;
  ctx.promptDeliveries.delete(opts.sessionId);
  const result = await ctx.request('session/load', params);
  const raw = result && typeof result === 'object' ? (result as Record<string, unknown>) : {};
  if (!ctx.osSandbox) await ctx.applySessionMode(opts.sessionId, raw, opts.mode);
  ctx.promptDeliveries.set(opts.sessionId, new CodexPromptDelivery());
  return { sessionId: opts.sessionId, raw };
}

export async function acpClientApplySessionMode(
  ctx: AcpClient,
  sessionId: string,
  raw: Record<string, unknown>,
  mode: SessionMode | undefined,
): Promise<void> {
  if (!mode) return;
  // OpenCode exposes its build/plan agents as a config axis rather than ACP
  // `modes`. Select it at the same lifecycle boundary as other harness modes.
  if (/(^|[/\\])opencode(\.[a-z]+)?$/i.test(ctx.agentLabel)) {
    const options = raw.configOptions as
      | Array<{
          id?: string;
          category?: string;
          currentValue?: string;
          options?: Array<{ value?: string }>;
        }>
      | undefined;
    const axis = options?.find((option) => option.id === 'mode' && option.category === 'mode');
    // A free starter agent's Fly Machine is its own computer: Room work
    // there writes files in its home (the OS sandbox still keeps the rest
    // of the filesystem read-only), so it builds instead of only planning.
    const desired = mode === 'readonly' && !process.env.BEELINE_FREE_AGENT_ID ? 'plan' : 'build';
    if (!axis?.options?.some((option) => option.value === desired)) {
      if (mode === 'readonly' && !ctx.osSandbox) {
        throw new Error('OpenCode did not advertise plan mode for an unsandboxed chat');
      }
      return;
    }
    if (axis.currentValue !== desired) {
      await ctx.request('session/set_config_option', {
        sessionId,
        configId: 'mode',
        value: desired,
      });
    }
    return;
  }
  const modes = raw.modes as
    | {
        availableModes?: Array<{ id?: string }>;
        currentModeId?: string;
      }
    | undefined;
  const candidates =
    mode === 'readonly'
      ? roomModeCandidates(ctx.agentLabel, { osSandbox: ctx.osSandbox })
      : cornerAutonomyModeCandidates(ctx.agentLabel);
  const target = modes?.availableModes?.find(
    (candidate) => candidate.id && candidates.includes(candidate.id),
  )?.id;
  if (!target || modes?.currentModeId === target) return;
  await ctx.request('session/set_mode', { sessionId, modeId: target });
}

export async function acpClientSessionPrompt(
  ctx: AcpClient,
  sessionId: string,
  text: string | readonly AcpPromptBlock[],
  onChunk?: AcpTextChunkHandler,
  onActivity?: AcpStreamHandler,
  onToolCalls?: (calls: readonly ToolCallEntry[], roomSafeProgress?: number) => void,
  _onBackgroundToolCompletion?: (call: ToolCallEntry) => void,
): Promise<PromptResult> {
  ctx.lastPromptByteCount = typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : undefined;
  const updates: SessionUpdate[] = [];
  const pi = isPiAcpHarness(ctx.agentLabel);
  const prompt: readonly AcpPromptBlock[] = typeof text === 'string' ? [{ type: 'text', text }] : text;
  const piPrompt = pi ? prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('') : '';
  let piRetried = false;
  let promptRunId: string | undefined;
  let completed = false;
  const toolCalls = new PromptToolCalls(sessionId);
  const messageRuns = onChunk ? new AgentMessageRunProjection(ctx.agentLabel) : undefined;
  const asyncTasks = new Map<string, ToolCallEntry>();
  const onUpdate = (u: SessionUpdate) => {
    const meta = u.update._meta && typeof u.update._meta === 'object' ? (u.update._meta as Record<string, unknown>) : undefined;
    const parentSessionId =
      (typeof u.update.parentSessionId === 'string' ? u.update.parentSessionId : undefined) ??
      (typeof meta?.parentSessionId === 'string' ? meta.parentSessionId : undefined);
    if (u.sessionId !== sessionId && parentSessionId !== sessionId) return;
    if (pi && u.update.sessionUpdate === 'agent_message_chunk') {
      piRetried ||= isPiRetryNotice(agentMessageChunkText(u.update));
      // Pi ACP labels retry notices as assistant deltas. After a retry, wait for
      // Pi's recorded answer before publishing any more text from this turn.
      if (piRetried) return;
    }
    const { event, call } = toolCalls.push(u, updates.length);
    updates.push(event);
    const asyncTask = asyncTaskCall(u.update);
    let changed = call;
    if (asyncTask?.id) {
      changed = { ...asyncTasks.get(asyncTask.id), ...asyncTask };
      asyncTasks.set(asyncTask.id, changed);
    }
    promptRunId ??= ctx.activeRunIdFromUpdate(u.update);
    onActivity?.(agentStreamSnapshot(updates, ctx.agentLabel));
    if (changed) {
      const progress = meta?.['beeline/roomSafeProgress'];
      onToolCalls?.([changed], typeof progress === 'number' && Number.isInteger(progress) &&
        progress >= 0 && progress <= 100 ? progress : undefined);
    }
    const currentRun = messageRuns?.push(event, updates.length - 1);
    if (currentRun) onChunk?.(currentRun);
  };
  ctx.on('session/update', onUpdate);
  ctx.permissionNarration.delete(sessionId);
  ctx.activePromptSessions.add(sessionId);

  try {
    const startedAt = Date.now();
    let requestError: ProviderTurnError | undefined;
    const result = await ctx.request('session/prompt', {
      sessionId,
      prompt,
    }).catch(error => {
      if (!(error instanceof AcpRequestError) || !error.providerError) throw error;
      requestError = error.providerError;
      return { stopReason: 'error' };
    }) as { stopReason?: string; error?: Parameters<typeof acpProviderTurnError>[0] };
    const stopReason = result?.stopReason ?? 'end_turn';
    // Pi ACP can map a provider refusal to end_turn. Pi's own record gives us
    // the terminal assistant outcome without ACP's notices or prompt replays.
    const piTurn = pi && stopReason !== 'cancelled'
      ? await readPiTurnRecord({ agentEnv: ctx.agentEnv, sessionId, startedAt })
      : undefined;
    const providerError = piTurn?.kind === 'error' ? { status: piTurn.status ?? requestError?.status, message: piTurn.text }
      : requestError ?? (stopReason === 'error' && result.error ? acpProviderTurnError(result.error) : undefined);
    const agentText = providerError ? ''
      : piTurn?.kind === 'answer' ? piTurn.text
      : piTurn || piRetried ? ''
      : finalAgentMessageText(updates, ctx.agentLabel);

    completed = result?.stopReason !== 'cancelled';
    const tokenUsage = harnessTurnTokens(result, updates);

    return {
      stopReason,
      updates,
      agentText: pi ? stripPiPromptEcho(agentText, piPrompt) : agentText,
      toolCalls: [...toolCalls.entries(), ...asyncTasks.values()],
      ...(providerError ? { providerError } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  } finally {
    ctx.promptDeliveries.get(sessionId)?.complete(completed);
    ctx.activePromptSessions.delete(sessionId);
    ctx.emit('prompt/end', { sessionId });
    if (promptRunId && ctx.activeRunIds.get(sessionId) === promptRunId) {
      ctx.activeRunIds.delete(sessionId);
    }
    ctx.off('session/update', onUpdate);
  }
}
