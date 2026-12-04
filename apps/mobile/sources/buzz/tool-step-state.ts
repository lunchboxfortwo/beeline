import type { AgentActivityItem } from '@/sync/transport';
import type { TurnActivityAction } from './activity-timeline';
import { parseMcpTool } from './tool-call-classify';
import { cleanToolOutputText } from './tool-output-parsers';

export function awaitsToolResult(step: TurnActivityAction): boolean {
  return step.kind === 'tool' && step.outcome === 'success' && !step.status &&
    step.exitCode === undefined && !step.signal && !step.output && !step.blocks?.length &&
    !step.files?.some((file) => file.diff) && !step.plan && !step.terminalOnly &&
    !step.outputHidden && !step.toolOutput && !step.toolGroup;
}

/** Older granted-command rows carried the exit in their status or MCP reply. */
export function withGrantedCommandExitCode(item: AgentActivityItem): AgentActivityItem {
  if (item.exitCode !== undefined) return item;
  const recorded = /^ran .* under grant /s.test(item.title ?? '')
    ? item.status?.match(/^exit (\d{1,3})$/)?.[1]
    : undefined;
  if (recorded !== undefined) return { ...item, exitCode: Number(recorded) };

  if (!item.output) return item;
  const reply = cleanToolOutputText(item.output).match(/^ran under grant [^\s:]+: exit (\d{1,3})(?:\r?\n|$)/)?.[1];
  if (reply === undefined) return item;
  const mcp = parseMcpTool(item.title, item.command, item.input);
  return (mcp?.tool ?? item.title) === 'run_granted_command'
    ? { ...item, exitCode: Number(reply) }
    : item;
}

export function toolOutcome(status: string | undefined, failed: boolean): TurnActivityAction['outcome'] {
  if (failed) return 'failure';
  return /(?:in[_ -]?progress|running|pending|started|working)/i.test(status ?? '') ? 'running' : 'success';
}
