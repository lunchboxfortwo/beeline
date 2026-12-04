import { stripRecognizedDisplayPrefix } from './tool-display-paths';
import type { ToolFileOperation } from './code-viewer-model';

type GapParams = {
  fileOperation?: ToolFileOperation;
  commandMissing?: boolean;
  command?: string | null;
  files?: readonly { path: string }[];
  outcome?: 'running' | 'success' | 'failure';
};

const NOT_SENT = "The agent's runtime did not send";

/** The sheet line for an edit/write with no diff, or a command step with no command. */
export function captureGapBlock(params: GapParams) {
  const running = params.outcome === 'running';
  if (params.fileOperation === 'change') {
    const path = params.files?.[0]?.path;
    return {
      kind: 'empty' as const,
      heading: running ? 'Change not captured yet' : 'Change not captured',
      detail: path
        ? `${NOT_SENT} the change to ${stripRecognizedDisplayPrefix(path)}.`
        : `${NOT_SENT} this change.`,
    };
  }
  if (params.commandMissing && !params.command?.trim()) {
    return {
      kind: 'empty' as const,
      heading: running ? 'Command not captured yet' : 'Command not captured',
      detail: `${NOT_SENT} the command for this step.`,
    };
  }
  return undefined;
}

/** Sheet options for a step with no output: a capture gap, or a command still running. */
export function emptyCaptureOptions(params: GapParams) {
  const gap = captureGapBlock(params);
  if (gap) return { blocks: [gap], rawLabel: 'Raw arguments' };
  if (params.outcome === 'running' && params.command?.trim()) {
    return {
      blocks: [{ kind: 'empty' as const, heading: 'No output yet' }],
      autoExpandZone2: true,
      silentCommandOnly: true,
      rawLabel: 'Command',
    };
  }
  return undefined;
}

/** Adds the capture-gap line under existing output unless a diff or the same line is already shown. */
export function withCaptureGap<B extends { kind: string; heading?: string }>(blocks: B[], params: GapParams): B[] {
  const gap = captureGapBlock(params);
  if (!gap || blocks.some((b) => b.kind === 'diff' || (b.kind === 'empty' && b.heading === gap.heading))) return blocks;
  return [...blocks, gap as unknown as B];
}
