const GRUNT_PI_COMPACTION_OVERRIDE = {
  reserveTokens: 6144,
  keepRecentTokens: 12000,
} as const;

function isGruntPiModel(model: string | undefined): boolean {
  const trimmed = model?.trim().toLowerCase();
  return trimmed === 'grunt' || Boolean(trimmed?.startsWith('grunt/'));
}

/**
 * Let ordinary Pi providers retry a model request that fails with a temporary
 * error (a dropped stream, a 5xx, overload) at most twice. Grunt already
 * handles failover and retries in its router, so client-side Pi retries are
 * disabled when the room selects a Grunt model.
 */
export function piRetrySettings(options?: { model?: string }) {
  if (isGruntPiModel(options?.model)) {
    return { retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } } as const;
  }
  return { retry: { enabled: true, maxRetries: 2, provider: { maxRetries: 2 } } } as const;
}

/** Generated isolated Pi `settings.json` for a room or thread. */
export function piRoomSettings(options?: { model?: string }) {
  return {
    httpIdleTimeoutMs: 300_000,
    ...piRetrySettings(options),
    compaction: {
      modelOverrides: {
        'grunt/grunt': { ...GRUNT_PI_COMPACTION_OVERRIDE },
      },
    },
  };
}
