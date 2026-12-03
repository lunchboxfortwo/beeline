import React, { useRef, useState } from 'react';
import { ListItem, Separator, XStack, YStack } from 'tamagui';
import { Check, CornerDownRight, FileText, Link as LinkIcon } from 'lucide-react-native';
import {
  normalizeWorkItemLinkUrl,
  parseChatLinkToken,
  threadLinkToken,
  workItemLinkLabel,
  type RoomViewIdentity,
  type WorkItemAttachment,
  type WorkItemEntry,
  type WorkItemView,
  type WorkState,
} from '@beeline/api-contract/phone';
import { CHEVRON_ROW_SIZE, ChevronGlyph } from '@/components/buzz/ChevronGlyph';
import { ExternalGlyph } from '@/components/buzz/ExternalGlyph';
import { LedgerEntryFrame, LedgerSystemLine } from '@/components/buzz/Ledger';
import { MonoMarkdown } from '@/components/buzz/MonoMarkdown';
import { RoomListSectionHeader } from '@/components/buzz/RoomListSectionHeader';
import { compactRelativeTime } from '@/buzz/relative-time';
import { mediaIdFromUrl } from '@/buzz/artifact';
import { beelineUrlHref } from '@/buzz/beeline-url';
import { cornerHref, intentionalRoomHref } from '@/buzz/corner-navigation';
import { messageLinkId, openChatMessageLink, openMessageLink } from '@/buzz/message-link';
import { loadWorkBoard } from '@/buzz/work-board-store';
import {
  MonolithPhoneOperationError,
  monolithPhoneOperation,
  phoneOperationFailureReason,
} from '@/sync/transport/monolith-operation';
import { openExternalUrl } from '@/utils/open-external-url';
import { Btn, Copy, Glyph, HEIGHT, Inked, SheetFrame, SheetRow, SheetScroll, TypedView, typeStyle, useStep, useTextSize } from '@/ui/grammar';
import { NativeTypeInput } from '@/ui/grammar-root';
import { TranscriptLine } from '@/ui/screens/transcript/TranscriptLine';
import { WorkTitleRow } from '@/ui/screens/thread/WorkTitleRow';
import { WorkAssigneePicker } from './WorkAssigneePicker';
import { useChangeAssignee } from './use-change-assignee';
import { WorkStateMark } from './WorkMarks';

const STATE_LABEL = {
  'needs-you': 'Waiting',
  'in-progress': 'In progress',
  'in-review': 'In review',
  backlog: 'Backlog',
  done: 'Done',
};

/** The states a person sets by hand; the others follow the thread's own work. */
const SETTABLE_STATES = ['backlog', 'in-progress', 'done'] as const satisfies readonly WorkState[];

const PLACE_LINK = /^#beeline\/([^\s/()<>]+)$/;
const ROOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a link that opens in the browser rather than in Beeline. */
function leavesBeeline(attachment: WorkItemAttachment) {
  return (
    attachment.kind === 'link' &&
    !messageLinkId(attachment.url) &&
    !parseChatLinkToken(attachment.url) &&
    !PLACE_LINK.test(attachment.url) &&
    /^(?:https?|beeline):/i.test(attachment.url) &&
    !beelineUrlHref(attachment.url)
  );
}

