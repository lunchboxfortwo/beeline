export const OWNED_MODEL_KEEPALIVE = ': beeline keepalive\n\n';

/** Recognize provider generation identifiers before including them in logs. */
export function upstreamGenerationId(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:gen|chatcmpl)-[A-Za-z0-9_-]{1,128}$/.test(value)
    ? value : undefined;
}

export class OwnedModelProviderError extends Error {}

function choiceHasOutput(choice: Record<string, unknown>): boolean {
  if (choice.text || choice.message) return true;
  const delta = choice.delta;
  return Boolean(delta && typeof delta === 'object' && Object.entries(delta).some(([key, value]) =>
    key !== 'role' && value != null && value !== '' && (!Array.isArray(value) || value.length > 0)));
}

/** Forward content before settlement and release the terminal frame after it. */
export class OwnedModelStream {
  private buffer = '';
  private data: string[] = [];
  done = false;
  finishReason: string | null = null;
  lastDataFrameAt: number | undefined;
  generationId: string | undefined;
  hasUsableOutput = false;

  get dataSeen(): boolean {
    return this.lastDataFrameAt !== undefined || this.data.length > 0 || this.buffer.startsWith('data:');
  }

  push(text: string): string[] {
    this.buffer += text;
    const output: string[] = [];
    let hasOutput = false;
    let end: number;
    while ((end = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '');
      this.buffer = this.buffer.slice(end + 1);
      if (!line) {
        if (this.data.length) {
          const value = this.data.join('\n');
          if (this.done) throw new Error('Owned model data after terminal delimiter');
          if (value === '[DONE]') this.done = true;
          else {
            this.lastDataFrameAt = performance.now();
            const chunk: unknown = JSON.parse(value);
            if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk))
              throw new Error('Invalid owned model event');
            const record = chunk as Record<string, unknown>;
            this.generationId ??= upstreamGenerationId(record.id);
            if ('error' in record) throw new OwnedModelProviderError('Invalid owned model event');
            delete record.id;
            if (Array.isArray(record.choices)) for (const choice of record.choices) {
              if (!choice || typeof choice !== 'object') throw new Error('Invalid owned model choice');
              hasOutput ||= choiceHasOutput(choice);
              const reason = choice.finish_reason;
              if (reason != null) {
                if (!['stop', 'length', 'tool_calls', 'content_filter', 'function_call'].includes(reason))
                  throw new Error('Invalid owned model finish reason');
                this.finishReason = reason;
                // Only the committed server terminal chunk finishes the SDK.
                choice.finish_reason = null;
              }
            }
            output.push(`data: ${JSON.stringify(record)}\n\n`);
          }
        }
        this.data = [];
      } else if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
      else if (line.startsWith(':')) output.push(OWNED_MODEL_KEEPALIVE);
      // Provider comment text, event IDs and retry hints are deliberately not forwarded.
    }
    this.hasUsableOutput ||= hasOutput;
    return output;
  }

  complete(): boolean { return this.done && !this.buffer.trim() && !this.data.length; }

  terminal(id: string): string {
    if (!this.complete()) throw new Error('Owned model stream is incomplete');
    return `data: ${JSON.stringify({ id, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: this.finishReason ?? 'stop' }] })}\n\ndata: [DONE]\n\n`;
  }
}
