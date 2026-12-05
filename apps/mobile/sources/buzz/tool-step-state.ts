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

function isDirectGrant(item: AgentActivityItem): boolean {
  return /^ran .* under grant /s.test(item.title ?? '');
}

function isMcpGrant(item: AgentActivityItem): boolean {
  return (parseMcpTool(item.title, item.command, item.input)?.tool ?? item.title) === 'run_granted_command';
}

const GRANT_TIMEOUT = 'timed out: the run limit killed its process group';
const GRANT_SANDBOX_FAILURE = 'sandbox failed before command start';
const GRANT_TERMINATION = /^(?:did not start|signalled)(?: \([\w-]{1,16}\))?$/;

export function grantedCommandFailureReason(item: AgentActivityItem): string | undefined {
  const status = item.status;
  if (!status || (!isDirectGrant(item) && !isMcpGrant(item))) return undefined;
  if (status === 'timed out') return GRANT_TIMEOUT;
  if (status === 'sandbox failed') return GRANT_SANDBOX_FAILURE;
  return GRANT_TERMINATION.test(status) ? status : undefined;
}

/** Older granted-command rows carried the verdict in the status or MCP reply. */
export function withGrantedCommandVerdict(item: AgentActivityItem): AgentActivityItem {
  const status = isDirectGrant(item) ? item.status
    : item.output && isMcpGrant(item)
      ? cleanToolOutputText(item.output).match(/^ran under grant [^\s:]+: ([^\r\n]+)/)?.[1]
      : undefined;
  if (!status) return item;
  if (status === GRANT_TIMEOUT) return { ...item, status: 'timed out' };
  if (status === GRANT_SANDBOX_FAILURE) return { ...item, status: 'sandbox failed' };
  if (GRANT_TERMINATION.test(status)) return { ...item, status };
  if (status === 'error' && isDirectGrant(item)) return { ...item, status: 'did not start' };
  const code = status.match(/^exit (\d{1,3})$/)?.[1];
  return code !== undefined && item.exitCode === undefined ? { ...item, exitCode: Number(code) } : item;
}

export function toolOutcome(item: AgentActivityItem, failed: boolean): TurnActivityAction['outcome'] {
  if (failed) return 'failure';
  if (item.exitCode !== undefined) return 'success';
  return /(?:in[_ -]?progress|running|pending|started|working)/i.test(item.status ?? '') ? 'running' : 'success';
}

function outputIndicatesError(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  const cleaned = cleanToolOutputText(raw).trim();
  if (!cleaned.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed.isError === true || parsed.is_error === true) return true;
    const nested = parsed.output;
    if (
      nested &&
      typeof nested === 'object' &&
      !Array.isArray(nested) &&
      typeof (nested as Record<string, unknown>).Error === 'string' &&
      String((nested as Record<string, unknown>).Error).trim().length > 0
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isFailure(item: AgentActivityItem): boolean {
  if (item.signal) return true;
  if (typeof item.exitCode === 'number' && item.exitCode !== 0) return true;
  const status = item.status ?? '';
  if (/\b(?:failed|error|unavailable|denied|rejected|timed[_ -]?out|did not start|cancell?ed|signall?ed)\b/i.test(status)) {
    return true;
  }
  if (outputIndicatesError(item.output)) return true;
  // A settled status is the event's authority. Successful output frequently
  // contains phrases such as "0 errors" and must not be reclassified by copy.
  if (/\b(?:completed|complete|success|succeeded|passed|done)\b/i.test(status)) return false;
  return /\b(?:failed|error|unavailable|not available|cannot|can't)\b/i.test(item.text ?? '');
}
