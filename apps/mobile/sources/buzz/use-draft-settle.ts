import { useContext, useEffect, useRef } from 'react';
import { draftRequestId, provisionalDraftKey } from './draft-settle';
import { RoomPresentationContext } from './room-presentation-context';
import type { ChatDisplayMessage } from './room-view-presentation';
import { TranscriptRowPartContext } from './transcript-row-part';

/**
 * A live draft remembers what the reader is shown while the turn writes,
 * under the turn's own request id; the durable reply collects it once to fade
 * out of it (C98). Only the row that draws the body does either: a split
 * row's head row draws the byline alone and must not spend the hand-off.
 */
export function useDraftSettle(message: ChatDisplayMessage, isAgent: boolean): string | undefined {
  const liveDraftDrainStore = useContext(RoomPresentationContext);
  const head = useContext(TranscriptRowPartContext) === 'head';
  const draftKey =
    !head && message.pubkey && (message.agentMessageDraft || message.agentMessageDraftKey)
      ? draftRequestId(message.id)
      : undefined;
  useEffect(() => {
    if (!draftKey || !message.pubkey) return;
    const text =
      message.agentMessageDraft ??
      (message.agentMessageDraftKey
        ? liveDraftDrainStore.getReceived(message.agentMessageDraftKey)
        : '');
    if (!text) return;
    liveDraftDrainStore.rememberProvisionalDraft(provisionalDraftKey(message.pubkey, draftKey), text);
  }, [draftKey, liveDraftDrainStore, message.agentMessageDraft, message.agentMessageDraftKey, message.pubkey]);
  // Spent once per settled reply, and decided once per mounted row: a
  // re-render mid-transition must not restart or cancel the dissolve.
  const settleRef = useRef<{ id: string; text?: string } | null>(null);
  if (!head && settleRef.current?.id !== message.id) {
    settleRef.current = { id: message.id, text:
      isAgent && message.requestId && message.pubkey && !message.isAgentActivity
        ? liveDraftDrainStore.takeProvisionalDraft(provisionalDraftKey(message.pubkey, message.requestId))
        : undefined };
  }
  return settleRef.current?.text || undefined;
}
