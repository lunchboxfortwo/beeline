import { useEffect, useRef } from 'react';
import { subscribeClientReset } from '@/sync/client-reset';

const rooms = new Map<string, Set<string>>();
subscribeClientReset(() => rooms.clear());

/** Decide once per row identity, including when FlashList recycles its host. */
export function useMessageReveal(roomId = '', id: string | undefined, enabled: boolean, seen = enabled) {
  const decision = useRef<{ roomId: string; id?: string; animate: boolean } | null>(null);
  if (!decision.current || decision.current.id !== id || decision.current.roomId !== roomId) {
    decision.current = { roomId, id, animate: enabled && (!id || !rooms.get(roomId)?.has(id)) };
  }
  useEffect(() => {
    if (!id || !seen) return;
    let played = rooms.get(roomId);
    if (!played) {
      played = new Set();
      rooms.set(roomId, played);
    }
    played.add(id);
  }, [roomId, id, seen]);
  return decision.current.animate;
}