function openAttachment(
  attachment: WorkItemAttachment,
  item: WorkItemView,
  workspaceId: string,
  desktop: boolean,
) {
  if (attachment.kind === 'file') {
    void import('@/components/buzz/ArtifactCard').then(({ openArtifactViewer }) =>
      openArtifactViewer(attachment.file, desktop),
    );
    return;
  }
  const url = attachment.url;
  if (messageLinkId(url)) {
    void openMessageLink(url).catch(() => undefined);
  } else if (parseChatLinkToken(url)) {
    void (async () => {
      const [{ loadBuzzIdentity, getEffectiveRelayUrl }, { RoomViewClient }, { router }] =
        await Promise.all([
          import('@/auth/buzz-identity-storage'),
          import('@/sync/transport/room-view-client'),
          import('expo-router'),
        ]);
      const identity = await loadBuzzIdentity();
      if (!identity) return;
      const view = await new RoomViewClient({
        identity,
        baseUrl: await getEffectiveRelayUrl(),
      }).resolveChatLinks(item.roomId, [url]);
      const resolved = view.links[0];
      if (!resolved || resolved.kind === 'private') return;
      if (resolved.kind === 'thread')
        router.navigate(cornerHref(resolved.roomId, resolved.parentRoomId, resolved.name));
      else
        openChatMessageLink(resolved, (href) => {
          router.navigate(href);
        });
    })().catch(() => undefined);
  } else if (PLACE_LINK.test(url)) {
    const place = PLACE_LINK.exec(url)![1]!;
    void (async () => {
      const { router } = await import('expo-router');
      if (ROOM_ID.test(place)) {
        router.navigate(intentionalRoomHref(place, workspaceId));
        return;
      }
      const [{ loadBuzzIdentity, getEffectiveRelayUrl }, { RoomViewClient }] = await Promise.all([
        import('@/auth/buzz-identity-storage'),
        import('@/sync/transport/room-view-client'),
      ]);
      const identity = await loadBuzzIdentity();
      if (!identity) return;
      const client = new RoomViewClient({ identity, baseUrl: await getEffectiveRelayUrl() });
      const resolved = (await client.resolveChatLinks(item.roomId, [threadLinkToken(place)]))
        .links[0];
      if (resolved?.kind === 'thread') {
        router.navigate(cornerHref(resolved.roomId, resolved.parentRoomId, resolved.name));
        return;
      }
      const list = await client.chats(workspaceId);
      const chat = list.chats.find(
        (entry) => entry.room.name.toLowerCase() === place.toLowerCase(),
      );
      if (chat) router.navigate(intentionalRoomHref(chat.room.id, workspaceId));
    })().catch(() => undefined);
  } else if (/^(?:https?|beeline):/i.test(url)) {
    const href = beelineUrlHref(url);
    if (href) {
      void import('expo-router')
        .then(({ router }) => router.navigate(href))
        .catch(() => undefined);
    } else {
      void openExternalUrl(url);
    }
  }
}

/** `#chat` for a chat or thread, the DM's own name for a direct message. */
function chatLabel(item: WorkItemView) {
  if (!item.chatName) return undefined;
  return item.roomKind === 'direct' ? item.chatName : `#${item.chatName.replace(/^#/, '')}`;
}

/**
 * The task sheet, shared by phone and desktop: the work's title row (the same
 * one the thread header draws), state, assignee, objective, attachments and
 * activity, with the note composer pinned in the footer. Server responses own
 * the stream and attachments.
 */
