import { useRef, useCallback, useMemo } from 'react';
import { Keyboard } from 'react-native';
import { YStack } from 'tamagui';
import { continuedSpeakerIds, ledgerSpeakerKey } from '@/buzz/ledger-attribution';
import { useCornerHeaderItem } from '@/buzz/use-room-corners';
import { projectActiveTurnStream } from '@/buzz/live-turn-stream';
import { resolvePendingAgentDisplay } from '@/buzz/agent-display';
import { resolveCornerViewAgentPubkey } from '@/buzz/corner-session';
import { sameStringSet, useStable } from '@/buzz/use-stable';
import { EmptyLedgerState, cornerNeedsStarter,  } from '@/components/buzz/EmptyLedgerState';
import { knownAgentPubkeysFor } from './chat-surface-values';
import type { useChatDesktopLayout } from './useChatDesktopLayout';
import type { useChatRoute } from './useChatRoute';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatComposerSuggestions } from './useChatComposerSuggestions';
import type { useChatRoster } from './useChatRoster';
import type { useChatComposerDraft } from './useChatComposerDraft';
import type { useChatRoomPresentation } from './useChatRoomPresentation';
import type { useChatHeader } from './useChatHeader';
import type { useChatComposerRefs } from './useChatComposerRefs';
import type { useChatActionState } from './useChatActionState';

type Props = Pick<ReturnType<typeof useChatDesktopLayout>, 'isCorner' | 'parentChannelId' | 'isArchived'> &
  Pick<ReturnType<typeof useChatRoute>, 'decodedId' | 'desktopExperience'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'roomClient' | 'roomSurface'> &
  Pick<ReturnType<typeof useChatComposerSuggestions>, 'messages' | 'activeAgentTurns'> &
  Pick<ReturnType<typeof useChatRoster>, 'agentByPubkey' | 'participantsHydrated'> &
  Pick<ReturnType<typeof useChatComposerDraft>, 'optimisticDeletes' | 'optimisticReactions'> &
  Pick<ReturnType<typeof useChatRoomPresentation>, 'viewerIsAgent'> &
  Pick<ReturnType<typeof useChatHeader>, 'emptyLedgerVariant' | 'displayRoomName' | 'roomName' | 'firstRoomAgent' | 'startCornerMessage' | 'starterPrompts' | 'starterIntro'> &
  Pick<ReturnType<typeof useChatComposerRefs>, 'focusComposer'> &
  Pick<ReturnType<typeof useChatActionState>, 'isDirectMessage'>;

export function useChatTranscriptProjection({
  isCorner, parentChannelId, decodedId, isArchived, roomClient, messages, agentByPubkey, roomSurface, activeAgentTurns, participantsHydrated, optimisticDeletes, optimisticReactions, desktopExperience, viewerIsAgent, emptyLedgerVariant, isDirectMessage, displayRoomName, roomName, firstRoomAgent, startCornerMessage, focusComposer, starterPrompts, starterIntro,
}: Props) {

  // The transcript is the composer's "outside": a tap on it puts the keyboard
  // away, the same as a drag (keyboardDismissMode on the list below). Kept
  // dependency-free so it never re-creates renderItem — see the memo note on
  // renderMessage.
  const dismissComposerKeyboard = useCallback(() => {
    Keyboard.dismiss();
  }, []);

  // The header reads this corner's row from the parent Room's corner record,
  // the same row the Corners screen and Room list paint. Live turns never pick the state.
  const cornerHeaderSource = useCornerHeaderItem(
    isCorner ? (parentChannelId ?? undefined) : undefined,
    decodedId,
    isArchived,
    roomClient,
  );

  const cornerAgentPubkey = useMemo(
    () =>
      resolveCornerViewAgentPubkey(
        messages,
        (pubkey) => agentByPubkey.has(pubkey),
        roomSurface?.cornerOpenerAgentId,
      ),
    [agentByPubkey, messages, roomSurface?.cornerOpenerAgentId],
  );

  // The projected owner stays stable while another agent works in the corner.
  // Transcript-derived identity fills in only before the server projection lands;
  // live-turn attribution remains with the actual worker.
  const cornerOwnerDisplay = cornerAgentPubkey
    ? resolvePendingAgentDisplay(
        cornerAgentPubkey,
        agentByPubkey.get(cornerAgentPubkey),
        participantsHydrated,
      )
    : undefined;

  const visibleMessages = useMemo(
    () => projectActiveTurnStream(messages, activeAgentTurns, isArchived).map((message) => {
      const id = message.relayId ?? message.id;
      if (optimisticDeletes[id])
        return { ...message, text: 'Deleting message…', deleted: true, isSystemNotice: true, systemEvent: undefined };
      const reactions = optimisticReactions[id];
      return reactions ? { ...message, reactions } : message;
    }),
    [activeAgentTurns, isArchived, messages, optimisticDeletes, optimisticReactions],
  );

  // Run boundaries still control compact continuation spacing and machine-row
  // folding. Ordinary prose always renders its own byline, even inside a run,
  // so every message remains independently attributable.
  const rawContinuedAttributionIds = useMemo(
    () =>
      new Set(
        continuedSpeakerIds(
          visibleMessages.map((message) => ({
            id: message.id,
            speaker: ledgerSpeakerKey(message, knownAgentPubkeysFor(agentByPubkey)),
            // A collapsed tool/thought run is mechanism, not prose: it may fold
            // into the voice above it, but the prose below it must re-announce
            // (its byline was never allowed to be spent on the tool block).
            isMachine: message.isAgentActivity,
            // A reply always re-announces its own speaker; see
            // `continuedSpeakerIds`'s `hasReplyReference` doc.
            hasReplyReference: Boolean(message.replyToId),
          })),
        ),
      ),
    [agentByPubkey, visibleMessages],
  );

  // renderItem consumes this set; preserve its identity across commits that
  // did not change any run boundary so rows are not rebuilt for nothing.
  const continuedAttributionIds = useStable(rawContinuedAttributionIds, sameStringSet);

  // Both phone (FlashList v2) and desktop (plain DOM) render chronologically
  // from oldest to newest.
  const desktopTranscript = desktopExperience;

  const transcriptMessages = visibleMessages;

  const showEmptyLedger = isCorner
    ? !viewerIsAgent && cornerNeedsStarter(transcriptMessages)
    : transcriptMessages.length === 0;

  const emptyLedger = showEmptyLedger ? (
    <YStack flexGrow={1}>
      <EmptyLedgerState
        variant={emptyLedgerVariant}
        name={isDirectMessage ? displayRoomName : isCorner ? undefined : roomName}
        agentHandle={isCorner ? firstRoomAgent?.handle : undefined}
        onPress={isCorner ? startCornerMessage : focusComposer}
        starterPrompts={starterPrompts}
        starterIntro={starterIntro}
      />
    </YStack>
  ) : null;

  // Landing retries can outlive the render that scheduled them. Read the
  // current chronological rows so arrivals during measurement cannot shift the
  // durable boundary away from the numeric index we retry.
  const transcriptMessagesRef = useRef(transcriptMessages);

  transcriptMessagesRef.current = transcriptMessages;
  return {
    desktopTranscript, transcriptMessagesRef, transcriptMessages, visibleMessages, cornerAgentPubkey, dismissComposerKeyboard, continuedAttributionIds, cornerOwnerDisplay, cornerHeaderSource, emptyLedger,
  };
}
