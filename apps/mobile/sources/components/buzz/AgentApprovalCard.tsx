import React from 'react';
import type { RoomViewIdentity } from '@beeline/api-contract/phone';
import type { AgentPresentation } from '@/buzz/room-view-presentation';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
export { approvalDecisionNote } from './approval-decision-copy';
import { T, TintedName } from '@/ui/grammar';
import { identityNameInks } from '@/buzz/identity-mark';
import { XStack, YStack } from 'tamagui';
import { IdentityMark } from './IdentityMark';
import { TranscriptLine, type TranscriptSender } from '@/ui/screens/transcript/TranscriptLine';
import { TranscriptCard, type TranscriptCardProps } from './TranscriptCard';

export function approvalAudience(owner: RoomViewIdentity | undefined, viewerPubkey?: string): string {
  return !owner || owner.pubkey === viewerPubkey ? 'for you' : `for @${(owner.handle ?? owner.name).replace(/^@/, '')}`;
}

/**
 * The host-permission anatomy shared by every agent approval (build spec,
 * chat-milo-cards): the asking agent's transcript line carries the reason as
 * its message, and the card under it holds the ask, its facts and Approve / Deny.
 * With `identityInCard`, the face and time move into the card instead: a byline
 * row while the ask is open, and the header of a settled record.
 */
export function AgentApprovalCard({ askingAgent, agent, body, cardBody, stamp, identityInCard = false, ...card }: Omit<TranscriptCardProps, 'identity'> & {
  askingAgent: RoomViewIdentity;
  agent?: AgentPresentation;
  /** Text inside the card itself (folded with its facts when `foldDetails`). */
  cardBody?: TranscriptCardProps['body'];
  identityInCard?: boolean;
}) {
  const display = resolveAgentDisplayIdentity(askingAgent.pubkey, agent);
  const name = agent ? display.name : askingAgent.name;
  const mark = { seed: display.avatarSeed ?? askingAgent.pubkey,
    avatarUrl: display.avatarUrl ?? askingAgent.avatar, face: display.face ?? askingAgent.face };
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

/** A card in its asking agent's transcript line, spaced like a message that opens a sender group. */
export function AgentCardLine({ sender, children }: { sender?: TranscriptSender; children: React.ReactNode }) {
  return (
    <YStack width="100%" minWidth={0} paddingTop="6" paddingBottom="2">
      <TranscriptLine sender={sender}>{children}</TranscriptLine>
    </YStack>
  );
}
