function turnError(message: string): Error {
  return new Error(message.replace(/\s+/g, ' ').trim().slice(0, 200));
}

/** Separate the provider status in Cursor's terminal result from process failures. */
export function cursorTurnFailure({ isError, resultText, exitCode, signal, stderr, spawnError }: {
  isError?: boolean;
  resultText?: string;
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  stderr: string;
  spawnError?: string;
}) {
  if (spawnError) throw turnError(`cursor-agent failed to start: ${spawnError}`);
  if (isError) {
    const status = /^([45]\d\d)(?=[\s:]|$)/.exec(resultText?.trimStart() ?? '')?.[1];
    if (status) return { stopReason: 'error', error: { data: { statusCode: Number(status) } } };
    const detail = resultText?.trim() || stderr || 'cursor-agent reported an error with no answer text';
    throw turnError(`cursor-agent reported an error: ${detail}`);
  }
  if (signal) throw turnError(`cursor-agent terminated by ${signal}${stderr ? `: ${stderr}` : ''}`);
  if (exitCode) throw turnError(`cursor-agent exited ${exitCode}${stderr ? `: ${stderr}` : ' with no answer text'}`);
}
