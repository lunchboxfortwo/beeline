import { approvalSentence } from '@beeline/api-contract/phone';
import React from 'react';
import { YStack } from 'tamagui';
import { T } from '@/ui/grammar';
import { RequestMedia } from '@/ui/screens/transcript/cards/RequestMedia';
import { AGENT_GRANT_VERBS, grantPresentation } from '@beeline/api-contract/agent-grants';
import { THREAD_GRANT_SETTLED_LABEL, threadGrantChoiceLine } from '@beeline/api-contract/agent-grant-views';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { ledgerStamp } from '@/buzz/relative-time';
import { AgentApprovalCard, approvalAudience, approvalDecisionNote } from './AgentApprovalCard';
import { approvalDecisionTone } from './approval-decision-copy';
import { type TranscriptCardAction } from './TranscriptCard';

export type GrantDecision = 'always' | 'once' | 'deny' | 'thread';

export interface GrantRequestCardProps {
  message: ChatDisplayMessage;
  agent?: AgentPresentation;
  viewerIsAgent: boolean;
  viewerPubkey: string;
  /** The server's Workspace owner/admin decision (`viewer.permissions.manage`). */
  viewerCanManageWorkspace?: boolean;
  actionId: string | null;
  onDecision(grantId: string, decision: GrantDecision): void;
  onOpenSource?(roomId: string, messageId: string): void;
}

/**
 * Whether this viewer is the request's target: the one person (or, for a
 * repository, a Workspace manager) who can answer it. The server enforces the
 * same rule on every decision (`phoneRequireGrantAuthority`).
 */
export function canDecideGrantRequest(
  request: NonNullable<ChatDisplayMessage['grantRequest']>,
  viewerPubkey: string,
  viewerIsAgent: boolean,
  viewerCanManageWorkspace: boolean,
): boolean {
  if (viewerIsAgent) return false;
  if (request.grants.every((grant) => grant.kind === 'repository')) return viewerCanManageWorkspace;
  if (request.grants.every((grant) => grant.kind === 'shared_asset'))
    return viewerCanManageWorkspace || viewerPubkey === request.owner.pubkey;
  return viewerPubkey === request.owner.pubkey;
}

