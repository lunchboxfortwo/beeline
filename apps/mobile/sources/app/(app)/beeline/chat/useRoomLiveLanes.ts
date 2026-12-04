import { useCallback, useMemo, useRef, useState } from 'react';
import { readActiveToolStep, type LiveOverlay } from '@beeline/api-contract/helper-overlay';
import type { RoomView } from '@beeline/api-contract/phone';
import { mergeAgentPresence, type RoomAgentPresence } from '@/buzz/agent-presence';
import { liveDraftRowId } from '@/buzz/draft-settle';
import { applyLiveOverlayStructure, createLiveDraftDrainStore, liveDraftDrainKey } from '@/buzz/live-draft-drain';
import { seedOpeningPresences } from '@/buzz/room-live-state';
import type { LiveWireEvent } from '@/sync/transport/phone-live-events';

// Seconds, not whole seconds: two turns starting a few hundred milliseconds
// apart keep their start order.
const liveLaneStamp = () => Date.now() / 1000;

/** The live lane one frame opens, updates or closes, if it is one. */
export function liveOverlayFrom(live: LiveWireEvent): LiveOverlay | null {
  if (!('roomId' in live)) return null;
  switch (live.type) {
    case 'presence':
      return { kind: 'presence', key: `presence:${live.agentId}:${live.roomId}`, agentPubkey: live.agentId,
        status: live.status, createdAt: live.observedAt, ...(live.held === true ? { held: true } : {}) };
    case 'draft': {
      const activeTool = readActiveToolStep(live.overlayV1?.activeTool);
      return { kind: 'draft', key: `draft:${live.agentId}:${live.turnId}`, stableId: liveDraftRowId(live.agentId, live.turnId),
        agentPubkey: live.agentId, requestId: live.turnId, text: live.text, ...(activeTool ? { activeTool } : {}),
        closed: false, createdAt: liveLaneStamp() };
    }
    case 'thought':
      return { kind: 'thought', key: `thought:${live.agentId}:${live.turnId}`, agentPubkey: live.agentId,
        sessionId: live.turnId, text: live.text, closed: false, createdAt: liveLaneStamp() };
    case 'retract':
      return live.kind === 'draft'
        ? { kind: 'draft', key: `draft:${live.agentId}:${live.turnId}`, stableId: liveDraftRowId(live.agentId, live.turnId),
            agentPubkey: live.agentId, requestId: live.turnId, closed: true, createdAt: liveLaneStamp() }
        : { kind: 'thought', key: `thought:${live.agentId}:${live.turnId}`, agentPubkey: live.agentId,
            sessionId: live.turnId, closed: true, createdAt: liveLaneStamp() };
    default:
      return null;
  }
}

/** A Room visit's agent presence and its draft and thought lanes. */
export function useRoomLiveLanes(channelId: string, scope: string | null, openingView: RoomView | undefined) {
  const liveDraftStore = useMemo(() => createLiveDraftDrainStore(), [channelId]);
  const [liveOverlays, setLiveOverlays] = useState<readonly LiveOverlay[]>([]);
  const overlaysRef = useRef(liveOverlays);
  overlaysRef.current = liveOverlays;
  const [heartbeatPresences, setPresences] = useState(() => seedOpeningPresences(scope, openingView));
  const [presenceNow, setPresenceNow] = useState(Date.now());

  const applyAgentPresence = useCallback((presence: RoomAgentPresence) => {
    setPresences((current) => mergeAgentPresence(current, presence));
    setPresenceNow(Date.now());
  }, []);

  const lanes = useMemo(() => {
    const clear = () => {
      for (const overlay of overlaysRef.current) {
        if (overlay.kind === 'draft') liveDraftStore.remove(liveDraftDrainKey(overlay.agentPubkey, overlay.requestId));
      }
      overlaysRef.current = [];
    };
    return {
      /** Drop the visit's drafts without a render (unmount). */
      clear,
      reset() {
        clear();
        setLiveOverlays([]);
        setPresences({});
      },
      seed(presences: Record<string, RoomAgentPresence>) {
        setPresences(presences);
        setPresenceNow(Date.now());
      },
      apply(overlay: LiveOverlay) {
        if (overlay.kind === 'presence') {
          applyAgentPresence({ agentPubkey: overlay.agentPubkey, status: overlay.status, observedAt: overlay.createdAt,
            ...(overlay.held ? { held: true } : {}) });
          return;
        }
        // A cumulative draft arrival changes only the keyed drain queue; React
        // state changes once to open or close a lane, never for text.
        const next = applyLiveOverlayStructure(overlaysRef.current, overlay, liveDraftStore);
        if (next === overlaysRef.current) return;
        overlaysRef.current = next;
        setLiveOverlays(next);
      },
    };
  }, [applyAgentPresence, liveDraftStore]);

  return { liveDraftStore, liveOverlays, heartbeatPresences, presenceNow, setPresenceNow, lanes };
}
