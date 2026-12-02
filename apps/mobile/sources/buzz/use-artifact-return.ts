import { useCallback, useRef } from 'react';
import { useFocusEffect } from '@react-navigation/native';

import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { hostRowIndex } from './room-message-store';

/** Keep a code reader's originating row restorable across route focus changes. */
export function useArtifactReturn({
  transcriptMessages,
  hostIds,
  onScroll,
}: {
  transcriptMessages: readonly ChatDisplayMessage[];
  hostIds: ReadonlyMap<string, string>;
  onScroll(index: number, viewPosition: number): void;
}): (messageId: string) => void {
  const returnMessageIdRef = useRef<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      const messageId = returnMessageIdRef.current;
      if (!messageId) return;
      const index = hostRowIndex(transcriptMessages, hostIds, messageId);
      if (index >= 0) {
        returnMessageIdRef.current = null;
        onScroll(index, 0.5);
      }
    }, [hostIds, onScroll, transcriptMessages]),
  );

  return useCallback((messageId: string) => {
    returnMessageIdRef.current = messageId;
  }, []);
}