export function WorkItemDetail({
  item,
  open,
  close,
  workspaceId,
  viewerId,
  desktop,
  now,
  people,
  onAssign,
  onOpenThread,
}: {
  item: WorkItemView;
  open: boolean;
  close: () => void;
  workspaceId: string;
  viewerId: string;
  desktop: boolean;
  now: number;
  people?: readonly RoomViewIdentity[];
  onAssign?: (item: WorkItemView, identityId: string | null) => Promise<void | boolean>;
  onOpenThread?: (item: WorkItemView) => void;
}) {
  const step = useStep();
  const bodyLine = typeStyle('body', useTextSize()).lineHeight;
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [choosingState, setChoosingState] = useState(false);
  const [pickingAssignee, setPickingAssignee] = useState(false);
  const busy = useRef({ note: false, attachment: false, state: false });
  const assignee = useChangeAssignee({ item, workspaceId, onAssign });
  const address = { roomId: item.roomId, id: item.id };
  const refresh = () => loadWorkBoard(workspaceId, true);
  const send = async () => {
    if (!note.trim() || busy.current.note) return;
    busy.current.note = true;
    setSending(true);
    const sent = note;
    try {
      await monolithPhoneOperation('addWorkNote', { ...address, text: sent });
      setNote((current) => (current === sent ? '' : current));
      await refresh();
    } catch {
      /* The shared connection owner handles transport failures; keep the draft. */
    } finally {
      busy.current.note = false;
      setSending(false);
    }
  };
  const changeState = async (state: WorkState) => {
    if (item.roomArchived || state === item.state || busy.current.state) return;
    busy.current.state = true;
    try {
      await monolithPhoneOperation('updateWorkItem', { ...address, state });
      await refresh();
    } catch {
      /* The shared connection owner handles transport failures. */
    } finally {
      busy.current.state = false;
    }
  };
  const attach = async (kind: 'file' | 'link') => {
    if (busy.current.attachment) return;
    busy.current.attachment = true;
    setAttaching(true);
    try {
      if (kind === 'file') {
        const [DocumentPicker, { readFileBytes }] = await Promise.all([
          import('expo-document-picker'),
          import('@/utils/readFileBytes'),
        ]);
        const picked = await DocumentPicker.getDocumentAsync({
          copyToCacheDirectory: true,
          multiple: false,
          type: '*/*',
        });
        const asset = picked.canceled ? undefined : picked.assets[0];
        if (!asset) return;
        const uploaded = await monolithPhoneOperation('uploadMedia', {
          bytes: await readFileBytes(asset.uri),
          mimeType: asset.mimeType ?? 'application/octet-stream',
          name: asset.name,
        });
        const objectId = mediaIdFromUrl(uploaded.url);
        if (!objectId) return;
        await monolithPhoneOperation('attachToWorkItem', {
          ...address,
          attachment: { kind: 'file', name: asset.name, objectId },
        });
      } else {
        const { Modal } = await import('@/modal');
        const entered = await Modal.prompt('Add link', undefined, {
          placeholder: 'https:// or Beeline link',
          confirmText: 'Add',
        });
        if (!entered?.trim()) return;
        const url = normalizeWorkItemLinkUrl(entered);
        if (!url) {
          Modal.alert(
            'Invalid link',
            'Enter an http(s) URL or a Beeline place or message link.',
          );
          return;
        }
        await monolithPhoneOperation('attachToWorkItem', {
          ...address,
          attachment: { kind: 'link', name: workItemLinkLabel(url), url },
        });
      }
      await refresh();
    } catch (error) {
      if (error instanceof MonolithPhoneOperationError) {
        const { Modal } = await import('@/modal');
        Modal.alert('Could not attach link', phoneOperationFailureReason(error));
      }
    } finally {
      busy.current.attachment = false;
      setAttaching(false);
    }
  };
  const navigate = (href: Parameters<typeof import('expo-router').router.navigate>[0]) => {
    close();
    void import('expo-router')
      .then(({ router }) => router.navigate(href))
      .catch(() => undefined);
  };
  const openIdentity = () =>
    navigate({ pathname: '/beeline/members', params: { communityId: workspaceId } } as never);
  const canAssign = !item.roomArchived && Boolean(people?.length);
  const check = <Glyph icon={Check} size={16} accent />;
  const attachments = item.attachments ?? [];
  const entries = item.entries ?? [];
  const heading = (
    <WorkTitleRow
      v={desktop ? 'heading' : 'title'}
      title={item.title}
      strong={item.state === 'needs-you'}
      mark={<WorkStateMark state={item.state} idle={item.idle} />}
      chatTag={chatLabel(item)}
      onOpenChat={item.chatId ? () => navigate(intentionalRoomHref(item.chatId, workspaceId)) : undefined}
      assignee={item.assignee ?? null}
      onAssignee={canAssign ? () => setPickingAssignee((current) => !current) : undefined}
      testID="work"
    />
  );
  const footer = (
    <XStack gap={step('2')} alignItems="flex-end" flexShrink={0}>
      <YStack
        flex={1}
        minWidth={0}
        minHeight={44}
        justifyContent="center"
        borderWidth={1}
        borderColor="strongStroke"
        borderRadius="house"
        paddingHorizontal={step('3')}
        paddingVertical={step('2')}
      >
        <NativeTypeInput
          v="body"
          multiline
          // Long notes scroll inside the field after five lines.
          box={{ maxHeight: bodyLine * 5 }}
          value={note}
          onChangeText={setNote}
          placeholder="Add a note…"
          aria-label="Add a note"
          accessibilityLabel="Add a note"
          testID="work-note-input"
        />
      </YStack>
      <Btn
        kind="quiet"
        label="Send"
        disabled={!note.trim() || sending}
        onPress={() => {
          void send();
        }}
        testID="work-note-send"
      >
        Send
      </Btn>
    </XStack>
  );
  return (
    <SheetFrame bodyOwnsScroll open={open} close={close} title={item.title} heading={heading} footer={footer} testID="work-sheet">
      <SheetScroll>
        <YStack gap={step('3')}>
          {pickingAssignee && canAssign ? (
            <WorkAssigneePicker
              people={people!}
              selectedId={item.assignee?.pubkey ?? null}
              onPick={(person) => {
                setPickingAssignee(false);
                void assignee.change(person?.pubkey ?? null);
              }}
            />
          ) : null}
          {!item.roomArchived ? (
            <YStack testID="work-state-picker">
              <StateToggleRow
                expanded={choosingState}
                onPress={() => setChoosingState((current) => !current)}
                right={
                    <XStack gap={step('2')} alignItems="center">
                      <Copy testID="work-state-value">
                        {item.idle ? 'Idle' : STATE_LABEL[item.state]}
                      </Copy>
                      <Inked
                        color="secondary"
                        glyph={ChevronGlyph}
                        direction={choosingState ? 'down' : 'right'}
                        size={CHEVRON_ROW_SIZE}
                      />
                    </XStack>
                }
              />
              {choosingState ? (
                <YStack role="radiogroup" aria-label="State">
                  {SETTABLE_STATES.map((state, index) => (
                    <React.Fragment key={state}>
                      {index > 0 ? <Separator borderColor="stroke" /> : null}
                      <SheetRow
                        icon={<WorkStateMark state={state} />}
                        label={STATE_LABEL[state]}
                        selected={item.state === state}
                        right={item.state === state ? check : undefined}
                        onPress={() => {
                          setChoosingState(false);
                          void changeState(state);
                        }}
                        testID={`work-state-${state}`}
                      />
                    </React.Fragment>
                  ))}
                </YStack>
              ) : null}
            </YStack>
          ) : null}
          {item.objective ? (
            <TypedView
              view={MonoMarkdown}
              v="body"
              markdown={item.objective}
              testID="work-sheet-objective"
            />
          ) : null}
          {item.roomKind === 'corner' && item.id === item.roomId && onOpenThread ? (
            <SheetRow
              icon={<Glyph icon={CornerDownRight} alignTo="body" />}
              label="Open thread"
              right={<Inked color="secondary" glyph={ChevronGlyph} size={CHEVRON_ROW_SIZE} />}
              onPress={() => onOpenThread(item)}
              testID="work-open-thread"
            />
          ) : null}
          <YStack>
            <RoomListSectionHeader
              title="Attachments"
              inset="content"
              spacing="flush"
              count={attachments.length}
              onAction={() => {
                void import('@/modal').then(({ Modal }) =>
                  Modal.actionSheet('Add attachment', [
                    {
                      text: 'File',
                      onPress: () => {
                        void attach('file');
                      },
                    },
                    {
                      text: 'Link',
                      onPress: () => {
                        void attach('link');
                      },
                    },
                  ]),
                );
              }}
              actionDisabled={attaching}
              actionAccessibilityLabel="Add attachment"
              actionTestID="work-attachment-add"
            />
            {attachments.map((attachment, index) => (
              <React.Fragment key={attachment.id}>
                {index > 0 ? <Separator borderColor="stroke" /> : null}
                <SheetRow
                  icon={<Glyph icon={attachment.kind === 'file' ? FileText : LinkIcon} />}
                  label={attachment.name}
                  right={
                    leavesBeeline(attachment) ? (
                      <Inked color="secondary" glyph={ExternalGlyph} size={CHEVRON_ROW_SIZE} />
                    ) : (
                      <Inked color="secondary" glyph={ChevronGlyph} size={CHEVRON_ROW_SIZE} />
                    )
                  }
                  onPress={() => openAttachment(attachment, item, workspaceId, desktop)}
                  testID={`work-attachment-${attachment.id}`}
                />
              </React.Fragment>
            ))}
          </YStack>
          <YStack>
            <RoomListSectionHeader
              title="Activity"
              inset="content"
              spacing="flush"
              count={entries.length}
            />
            {entries.map((entry) => (
              <WorkEntry
                key={entry.id}
                entry={entry}
                viewerId={viewerId}
                stamp={compactRelativeTime(entry.createdAt, now)}
                onOpenIdentity={openIdentity}
              />
            ))}
          </YStack>
        </YStack>
      </SheetScroll>
    </SheetFrame>
  );
}

