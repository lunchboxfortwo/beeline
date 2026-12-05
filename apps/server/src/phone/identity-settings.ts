import { externalFetch } from '../auth/external-fetch.js';
import type { PhoneContext } from './context.js';
import type { Input, Output } from './types.js';
import { phoneManagedIdentity } from './repositories.js';
import { phoneReadWorkspaces } from './workspaces.js';
import { phoneReadWorkbench } from './workbench-reads.js';

async function promotedDesktopSha(candidate?: string): Promise<string | undefined> {
  if (typeof candidate !== 'string' || candidate.length > 64) return;
  const stable = /^(v\d+\.\d+\.\d+)-rc\.[1-9]\d*$/.exec(candidate)?.[1];
  if (!stable) return;
  const response = await externalFetch(`https://usebeeline.app/dl/promotions/${candidate}.json`,
    {}, undefined, 3000);
  if (!response.ok) return;
  const record = await response.json() as Record<string, unknown> | null;
  if (record?.promotedFrom === candidate && record.version === stable &&
      typeof record.sourceSha === 'string' && /^[a-f0-9]{40}$/.test(record.sourceSha)) return record.sourceSha;
}

export async function phoneIdentitySettings(ctx: PhoneContext, input: Input<'readIdentitySettings'>,
  viewerId: string): Promise<Output<'readIdentitySettings'>> {
  const [identity, workspaces, desktopPromotionSha] = await Promise.all([
    phoneManagedIdentity(ctx, viewerId), phoneReadWorkspaces(ctx, viewerId),
    promotedDesktopSha(input.desktopCandidate).catch(() => undefined),
  ]);
  const selected = workspaces.workspaces.find(item => item.id === input.workspaceId) ?? workspaces.workspaces[0];
  return {
    identity, workspaces, ...(desktopPromotionSha ? { desktopPromotionSha } : {}),
    ...(selected ? { workbench: await phoneReadWorkbench(ctx, { workspaceId: selected.id }, viewerId)
      .catch(() => undefined) } : {}),
  };
}
