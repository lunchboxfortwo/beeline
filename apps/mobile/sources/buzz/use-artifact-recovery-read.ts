import { useEffect, useRef } from 'react';
import { useArtifactRecoveryGeneration } from './use-artifact-recovery';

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
