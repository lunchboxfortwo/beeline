import { useRef } from 'react';
import { router } from 'expo-router';
import type { Identity } from '@/auth/buzz-identity-storage';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { navigateToRoom } from '@/buzz/corner-navigation';
import { prefetchDirectMessageOpen, prefetchRoomOpen } from '@/push/push-room-prefetch';
import { MonolithRigTransport } from '@/sync/transport';

export function useAgentProfileMessage(
  identity: Identity | null,
  workspaceId: string | undefined,
  setError: (error: string | null) => void,
) {
  // A ref stops a second tap without rendering the profile on the way out.
  const messagingRef = useRef(false);
  return async (pubkey: string) => {
    if (!identity || !workspaceId || pubkey === identity.publicKey || messagingRef.current) return;
    messagingRef.current = true;
    setError(null);
    try {
      const known = prefetchDirectMessageOpen(workspaceId, pubkey);
      if (known) {
        navigateToRoom(router, known);
        return;
      }
      const room = await new MonolithRigTransport(identity).resolveDirectMessage(workspaceId, pubkey);
      prefetchRoomOpen(room.channelId);
      navigateToRoom(router, room.channelId);
    } catch (reason) {
      setError(appErrorCopy(reason, 'Could not open message.'));
    } finally {
      messagingRef.current = false;
    }
  };
}
