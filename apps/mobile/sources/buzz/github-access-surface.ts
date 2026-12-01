import { useMemo } from 'react';
import type { GitHubInstallation } from '@beeline/api-contract/phone';
import type { RepoCandidate } from './room-repo-picker';
import type { MonolithRigTransport } from '@/sync/transport';
import { mobileSurfaceCache, surfaceAddress } from './surface-storage';
import { useSurfaceSnapshot } from './use-shared-surface';
import { sharedLiveConnection } from '@/sync/transport/live-connection';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';

export type GitHubInstallationAccess = GitHubInstallation;

export type GitHubAccessView = { installed: boolean; installations: GitHubInstallationAccess[];
  candidates: RepoCandidate[]; githubReconnectNeeded: boolean };
type GitHubAccessScope = { relay: string; viewer: string };
const guard = (value: unknown): value is GitHubAccessView => Boolean(value && typeof value === 'object' &&
  Array.isArray((value as GitHubAccessView).installations) &&
  Array.isArray((value as GitHubAccessView).candidates));
const address = ({ relay, viewer }: GitHubAccessScope) =>
  surfaceAddress(relay, viewer, '/github/repositories');
const held = new Map<string, { transport: MonolithRigTransport; scope: GitHubAccessScope }>();
let stopLive: (() => void) | undefined;
let starting = false;
subscribeClientReset(() => { held.clear(); stopLive?.(); stopLive = undefined; starting = false; });
function hold(transport: MonolithRigTransport, scope: GitHubAccessScope) {
  held.set(`${scope.relay}\u0000${scope.viewer}`, { transport, scope });
  if (stopLive || starting) return;
  starting = true;
  const generation = clientResetGeneration();
  void sharedLiveConnection().register([], (event) => {
    const live = event.monolithLive;
    const reconnect = live.type === 'invalidate' && live.roomId === '' && live.reason === 'reconnect';
    const catalogChanged = live.type === 'resource-change' && live.resource === 'workbench';
    if (!reconnect && !catalogChanged) return;
    for (const owner of held.values())
      void mobileSurfaceCache.fetch(address(owner.scope), guard,
        () => owner.transport.workspaceGitHubAccess({ refresh: reconnect })).catch(() => undefined);
  }).then((stop) => { if (generation !== clientResetGeneration()) stop();
    else { starting = false; stopLive = stop; } },
    () => { if (generation === clientResetGeneration()) starting = false; });
}

export function useGitHubAccess(scope: GitHubAccessScope | null): GitHubAccessView | null {
  const key = scope && `${scope.relay}\u0000${scope.viewer}`;
  const selected = useMemo(() => scope ? address(scope) : null, [key]);
  return useSurfaceSnapshot(selected, guard);
}

export async function readGitHubAccess(
  transport: MonolithRigTransport, scope: GitHubAccessScope, refresh = false,
): Promise<GitHubAccessView> {
  hold(transport, scope);
  const key = address(scope);
  const generation = clientResetGeneration();
  if (!refresh) {
    const held = await mobileSurfaceCache.read(key, guard);
    if (held) return held;
  }
  // Start GitHub once per opening. Its latency must not hold the latest
  // server-stored catalog behind an older device snapshot.
  let fresh = transport.workspaceGitHubAccess({ refresh });
  if (refresh) {
    const cached = transport.workspaceGitHubAccess({ refresh: false });
    fresh = fresh.catch(() => cached);
    await mobileSurfaceCache.fetch(key, guard,
      () => Promise.race([cached, fresh])).catch(() => undefined);
  }
  if (generation !== clientResetGeneration()) throw new Error('GitHub access response was superseded');
  const answer = await mobileSurfaceCache.fetch(key, guard, () => fresh).catch(error => {
    const held = mobileSurfaceCache.peek(key, guard);
    if (held) return held;
    throw error;
  });
  if (answer) return answer;
  const held = mobileSurfaceCache.peek(key, guard);
  if (held) return held;
  throw new Error('GitHub access response was superseded');
}

export async function updateGitHubAccess(scope: GitHubAccessScope, change: (current: GitHubAccessView) => GitHubAccessView) {
  const key = address(scope);
  const held = mobileSurfaceCache.peek(key, guard);
  if (held) await mobileSurfaceCache.write(key, change(held), guard);
}

export async function writeGitHubAccess(scope: GitHubAccessScope, value: GitHubAccessView) {
  await mobileSurfaceCache.write(address(scope), value, guard);
}
