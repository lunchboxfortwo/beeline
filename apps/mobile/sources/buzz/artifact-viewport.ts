import { useCallback, useContext, useSyncExternalStore } from 'react';
import { TranscriptRowIdentity } from './transcript-row-identity';

type Owner = { ids: ReadonlySet<string>; active: boolean };

function createViewport() {
  const owners = new Map<string, Owner>();
  const listeners = new Map<string, Set<() => void>>();
  const visible = (id: string) => [...owners.values()].some(owner => owner.active && owner.ids.has(id));

  function change(owner: string, next: Owner): void {
    const previous = owners.get(owner);
    const changed = new Set([...(previous?.ids ?? []), ...next.ids]);
    const before = new Map([...changed].map(id => [id, visible(id)]));
    owners.delete(owner);
    owners.set(owner, next);
    for (const id of changed) {
      if (before.get(id) === visible(id)) continue;
      for (const listener of listeners.get(id) ?? []) listener();
    }
    if (owners.size > 128) {
      for (const [key, value] of owners) {
        if (owners.size <= 128) break;
        if (!value.active) owners.delete(key);
      }
    }
  }

  return {
    visible,
    observe(owner: string, ids: readonly string[]) {
      change(owner, { ids: new Set(ids), active: owners.get(owner)?.active ?? false });
    },
    setActive(owner: string, active: boolean) {
      change(owner, { ids: owners.get(owner)?.ids ?? new Set(), active });
    },
    subscribe(id: string, listener: () => void) {
      const entry = listeners.get(id) ?? new Set();
      entry.add(listener);
      listeners.set(id, entry);
      return () => {
        entry.delete(listener);
        if (!entry.size) listeners.delete(id);
      };
    },
  };
}

const artifactViewport = createViewport();
const attachmentViewport = createViewport();

/** Existing actual native/desktop viewport owner supplies row identities.
 * These local ids never become server subscriptions or cache inventories.
 */
export const observeArtifactRows = artifactViewport.observe;
export const observeAttachmentRows = attachmentViewport.observe;

export function setArtifactViewportActive(owner: string, active: boolean): void {
  artifactViewport.setActive(owner, active);
  attachmentViewport.setActive(owner, active);
}

export function useArtifactRowVisible(messageId: string, enabled: boolean, kind: 'artifact' | 'attachment' = 'artifact'): boolean {
  const viewport = kind === 'attachment' ? attachmentViewport : artifactViewport;
  const rowKey = useContext(TranscriptRowIdentity);
  const id = kind === 'attachment' ? rowKey ?? messageId : messageId;
  const subscribe = useCallback((listener: () => void) => {
    if (!enabled) return () => {};
    return viewport.subscribe(id, listener);
  }, [id, enabled, viewport]);
  const snapshot = useCallback(() => enabled && viewport.visible(id), [id, enabled, viewport]);
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