/** One grant request across DMs, Rooms, System, web and desktop. */
export const GrantRequestCard = React.memo(function GrantRequestCard({
  message,
  agent,
  viewerIsAgent,
  viewerPubkey,
  viewerCanManageWorkspace = false,
  actionId,
  onDecision,
  onOpenSource,
}: GrantRequestCardProps) {
  const request = message.grantRequest!;
  const repositoryRequest = request.grants.every((grant) => grant.kind === 'repository');
  const sharedAssetRequest = request.grants.every((grant) => grant.kind === 'shared_asset');
  const canDecide = canDecideGrantRequest(request, viewerPubkey, viewerIsAgent, viewerCanManageWorkspace);
  const anyPending = request.grants.some((grant) => grant.status === 'pending');
  return (
    <YStack testID={`grant-request-${anyPending ? 'pending' : 'settled'}`}>
      {request.grants.map((grant) => {
        const script = grant.script?.contents ?? (grant.kind === 'command' ? grant.target : undefined);
        const { purpose, facts } = grantPresentation(grant);
        const threadApproved = grant.status === 'approved' && grant.scope === 'thread';
        const scope = grant.status === 'once' ? 'Once' : grant.status === 'approved' && !threadApproved ? 'Always' : undefined;
        const busy = actionId === grant.grantId;
        const pendingGrant = grant.status === 'pending';
        const verb = grant.kind === 'command' ? `Run a ${grant.script ? 'script' : 'command'}` : `${grant.kind === 'mcp' && grant.target.startsWith('connection-install:') ? 'Connect' : AGENT_GRANT_VERBS[grant.kind]} ${grant.appName ?? grant.target}`;
        // An agent-written action is the short label; the full sentence moves into Details.
        const title = grant.action ?? approvalSentence(verb, purpose);
        const details = grant.action && purpose ? approvalSentence(grant.action, purpose) : purpose;
        // What the grant can do stays in view while the ask is open; the full Can fact stays in Details.
        const risk = pendingGrant ? facts.find((fact) => fact.label === 'Can')?.value : undefined;
        // A command asked from an open thread offers "This thread"; workspace-wide Always moves into Details.
        // Without the machine's name the card cannot say where, so the choice is withheld.
        const machine = grant.machine?.trim();
        const thread = pendingGrant && canDecide && grant.kind === 'command' && machine ? grant.thread : undefined;
        const threadLine = thread && machine
          ? threadGrantChoiceLine({ agentName: request.agent.handle ?? request.agent.name, machine, thread })
          : undefined;
        const always: TranscriptCardAction = {
          label: grant.kind === 'command' ? 'Always' : 'Approve',
          primary: !thread,
          secondary: Boolean(thread),
          disabled: actionId !== null,
          loading: busy && !thread,
          onPress: () => onDecision(grant.grantId, 'always'),
          testID: `grant-${grant.grantId}-always`,
          inDetails: Boolean(thread),
        };
        const actions: TranscriptCardAction[] =
          pendingGrant && canDecide
            ? [
                thread
                  ? {
                      label: 'This thread',
                      primary: true,
                      disabled: actionId !== null,
                      loading: busy,
                      onPress: () => onDecision(grant.grantId, 'thread'),
                      testID: `grant-${grant.grantId}-thread`,
                    }
                  : always,
                ...(thread ? [always] : []),
                ...(!sharedAssetRequest ? [{
                  label: 'Once',
                  secondary: true,
                  disabled: actionId !== null,
                  onPress: () => onDecision(grant.grantId, 'once'),
                  testID: `grant-${grant.grantId}-once`,
                }] : []),
                {
                  label: 'Deny',
                  secondary: true,
                  disabled: actionId !== null,
                  onPress: () => onDecision(grant.grantId, 'deny'),
                  testID: `grant-${grant.grantId}-deny`,
                },
              ]
            : [];
        if (request.sourceRoomId && request.sourceMessageId && onOpenSource) {
          actions.push({
            label: 'View request',
            accessibilityRole: 'link',
            onPress: () => onOpenSource(request.sourceRoomId!, request.sourceMessageId!),
            testID: `grant-${grant.grantId}-source`,
          });
        }
        return (
          <AgentApprovalCard
            key={grant.grantId}
            tier={pendingGrant ? 'ask' : 'record'}
            testID={`grant-${grant.grantId}`}
            askingAgent={request.agent}
            agent={agent}
            identityInCard
            wrapTitle
            title={
              <T v="heading" testID={`grant-${grant.grantId}-ask`}>{title}</T>
            }
            lead={risk || threadLine ? (
              <>
                {risk ? <T v="meta" color="secondary" testID={`grant-${grant.grantId}-risk`}>{risk}</T> : null}
                {threadLine ? <T v="meta" color="secondary" testID={`grant-${grant.grantId}-thread-line`}>{threadLine}</T> : null}
              </>
            ) : undefined}
            stamp={ledgerStamp(message.timestamp)}
            subline={`${grant.machine ? `${grant.machine} · ` : ''}${approvalAudience(request.owner, viewerPubkey)}`}
            cardBody={details}
            quietBody
            foldDetails
            media={pendingGrant ? <RequestMedia message={message} /> : undefined}
            facts={facts}
            foldCode
            code={script}
            codeLabel={!grant.purpose && !grant.script && grant.kind === 'command' ? 'command' : undefined}
            codeTestID={script !== undefined ? `grant-${grant.grantId}-script` : undefined}
            codePath={grant.script?.path}
            footerNote={
              pendingGrant
                ? busy
                  ? 'Sending decision…'
                  : canDecide
                  ? undefined
                  : repositoryRequest
                    ? 'waiting for a Workspace admin'
                    : sharedAssetRequest
                      ? 'waiting for a Workspace manager or the agent owner'
                    : `waiting for @${request.owner.name.replace(/^@/, '')}`
                : threadApproved
                  // "Allowed for this thread by you · 09:04"
                  ? approvalDecisionNote(grant.status, grant.decidedBy, grant.decidedAt ?? message.timestamp, viewerPubkey)
                      .replace(/^Allowed/, THREAD_GRANT_SETTLED_LABEL)
                  : approvalDecisionNote(grant.status, grant.decidedBy, grant.decidedAt ?? message.timestamp, viewerPubkey)
            }
            decisionNote={!pendingGrant}
            decisionScope={scope}
            footerNoteTone={approvalDecisionTone(grant.status)}
            footerNoteTestID={!pendingGrant ? `grant-${grant.grantId}-outcome` : undefined}
            actions={actions}
          />
        );
      })}
    </YStack>
  );
});
