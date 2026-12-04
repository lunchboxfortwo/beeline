import React, { useContext } from 'react';
import type { RoomViewIdentity } from '@beeline/api-contract/phone';
import type { AgentPresentation } from '@/buzz/room-view-presentation';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
export { approvalDecisionNote } from './approval-decision-copy';
import { T, TintedName } from '@/ui/grammar';
import { identityNameInks } from '@/buzz/identity-mark';
import { XStack, YStack } from 'tamagui';
import { IdentityMark } from './IdentityMark';
import { TranscriptLine, type TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';
import { TranscriptCard, transcriptCardInGutter, type TranscriptCardProps } from './TranscriptCard';
import { LedgerEntryFrame } from './Ledger';

export function approvalAudience(owner: RoomViewIdentity | undefined, viewerPubkey?: string): string {
  return !owner || owner.pubkey === viewerPubkey ? 'for you' : `for @${(owner.handle ?? owner.name).replace(/^@/, '')}`;
}

/**
 * The host-permission anatomy shared by every agent approval (build spec,
 * chat-milo-cards): the asking agent's transcript line carries the reason as
 * its message, and the card under it holds the ask, its facts and Approve / Deny.
 * With `identityInCard`, the face and time move into the card instead: a byline
 * row while the ask is open, and the header of a settled record. In a
 * transcript row with a speaker gutter, the face is in the gutter and the
 * stamp is in the card head.
 */
export function AgentApprovalCard({ askingAgent, agent, body, cardBody, stamp, identityInCard = false, ...card }: Omit<TranscriptCardProps, 'identity'> & {
  askingAgent: RoomViewIdentity;
  agent?: AgentPresentation;
  /** Text inside the card itself (folded with its facts when `foldDetails`). */
  cardBody?: TranscriptCardProps['body'];
  identityInCard?: boolean;
}) {
  const inGutter = useContext(transcriptCardInGutter);
  const display = resolveAgentDisplayIdentity(askingAgent.pubkey, agent);
  const name = agent ? display.name : askingAgent.name;
  const mark = { seed: display.avatarSeed ?? askingAgent.pubkey,
    avatarUrl: display.avatarUrl ?? askingAgent.avatar, face: display.face ?? askingAgent.face };
  if (inGutter) {
    return (
      <AgentCardLine>
        {body ? <T v="body">{body}</T> : null}
        <TranscriptCard {...card} body={cardBody} stamp={stamp} />
      </AgentCardLine>
    );
  }
  if (identityInCard) {
    return (
      <AgentCardLine>
        {body ? <T v="body">{body}</T> : null}
        {card.tier === 'ask' ? (
          <TranscriptCard {...card} subline={undefined} body={cardBody}
            byline={
              <XStack gap="2" alignItems="center">
                <IdentityMark seed={mark.seed} kind="agent" face={mark.face} avatarUrl={mark.avatarUrl} name={name} size={26} />
                <TintedName tint={identityNameInks(mark.seed, 'agent')} numberOfLines={1} testID="approval-byline-name">{name}</TintedName>
                <T v="meta" color="secondary" numberOfLines={1} flex={1} minWidth={0}>{card.subline}</T>
                {stamp ? <T v="meta" color="secondary">{stamp}</T> : null}
              </XStack>
            } />
        ) : (
          <TranscriptCard {...card} subline={undefined} body={cardBody} stamp={stamp}
            identity={<IdentityMark seed={mark.seed} kind="agent" face={mark.face} avatarUrl={mark.avatarUrl} name={name} size={26} />} />
        )}
      </AgentCardLine>
    );
  }
  return (
    <AgentCardLine sender={{
      name,
      stamp: stamp ?? '',
      mark: { kind: 'agent', ...mark },
    }}>
      {body ? <T v="body">{body}</T> : null}
      <TranscriptCard {...card} body={cardBody} />
    </AgentCardLine>
  );
}

/**
 * A card in its asking agent's transcript line, spaced like a message that
 * opens a sender group. With `gutter`, the row is a card on the prose column:
 * the author's face alone in the speaker gutter, and the card carries its own
 * stamp. A card that continues its speaker's run has an empty gutter and the
 * 12 px same-speaker gap.
 */
export function AgentCardLine({ sender, gutter = false, continued = false, precededByDayCaption = false, children }: {
  sender?: TranscriptSender;
  gutter?: boolean;
  continued?: boolean;
  /** The day caption already gives the row its top air. */
  precededByDayCaption?: boolean;
  children: React.ReactNode;
}) {
  // Inside a gutter row the row already gives the card its gutter and rhythm.
  const inGutter = useContext(transcriptCardInGutter);
  if (gutter) {
    return (
      <LedgerEntryFrame hasByline={!continued} bylineLine={false} precededByDayCaption={precededByDayCaption}>
        <TranscriptLine sender={continued ? undefined : sender} faceOnly>
          <transcriptCardInGutter.Provider value>{children}</transcriptCardInGutter.Provider>
        </TranscriptLine>
      </LedgerEntryFrame>
    );
  }
  if (inGutter) return <YStack minWidth={0} gap="2">{children}</YStack>;
  return (
    <YStack width="100%" minWidth={0} paddingTop="6" paddingBottom="2">
      <TranscriptLine sender={sender}>{children}</TranscriptLine>
    </YStack>
  );
}