/** One Activity entry: an event reads as a transcript system line, a note as a transcript message. */
function WorkEntry({
  entry,
  viewerId,
  stamp,
  onOpenIdentity,
}: {
  entry: WorkItemEntry;
  viewerId: string;
  stamp: string;
  onOpenIdentity: () => void;
}) {
  const viewer = entry.author.pubkey === viewerId;
  const name = viewer ? 'You' : entry.author.name;
  if (entry.kind === 'event') {
    return (
      <LedgerSystemLine
        id={entry.id}
        text={`${name} ${entry.text}`}
        event={{
          subject: {
            kind: entry.author.kind === 'agent' ? 'agent' : 'person',
            id: entry.author.pubkey,
            name,
          },
          verb: entry.text,
        }}
        stamp={stamp}
        onOpenIdentity={onOpenIdentity}
      />
    );
  }
  return (
    <LedgerEntryFrame hasByline testID={`work-note-${entry.id}`}>
      <TranscriptLine
        sender={{
          name,
          stamp,
          isViewer: viewer,
          mark: {
            seed: entry.author.pubkey,
            kind: entry.author.kind,
            face: entry.author.face,
            avatarUrl: entry.author.avatar,
          },
          onOpenProfile: onOpenIdentity,
        }}
      >
        <TypedView view={MonoMarkdown} v="body" markdown={entry.text} />
      </TranscriptLine>
    </LedgerEntryFrame>
  );
}

