import React from 'react';
import { XStack } from 'tamagui';
import { Btn, SheetFrame, T, TypedView } from '@/ui/grammar';
import { useIsDesktop } from '@/ui/overlay-host';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';
import type { RoomJump } from '@/buzz/room-message-store';
import { displayRoomMessages, type ChatDisplayMessage } from '@/buzz/room-view-presentation';

const statusLines = {
  loading: 'Loading message context…',
  missing: 'That message is no longer available.',
  denied: 'You do not have access to this message.',
  offline: 'Could not connect to load this message.',
};

export function MessageContextSheet({ context, viewer, close, reply }: {
  context: RoomJump;
  viewer: string;
  close: () => void;
  reply: (message: ChatDisplayMessage) => void;
}) {
  const desktop = useIsDesktop();
  const rows = React.useMemo(() => displayRoomMessages(context.messages ?? [], viewer), [context.messages, viewer]);
  const parent = rows.find(row => row.id === context.messageId);
  const footer = <XStack gap="2">
    {parent && <Btn label="Reply" onPress={() => {
      close();
      reply(parent);
    }}>Reply</Btn>}
    {!desktop && <Btn label="Close" onPress={close}>Close</Btn>}
  </XStack>;
  return <SheetFrame open title="Message context" testID="message-context" close={close} scrollable footer={footer}>
    {context.status === 'ready' ? rows.map(message => (
      <TranscriptLine key={message.id}>
        <T v="meta" color={message.id === context.messageId ? 'needsYou' : 'secondary'}>{message.authorIdentity?.name}</T>
        <TypedView view={MonoMarkdown} markdown={message.text} />
      </TranscriptLine>
    )) : <T>{statusLines[context.status]}</T>}
  </SheetFrame>;
}
