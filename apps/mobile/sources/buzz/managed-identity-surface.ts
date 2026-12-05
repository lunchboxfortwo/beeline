import { deviceTimeZone } from '@beeline/api-contract/report-time';
import { receiveReaderZone } from './report-time';
import type { ManagedIdentityResult, PhoneOperationMap, PushLevel } from '@beeline/api-contract/phone';
import { isWorkspaceListView, type RoomViewIdentity } from '@beeline/api-contract/phone';
import { getEffectiveRelayUrl, loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';
import { clientResetGeneration } from '@/sync/client-reset';
import { projectWorkbenchDisplay } from '@beeline/api-contract/workbench';
import { isWorkbenchView } from './workbench-surface';
import { mobileSurfaceCache, surfaceAddress } from './surface-storage';

export const isManagedIdentity = (value: unknown): value is ManagedIdentityResult => {
  if (!value || typeof value !== 'object') return false;
  const result = value as Partial<ManagedIdentityResult>;
  return (
    typeof result.personId === 'string' && typeof result.name === 'string' &&
    typeof result.pushLevel === 'string' &&
    (result.speakingSpeed === undefined || result.speakingSpeed === 1.15 ||
      result.speakingSpeed === 1.3 || result.speakingSpeed === 1.5) &&
    (result.providers === undefined ||
      (Array.isArray(result.providers) &&
        result.providers.every(
          (link) =>
            link &&
            (link.provider === 'github' || link.provider === 'google') &&
            typeof link.reconnect === 'boolean' &&
            (link.login === undefined || typeof link.login === 'string'),
        )))
  );
};

async function scope() {
  const [identity, relay] = await Promise.all([loadBuzzIdentity(), getEffectiveRelayUrl()]);
  if (!identity) throw new Error('Identity unavailable');
  return { relay, pubkey: identity.publicKey };
}

export async function readManagedIdentity(reconcile = false): Promise<ManagedIdentityResult> {
  const generation = clientResetGeneration();
  const { relay, pubkey } = await scope();
  const address = surfaceAddress(relay, pubkey, '/identity/managed');
  if (!reconcile) {
    const held = await mobileSurfaceCache.read(address, isManagedIdentity);
    if (held) return held;
  }
  const result = await mobileSurfaceCache.fetch(address, isManagedIdentity, () =>
    monolithPhoneOperation('getManagedIdentity', {}));
  if (result) {
    if (generation === clientResetGeneration() && result.personId === pubkey) receiveReaderZone(result.timeZone);
    return result;
  }
  const held = mobileSurfaceCache.peek(address, isManagedIdentity);
  if (held) return held;
  throw new Error('Managed identity response was superseded');
}

export async function publishManagedIdentity(result: ManagedIdentityResult): Promise<void> {
  const { relay, pubkey } = await scope();
  if (pubkey !== result.personId) return;
  receiveReaderZone(result.timeZone);
  await mobileSurfaceCache.write(surfaceAddress(relay, pubkey, '/identity/managed'),
    result, isManagedIdentity);
}

/** One wire envelope feeds the existing owners; no route retains the envelope. */
const settingsReads = new Map<string, Promise<PhoneOperationMap['readIdentitySettings']['output']>>();
export async function readIdentitySettings(workspaceId?: string, desktopCandidate?: string) {
  const { relay, pubkey } = await scope();
  const identityAddress = surfaceAddress(relay, pubkey, '/identity/managed');
  const workspacesAddress = surfaceAddress(relay, pubkey, '/workspaces');
  // Paint held snapshots through the registry, but reconcile on every Settings visit.
  // A complete cached envelope can still predate a profile change on another device.
  const key = `${relay}\u0000${pubkey}\u0000${workspaceId ?? ''}\u0000${desktopCandidate ?? ''}`;
  let pending = settingsReads.get(key);
  if (!pending) {
    const generation = clientResetGeneration();
    pending = (async () => {
      const held = await mobileSurfaceCache.read(identityAddress, isManagedIdentity);
      if (held && generation === clientResetGeneration()) receiveReaderZone(held.timeZone);
      let result = await monolithPhoneOperation('readIdentitySettings',
        { ...(workspaceId ? { workspaceId } : {}), ...(desktopCandidate ? { desktopCandidate } : {}) });
      // An absent field identifies an older server. Only a null field needs seeding.
      if (result.identity.timeZone === null && generation === clientResetGeneration()) {
        const seeded = await monolithPhoneOperation('updateIdentityTimeZone', {
          timeZone: deviceTimeZone(), seed: true,
        });
        result = { ...result, identity: seeded };
      }
      if (generation !== clientResetGeneration()) throw new Error('Settings answer superseded');
      receiveReaderZone(result.identity.timeZone);
      await Promise.all([
        mobileSurfaceCache.write(identityAddress, result.identity, isManagedIdentity),
        mobileSurfaceCache.write(workspacesAddress, result.workspaces, isWorkspaceListView),
      ]);
      const selected = result.workspaces.workspaces.find((item) => item.id === workspaceId) ??
        result.workspaces.workspaces[0];
      if (selected && result.workbench) {
        const scope = { workspaceId: selected.id, viewerId: pubkey };
        const view = projectWorkbenchDisplay(result.workbench, pubkey);
        const address = surfaceAddress(relay, pubkey, '/workspace/:id/workbench', scope);
        await mobileSurfaceCache.write(address, view, isWorkbenchView);
      }
      return result;
    })().finally(() => { settingsReads.delete(key); });
    settingsReads.set(key, pending);
  }
  return pending;
}

/** Apply an authoritative live identity delta to the held settings projection. */
export async function applyManagedIdentityLive(person: RoomViewIdentity, pushLevel?: PushLevel) {
  const { relay, pubkey } = await scope();
  if (person.pubkey !== pubkey) return;
  const address = surfaceAddress(relay, pubkey, '/identity/managed');
  const held = mobileSurfaceCache.peek(address, isManagedIdentity);
  if (!held) return;
  const { avatar: _avatar, ...rest } = held;
  await mobileSurfaceCache.write(address, { ...rest, name: person.name,
    ...(person.avatar !== undefined ? { avatar: person.avatar } : {}),
    ...(person.handle ? { handle: person.handle } : {}),
    ...(person.face ? { face: person.face } : {}),
    ...(pushLevel ? { pushLevel } : {}) }, isManagedIdentity);
}
