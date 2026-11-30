import type { MediaLink } from '@beeline/api-contract/media-metadata';
import { subscribeClientReset } from '@/sync/client-reset';
import { monolithPhoneOperation } from '@/sync/transport/monolith-operation';

export type MediaCacheBoundary = Readonly<{ kind: 'identity' }>;

const listeners = new Set<(event: MediaCacheBoundary) => void>();
let epoch = 0;

export function mediaCacheSessionEpoch(): number {
  return epoch;
}

export function requestMediaLink(objectId: string): Promise<MediaLink> {
  return monolithPhoneOperation('readMediaLink', { objectId });
}

export function requestMediaPlayback(objectId: string): Promise<MediaLink> {
  return monolithPhoneOperation('readMediaPlayback', { objectId });
}

export function subscribeMediaCacheBoundary(listener: (event: MediaCacheBoundary) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

subscribeClientReset(() => {
  epoch++;
  for (const listener of listeners) listener({ kind: 'identity' });
});
