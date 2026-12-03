import { useMemo } from 'react';
import { isRoomView } from '@beeline/api-contract/phone';
import { peekBuzzViewerContext } from '@/auth/buzz-identity-storage';
import { useSurfaceSnapshot } from './use-shared-surface';
import { surfaceAddress } from './surface-storage';

/** The pane already owns the opened session. Pick up newer card state from its parent when held. */
export function useDesktopParentRoom(needed: boolean, parentId: string | undefined) {
  const viewer = peekBuzzViewerContext();
  const origin = viewer?.relayUrl;
  const pubkey = viewer?.viewerPubkey;
  const address = useMemo(() => needed && parentId && origin && pubkey
    ? surfaceAddress(origin, pubkey, `/room/${parentId}`) : null, [needed, parentId, origin, pubkey]);
  return useSurfaceSnapshot(address, isRoomView);
}
