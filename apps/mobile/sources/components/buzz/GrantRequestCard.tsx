import { approvalSentence } from '@beeline/api-contract/phone';
import React from 'react';
import { ListItem, XStack, YStack } from 'tamagui';
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react-native';
import { Copy, Glyph, HEIGHT, T, typeStyle, useTextSize } from '@/ui/grammar';
import { RequestMedia } from '@/ui/screens/transcript/cards/RequestMedia';
import { AGENT_GRANT_VERBS, grantPresentation } from '@beeline/api-contract/agent-grants';
import { machineGrantChoiceLabel, machineGrantChoiceLine, namesThreadAndMachine, threadGrantChoiceLine } from '@beeline/api-contract/agent-grant-views';
import type { AgentPresentation, ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { ledgerStamp } from '@/buzz/relative-time';
import { useTranscriptRowState } from '@/buzz/transcript-row-identity';
import { AgentApprovalCard, approvalAudience } from './AgentApprovalCard';
import { approvalDecisionTone, grantOutcomeLine } from './approval-decision-copy';
import { TranscriptCard, type TranscriptCardAction } from './TranscriptCard';

export type GrantDecision = 'always' | 'once' | 'deny' | 'thread' | 'machine';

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
        const presentation = grantPresentation(grant);
        const { purpose } = presentation;
        // The machine sits in Details, not in the card head.
        const facts = grant.machine ? [...presentation.facts, { label: 'Machine', value: grant.machine }] : presentation.facts;
        const busy = actionId === grant.grantId;
        const pendingGrant = grant.status === 'pending';
        const verb = grant.kind === 'command' ? `Run a ${grant.script ? 'script' : 'command'}` : `${grant.kind === 'mcp' && grant.target.startsWith('connection-install:') ? 'Connect' : AGENT_GRANT_VERBS[grant.kind]} ${grant.appName ?? grant.target}`;
        // An agent-written action is the short label; the full sentence moves into Details.
        const title = grant.action ?? approvalSentence(verb, purpose);
        const details = grant.action && purpose ? approvalSentence(grant.action, purpose) : purpose;
        // What the grant can do stays in view while the ask is open; the full Can fact stays in Details.
        const risk = pendingGrant ? facts.find((fact) => fact.label === 'Can')?.value : undefined;
        const openSource = request.sourceRoomId && request.sourceMessageId && onOpenSource
          ? () => onOpenSource(request.sourceRoomId!, request.sourceMessageId!) : undefined;
        if (!pendingGrant) {
          return (
            <SettledGrantLine
              key={grant.grantId}
              grantId={grant.grantId}
              line={grantOutcomeLine(grant.status, title, grant.decidedBy, viewerPubkey, grant.scope, grant.machine)}
              // Without the request's source there is nothing to open: the line is plain text.
              opens={Boolean(openSource)}
              failed={approvalDecisionTone(grant.status) === 'failed'}
              details={
                <TranscriptCard
                  tier="record"
                  testID={`grant-${grant.grantId}`}
                  wrapTitle
                  title={title}
                  stamp={ledgerStamp(grant.decidedAt ?? message.timestamp)}
                  body={details}
                  quietBody
                  facts={facts}
                  foldCode
                  code={script}
                  codeLabel={!grant.purpose && !grant.script && grant.kind === 'command' ? 'command' : undefined}
                  codeTestID={script !== undefined ? `grant-${grant.grantId}-script` : undefined}
                  codePath={grant.script?.path}
                  actions={openSource ? [{ label: 'View request', accessibilityRole: 'link', onPress: openSource,
                    testID: `grant-${grant.grantId}-source` }] : []}
                />
              }
            />
          );
        }
        // The owner's own command ask, from a proven machine, offers "Allow on <machine>"
        // (the server's `allowOnMachine` verdict). A command asked from an open thread offers
        // "This thread". The broadest offer is primary; the rest move into Details.
        // Without the machine's name the card cannot say where, so both are withheld.
        const machine = canDecide && grant.kind === 'command' && grant.allowOnMachine && grant.machine?.trim()
          ? grant.machine.trim() : undefined;
        const thread = canDecide && grant.kind === 'command' && namesThreadAndMachine(grant.thread, grant.machine)
          ? grant.thread : undefined;
        const agentName = request.agent.handle ?? request.agent.name;
        const choiceLine = machine
          ? machineGrantChoiceLine({ agentName, machine })
          : thread ? threadGrantChoiceLine({ agentName, machine: grant.machine!, thread }) : undefined;
        const broad = Boolean(machine || thread);
        const always: TranscriptCardAction = {
          label: grant.kind === 'command' ? 'Always' : 'Approve',
          primary: !broad,
          secondary: broad,
          disabled: actionId !== null,
          loading: busy && !broad,
          onPress: () => onDecision(grant.grantId, 'always'),
          testID: `grant-${grant.grantId}-always`,
          inDetails: broad,
        };
        const threadAction = (primary: boolean): TranscriptCardAction => ({
          label: 'This thread',
          primary,
          secondary: !primary,
          disabled: actionId !== null,
          loading: busy && primary,
          onPress: () => onDecision(grant.grantId, 'thread'),
          testID: `grant-${grant.grantId}-thread`,
          inDetails: !primary,
        });
        const broadActions: TranscriptCardAction[] = machine
          ? [{
              label: machineGrantChoiceLabel(machine),
              primary: true,
              disabled: actionId !== null,
              loading: busy,
              onPress: () => onDecision(grant.grantId, 'machine'),
              testID: `grant-${grant.grantId}-machine`,
            }, ...(thread ? [threadAction(false)] : [])]
          : thread ? [threadAction(true)] : [];
        const actions: TranscriptCardAction[] =
          canDecide
            ? [
                ...(broad ? [...broadActions, always] : [always]),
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
        if (openSource) {
          actions.push({ label: 'View request', accessibilityRole: 'link', inDetails: true, onPress: openSource,
            testID: `grant-${grant.grantId}-source` });
        }
        return (
          <AgentApprovalCard
            key={grant.grantId}
            tier="ask"
            testID={`grant-${grant.grantId}`}
            askingAgent={request.agent}
            agent={agent}
            identityInCard
            wrapTitle
            title={
              <T v="heading" testID={`grant-${grant.grantId}-ask`}>{title}</T>
            }
            lead={risk || choiceLine ? (
              <>
                {risk ? <T v="meta" color="secondary" testID={`grant-${grant.grantId}-risk`}>{risk}</T> : null}
                {choiceLine ? <T v="meta" color="secondary" testID={`grant-${grant.grantId}-${machine ? 'machine' : 'thread'}-line`}>{choiceLine}</T> : null}
              </>
            ) : undefined}
            stamp={ledgerStamp(message.timestamp)}
            // The person who decides needs no "for you"; anyone else sees whose ask it is.
            subline={canDecide && request.owner.pubkey === viewerPubkey ? undefined : approvalAudience(request.owner, viewerPubkey)}
            cardBody={details}
            quietBody
            foldDetails
            media={<RequestMedia message={message} />}
            facts={facts}
            foldCode
            code={script}
            codeLabel={!grant.purpose && !grant.script && grant.kind === 'command' ? 'command' : undefined}
            codeTestID={script !== undefined ? `grant-${grant.grantId}-script` : undefined}
            codePath={grant.script?.path}
            footerNote={
              busy
                ? 'Sending decision…'
                : canDecide
                  ? undefined
                  : repositoryRequest
                    ? 'waiting for a Workspace admin'
                    : sharedAssetRequest
                      ? 'waiting for a Workspace manager or the agent owner'
                      : `waiting for @${request.owner.name.replace(/^@/, '')}`
            }
            actions={actions}
          />
        );
      })}
    </YStack>
  );
});

