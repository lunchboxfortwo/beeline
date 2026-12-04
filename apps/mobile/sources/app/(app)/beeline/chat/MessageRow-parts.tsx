import React, { useSyncExternalStore } from 'react';
import { XStack, YStack } from 'tamagui';
import type { AttachmentReference } from '@beeline/api-contract/phone';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { currentViewerConversation, subscribeViewerConversation, viewerContextLabel } from '@/buzz/viewer-conversation';
import { type ConnectorReceipt } from '@/buzz/connector-receipt';
import { formatAttachmentSize } from '@/buzz/chat-attachment';
import { TranscriptReference } from '@/components/buzz/TranscriptReference';
import { openComputerSessionViewer } from '@/components/buzz/ComputerSession';
import { openArtifactViewer } from '@/components/buzz/ArtifactCard';
import { IdentityMark } from '@/components/buzz/IdentityMark';
import { FileRow } from '@/ui/screens/transcript/FileRow';
import { T } from '@/ui/grammar';
import { ContentTarget } from '@/components/buzz/IndexRow';
import { LedgerUntaggedHint } from '@/components/buzz/Ledger';
import { MessageReactionRoster } from '@/components/buzz/MessageReactionRoster';
import { TurnSettledLine } from '@/components/buzz/TurnProgressLine';
import type { forwardedMessageParts } from '@/buzz/message-forward';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import type { MessageRowEnv, RoomMessageRenderContext } from './message-row-types';

/**
 * Attachment bytes are kept for 24 hours (`apps/server/src/media-ttl.ts`); the
 * message that carried them is kept forever. Past the window the server marks
 * the attachment `expired`, and the row says so in the same metrics as a live
 * one — the name, type and size the message still holds, inscribed rather than
 * framed. Nothing is fetched and nothing opens: there is no longer a file
 * behind the link, and a broken thumbnail or a spinner would say otherwise.
 * Every live file renders the artifact card instead, so a posted file has one
 * shape from send through every later refresh.
 */
export function ExpiredAttachmentRow({ attachment }: { attachment: AttachmentReference }) {
  const metadata = `${attachment.mimeType.toUpperCase()} · ${formatAttachmentSize(attachment.size)}`;
  return (
    <YStack
      accessibilityLabel={`Expired attachment ${attachment.name}`}
      minWidth={0}
      width="100%"
      marginTop="2"
      testID={`chat-attachment-expired-${attachment.name}`}
    >
      <FileRow name={attachment.name} meta={`EXPIRED · ${metadata}`} opens={false} quiet />
    </YStack>
  );
}


/**
 * The connector receipt card: the structured card a connector DM carries
 * (connection, operation, helper, grant, counts — never a value). The
 * prose above stays a normal ledger entry; the card is the receipt.
 */
export const ConnectorReceiptCard = React.memo(function ConnectorReceiptCard({
  receipt,
  connectorName = 'Trusty Squire',
  identity,
}: {
  receipt: ConnectorReceipt;
  connectorName?: string;
  identity?: ChatDisplayMessage['authorIdentity'];
}) {
  return (
    <YStack marginTop="1" marginHorizontal="2" borderWidth={1} borderColor="strongStroke" borderRadius="sm" padding="2" gap="1" testID="connector-receipt-card">
      <XStack alignItems="center" gap="2">
        {identity?.avatar ? (
          <IdentityMark
            kind="human"
            seed={identity.pubkey}
            name={identity.name}
            avatarUrl={identity.avatar}
            size={26}
            testID="connector-receipt-logo"
          />
        ) : null}
        <T v="metaStrong" color="secondary" textTransform="uppercase">{identity?.name ?? connectorName}</T>
      </XStack>
      <T v="code" color="secondary">
        {receipt.connection} · {receipt.operation}
        {receipt.helper ? ` · on ${receipt.helper}` : ''}
      </T>
      <T v="code" color="secondary">
        {[
          receipt.grant ? `grant ${receipt.grant}` : undefined,
          receipt.calls !== undefined
            ? `${receipt.calls} ${receipt.calls === 1 ? 'call' : 'calls'}`
            : undefined,
          receipt.bytes,
        ]
          .filter(Boolean)
          .join(' · ')}
      </T>
      {/* One flat summary string; test assertions read it as a plain prop. */}
      <T v="code" color="secondary" testID="connector-receipt-summary">
        {[
          receipt.connection,
          receipt.operation,
          receipt.helper,
          receipt.grant ? `grant ${receipt.grant}` : undefined,
          receipt.calls !== undefined
            ? `${receipt.calls} ${receipt.calls === 1 ? 'call' : 'calls'}`
            : undefined,
          receipt.bytes,
        ]
          .filter(Boolean)
          .join(' · ')}
      </T>
    </YStack>
  );
});