export function WorkSheet({
  item,
  close,
  ...props
}: {
  item: WorkItemView | null;
  close: () => void;
  workspaceId: string;
  viewerId: string;
  desktop: boolean;
  now: number;
  people?: readonly RoomViewIdentity[];
  onAssign?: (item: WorkItemView, identityId: string | null) => Promise<void | boolean>;
  onOpenThread?: (item: WorkItemView) => void;
}) {
  const last = useRef(item);
  if (item) last.current = item;
  const shown = last.current;
  // Keep the last item drawn while the sheet closes; nothing mounts before the first open.
  return shown ? (
    <WorkItemDetail key={shown.id} item={shown} open={Boolean(item)} close={close} {...props} />
  ) : null;
}

/**
 * The collapsed State row. It keeps SheetRow's geometry, but its own pressable
 * reports whether the choices are open, which SheetRow cannot do.
 */
function StateToggleRow({ expanded, onPress, right }: { expanded: boolean; onPress: () => void; right: React.ReactNode }) {
  const step = useStep();
  return (
    <ListItem
      minHeight={HEIGHT.sheetRow}
      paddingHorizontal="0"
      paddingVertical={step('2')}
      gap={step('3')}
      justifyContent="flex-start"
      backgroundColor="raised"
      onPress={onPress}
      aria-label="State"
      accessibilityRole="button"
      role="button"
      aria-expanded={expanded}
      accessibilityState={{ expanded }}
      testID="work-state-row"
    >
      <YStack flex={1} minWidth={0} gap={step('1')}>
        <Copy>State</Copy>
      </YStack>
      {right}
    </ListItem>
  );
}
