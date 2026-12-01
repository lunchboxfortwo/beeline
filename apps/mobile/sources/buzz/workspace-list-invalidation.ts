import type { MonolithSurfaceEvent } from '@/sync/transport/phone-live-events';

/** Only changes that can alter the server-owned Workspace list. */
export function invalidatesWorkspaceList(event: MonolithSurfaceEvent): boolean {
  const live = event.monolithLive;
  return live.type === 'workspace-changed' ||
    (live.type === 'invalidate' && live.roomId === '' &&
      ['reconnect', 'postgres:memberships', 'postgres:workspaces'].includes(live.reason));
}
