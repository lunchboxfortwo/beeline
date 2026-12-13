/** Content-free provenance survives MCP and HTTP boundaries. */
export type SquireCause =
  'process-exit' | 'connection-lost' | 'needs-sign-in' | 'request-refused' | 'result-unknown';
export type SquireOutcome = {
  cause: SquireCause;
  operationId?: string;
  accepted: boolean | null;
  completed: boolean;
  reconnect?: 'in-progress' | 'failed';
};
export class SquireOperationError extends Error {
  constructor(
    message: string,
    readonly outcome: SquireOutcome,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SquireOperationError';
  }
}
export function squireOutcome(error: unknown): SquireOutcome {
  return error instanceof SquireOperationError
    ? error.outcome
    : { cause: 'result-unknown', accepted: null, completed: false };
}

export function squireResultBody(value: unknown): Record<string, unknown> | undefined {
  const result = value as { structuredContent?: unknown; content?: unknown } | undefined;
  let body = result?.structuredContent;
  if (!body && Array.isArray(result?.content)) {
    const text = result.content.find(entry => entry?.type === 'text')?.text;
    try { body = typeof text === 'string' ? JSON.parse(text) : undefined; } catch { return undefined; }
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  return undefined;
}
