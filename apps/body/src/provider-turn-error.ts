export interface ProviderTurnError {
  status?: number;
  message?: string;
}

/** Read the terminal RPC error itself. Stderr can still contain an earlier turn's error. */
export function acpProviderTurnError(error: {
  code?: number;
  message?: string;
  data?: { details?: unknown; status?: unknown; statusCode?: unknown; errorKind?: unknown };
}): ProviderTurnError | undefined {
  const terminalText = [error.message, error.data?.details].filter(value => typeof value === 'string').join('\n');
  if (/unknown provider for model \S+/i.test(terminalText)) return undefined;
  const explicitStatus = /(?:^|\n|:\s+)(?:API Error:\s*|HTTP(?:\/\d(?:\.\d)?| status)?\s+|unexpected status\s+)([45]\d\d)\b/i;
  const status = [error.data?.statusCode, error.data?.status, error.code, Number(explicitStatus.exec(terminalText)?.[1])]
    .find(value => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599);
  if (typeof status === 'number') return { status };
  // Claude ACP can report these provider failures without the HTTP status.
  switch (error.data?.errorKind) {
    case 'billing_error':
    case 'account_on_hold':
    case 'rate_limit':
    case 'overloaded':
    case 'server_error':
    case 'provider_error':
      return {};
  }
  return undefined;
}