/** The Room publishes its transcript after paint; subscribe so a browser reference
 * becomes actionable as soon as that authoritative snapshot is available. */
export function ViewerContextReference({ context, attachment, roomId, timestamp, isDesktop, testID }: {
  context: string; attachment?: AttachmentReference; roomId?: string; timestamp: number;
  isDesktop: boolean; testID: string;
}) {
  const browserTitle = context.startsWith('Viewing browser: ')
    ? context.slice('Viewing browser: '.length) : undefined;
  const selectSession = () => {
    const messages = browserTitle && currentViewerConversation(roomId)?.messages;
    if (!messages) return undefined;
    for (let index = messages.length - 1; index >= 0; index--) {
      const entry = messages[index]!;
      if (entry.createdAt <= timestamp && entry.computerSession?.title === browserTitle) return entry.computerSession;
    }
  };
  const browserSession = useSyncExternalStore(subscribeViewerConversation, selectSession, selectSession);
  return (
    <TranscriptReference viewer testID={testID}
    accessibilityLabel={browserTitle ? 'Open shared browser' : 'Open viewed artifact'}
    onPress={browserSession ? () => void openComputerSessionViewer(browserSession, isDesktop, roomId)
      : !browserTitle && attachment && !attachment.expired
        ? () => openArtifactViewer(attachment, isDesktop, roomId) : undefined}
  >{viewerContextLabel(context)}</TranscriptReference>
  );
}


/**
 * What hangs under a message, in its column clear of the face: a connector
 * receipt, a forward caption, the untagged hint, a failed send, reactions.
 */
export function MessageFooter({ message, ctx, env, receipt, forwarded, selfSteer }: {
  message: ChatDisplayMessage;
  ctx: RoomMessageRenderContext;
  env: MessageRowEnv;
  receipt: React.ReactNode;
  forwarded: ReturnType<typeof forwardedMessageParts>;
  selfSteer: boolean;
}) {
  const { sendState, sendFailureIds } = ctx;
  const hint = Boolean(ctx.untaggedHint) && selfSteer;
  const failures = message.isUser && sendState ? sendFailureIds ?? [] : [];
  if (!receipt && !forwarded.caption && !message.reactions?.length && !hint && !failures.length) return null;
  const source = forwarded.source;
  const caption = forwarded.caption ? (
    <T v="metaStrong" color="secondary" textTransform="uppercase" marginTop="1" testID={`forward-caption-${message.id}`}>
      {forwarded.caption}
    </T>
  ) : null;
  return (
    <TranscriptLine>
      {receipt}
      {caption && source ? (
        <ContentTarget
          accessibilityLabel="Open original forwarded message"
          accessibilityRole="button"
          onPress={() => env.win.handleOpenMessageSource(source.roomId, source.messageId)}
          testID={`forward-source-caption-${message.id}`}
        >
          {caption}
        </ContentTarget>
      ) : caption}
      {hint && !ctx.deliveryFailed && (message.pubkey ?? message.authorIdentity?.pubkey) === env.room.cacheViewerPubkey ? (
        <LedgerUntaggedHint messageId={message.id} />
      ) : null}
      {sendState && sendState.kind !== 'sending' && failures.length ? (
        <TurnSettledLine inset={false} multiline
          line={failures.length > 1 ? `${failures.length} not sent` : sendState.text}
          action={{ label: failures.length > 1 ? 'Retry all' : 'Retry', onPress: () => env.room.outbox.retry(failures) }}
          testID={`outbox-delivery-failed-${message.id}`} />
      ) : null}
      {message.reactions?.length ? (
        <XStack flexWrap="wrap" gap="2" marginTop="1" marginBottom="1" marginLeft="2" testID={`reaction-chips-${message.id}`}>
          {message.reactions.map((reaction) => (
            <MessageReactionRoster
              desktop={ctx.desktopLayout ?? false}
              key={reaction.emoji}
              messageId={message.id}
              onReact={() => void env.ex.handleReactToMessage(message, reaction.emoji)}
              reaction={reaction}
            />
          ))}
        </XStack>
      ) : null}
    </TranscriptLine>
  );
}
