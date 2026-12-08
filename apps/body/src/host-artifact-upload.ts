import { encodeArtifactTitleHeader } from '@beeline/api-contract/daemon';
import type { DaemonApiClient } from './daemon-api-client.js';
import { ask } from './wait.js';

/**
 * Posts a file an agent uploads through its host session. It is attributed to the
 * command being answered now; a stale command id on the call is only a fallback.
 */
export async function uploadHostArtifact(
  daemonApi: DaemonApiClient,
  input: Record<string, unknown>,
  currentCommandId: string | undefined,
): Promise<unknown> {
  if (typeof input.bytesBase64 !== 'string' || typeof input.mime !== 'string' || typeof input.title !== 'string')
    throw new Error('artifact upload requires bytesBase64, mime, and title');
  const commandId = currentCommandId ?? (typeof input.commandId === 'string' ? input.commandId : undefined);
  const connection = daemonApi.connection();
  const response = await ask(
    { url: new URL('/v1/daemon/artifacts', `${connection.baseUrl}/`) },
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${connection.daemonToken}`,
        ...(commandId ? { 'x-beeline-command-id': commandId } : {}),
        'content-type': input.mime,
        'x-artifact-title': encodeArtifactTitleHeader(input.title),
        'x-beeline-helper-version': connection.helperVersion || 'v0.0.0',
      },
      body: Buffer.from(input.bytesBase64, 'base64'),
    },
  );
  if (!response.ok) {
    const parsed = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
    const code = typeof parsed?.error === 'string' ? parsed.error : 'request_failed';
    throw new Error(`artifact upload failed (${response.status}: ${code})`);
  }
  return await response.json();
}