/**
 * A settled grant: one line with its outcome and what was asked. When the
 * request's source is known, tapping it (or Enter / Space) opens the details
 * under it: machine, time, purpose, facts, script and the source link.
 */
function SettledGrantLine({ grantId, line, failed, opens, details }: {
  grantId: string;
  line: string;
  failed: boolean;
  opens: boolean;
  details: React.ReactNode;
}) {
  const [open, setOpen] = useTranscriptRowState(false);
  const metaLine = typeStyle('meta', useTextSize()).lineHeight;
  const toggle = () => setOpen((value) => !value);
  const content = (
    <XStack gap="2" alignItems="flex-start" flex={1} minWidth={0}>
      <YStack height={metaLine} justifyContent="center">
        {failed ? <Glyph icon={X} size={16} color="removed" /> : <Glyph icon={Check} size={16} />}
      </YStack>
      <YStack flex={1} minWidth={0}>
        {failed
          ? <T v="meta" color="removed" numberOfLines={opens ? 1 : undefined} testID={`grant-${grantId}-outcome`}>{line}</T>
          : <Copy small quiet numberOfLines={opens ? 1 : undefined} testID={`grant-${grantId}-outcome`}>{line}</Copy>}
      </YStack>
      {opens ? (
        <YStack height={metaLine} justifyContent="center">
          <Glyph icon={open ? ChevronDown : ChevronRight} size={16} />
        </YStack>
      ) : null}
    </XStack>
  );
  // With nothing to open, the line wraps so the whole action stays readable.
  if (!opens) {
    return (
      <XStack minHeight={HEIGHT.control} alignItems="center" testID={`grant-${grantId}-settled`}>{content}</XStack>
    );
  }
  return (
    <YStack gap="2" testID={`grant-${grantId}-settled`}>
      {/* ListItem renders a list item and drops accessibilityRole on web; the role,
          tab stop and Enter/Space make the line a button keyboard users can reach and press. */}
      <ListItem padding="0" minHeight={HEIGHT.control} backgroundColor="transparent"
        role="button" tabIndex={0} aria-expanded={open} aria-label={line}
        onPress={toggle}
        onKeyDown={(event: { key: string; preventDefault: () => void }) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggle();
        }}
        testID={`grant-${grantId}-details-toggle`}>
        {content}
      </ListItem>
      {open ? details : null}
    </YStack>
  );
}
