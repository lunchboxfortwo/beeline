import { useEffect, useRef, useSyncExternalStore } from 'react';
import { sharedLiveConnection } from '@/sync/transport/live-connection';

export function useArtifactRecoveryGeneration(): number {
  const connection = sharedLiveConnection();
  return useSyncExternalStore(listener => connection.subscribeConnected(listener),
    () => connection.commandState().generation, () => 0);
}

/** Consume a pending reread once on confirmed connection recovery. */
export function useArtifactRecoveryRead() {
  const recovery = useArtifactRecoveryGeneration();
  const reread = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    const read = reread.current;
    reread.current = undefined;
    read?.();
  }, [recovery]);
  return reread;
}
