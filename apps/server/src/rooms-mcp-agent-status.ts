type Exec = (op: string, input: Record<string, unknown>) => Promise<unknown>;

/** Reads corner restore state enriched with live PR verdict and mergeability. */
export async function readCornerStatusWithVerdict(cornerId: string, exec: Exec) {
  const status = await exec('getCornerRestoreState', { cornerId }) as {
    lifecycle?: { pr?: { number?: number; mergeability?: string } & Record<string, unknown> } & Record<string, unknown>;
  } & Record<string, unknown>;
  const pr = status.lifecycle?.pr?.number;
  const verdict = pr
    ? await exec('getPrChecksStatus', { cornerId, pullRequest: pr }).catch(() => undefined) as
        ({ mergeability?: string } & Record<string, unknown>) | undefined
    : undefined;
  const lifecycle = status.lifecycle?.pr && verdict?.mergeability
    ? { ...status.lifecycle, pr: { ...status.lifecycle.pr, mergeability: verdict.mergeability } }
    : status.lifecycle;
  return { ...status, ...(lifecycle ? { lifecycle } : {}), ...(verdict ? { verdict } : {}) };
}
