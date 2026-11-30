import { createHash } from 'node:crypto';
import type { ActiveToolStep } from '@beeline/api-contract/helper-overlay';
import type { ToolCallEntry } from './acp.js';
import { toolActivityKey, toolCallFinished, toolCallKey } from './live-turn-steps.js';
import { extractExecutionOutcome, liveToolCommand } from './room-turn-steps.js';

function roomToolKind(call: ToolCallEntry): ActiveToolStep['kind'] {
  const kind = call.kind?.toLowerCase();
  if (kind === 'read' || kind === 'search') return kind;
  if (kind === 'edit' || kind === 'write' || kind === 'delete' || kind === 'move') return 'edit';
  const name = call.name ?? call.title?.trim();
  const build = /^(run(?:ning)? )?build$/i;
  if (kind === 'build' || build.test(name ?? '') || build.test(call.title?.trim() ?? '')) return 'build';
  if (kind === 'execute' || (name && /^(bash|exec_command|shell|terminal)$/i.test(name))) return 'command';
  return 'tool';
}

/** One tracker per prompt. Keep the oldest active call selected until it finishes. */
export class ActiveToolSteps {
  private readonly running = new Map<string, ActiveToolStep>();
  private readonly completed = new Set<string>();
  private showing?: ActiveToolStep;

  constructor(
    private readonly turn: { agentId: string; roomId: string; requestId: string; activityGeneration: string },
    private readonly publish: (step: ActiveToolStep) => void,
  ) {}

  accept(call: ToolCallEntry, roomSafeProgress?: number): void {
    const key = toolCallKey(call);
    if (this.completed.has(key)) return;
    const previous = this.running.get(key);
    if (toolCallFinished(call)) {
      this.running.delete(key);
      this.completed.add(key);
      if (!previous) return;
      const failed = extractExecutionOutcome(call).isError ||
        /^(failed|error|cancelled|canceled|signalled|signaled)$/i.test(call.status ?? '');
      const outcome = failed ? 'failure' : 'success';
      this.show(this.running.values().next().value ??
        { id: previous.id, kind: previous.kind, ...(previous.command ? { command: previous.command } : {}), outcome });
      return;
    }

    const { agentId, roomId, requestId, activityGeneration } = this.turn;
    const id = previous?.id ?? createHash('sha256')
      .update(JSON.stringify(['corner-activity', roomId, agentId, requestId, toolActivityKey(activityGeneration, key)]))
      .digest('hex');
    const kind = roomToolKind(call);
    const progress = roomSafeProgress ?? previous?.progress;
    const command = kind === 'command' || kind === 'build' ? liveToolCommand(call) ?? previous?.command : undefined;
    const next: ActiveToolStep = {
      id, kind, ...(command ? { command } : {}), ...(progress !== undefined ? { progress } : {}),
    };
    this.running.set(key, next);
    this.show(this.running.values().next().value!);
  }

  private show(step: ActiveToolStep): void {
    const previous = this.showing;
    if (previous?.id === step.id && previous.kind === step.kind && previous.progress === step.progress &&
        previous.outcome === step.outcome && previous.command === step.command) return;
    this.showing = step;
    this.publish(step);
  }
}
