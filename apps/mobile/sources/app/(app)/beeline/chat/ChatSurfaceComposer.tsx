import { IndexRow } from '@/components/buzz/IndexRow';
import { ErrorBanner } from '@/components/buzz/ErrorBanner';
import React from 'react';
import { Platform, type TextInput } from 'react-native';
import { XStack, YStack } from 'tamagui';
import { space } from '@beeline/design-tokens';
import { MonolithRigTransport } from '@/sync/transport';
import type { GitHubInstallationAccess } from '@/buzz/github-access-surface';
import { type ChannelSuggestion } from '@/buzz/channel-suggestions';
import { CORNER_LABEL, ROOM_LABEL } from '@/buzz/vocabulary';
import { type ComposerAckPresentation } from '@/buzz/room-indicators';
import { TURN_LINE_BOX_HEIGHT } from '@/buzz/room-bottom-chrome';
import { desktopComposerKeyAction } from '@/buzz/desktop-workbench-state';
import { resolveAgentDisplayIdentity } from '@/buzz/agent-display';
import { type RepoCandidate } from '@/buzz/room-repo-picker';
import { type OwnerGrantNeeded } from '@/components/buzz/OwnerGrantNeededCard';
import { formatAttachmentSize, type PickedChatAttachment } from '@/buzz/chat-attachment';
import { type BuiltInSlashVerbId } from '@/buzz/slash-verbs';
import { type MessageReplyTarget } from '@/buzz/message-reply';
import { splitComposerTags } from '@/buzz/composer-tags';
import { isBareStarterTemplate } from '@/buzz/starter-prompts';
import { mentionKeyboardAction, useComposerHeightSync } from '@/buzz/composer-keyboard';
import { TurnProgressLine } from '@/components/buzz/TurnProgressLine';
import { ChannelSuggestionMenu, MentionSuggestionMenu } from '@/components/buzz/MentionSuggestionMenu';
import { type RoomRosterParticipant } from '@/buzz/room-participants';
import { RepoPicker } from '@/components/buzz/RepoPicker';
import { SlashVerbPicker } from '@/components/buzz/SlashVerbPicker';
import { Button } from '@/components/buzz/Button';
import { ConversationComposer, type ComposerInputRevision, type DictatedSend } from '@/components/buzz/ConversationComposer';
import { RoomMemberOption, MessageShortcut, COMPOSER_MAX_HEIGHT, COMPOSER_MIN_HEIGHT } from './chat-surface-values';
import { T } from '@/ui/grammar';
import type { ChatComposerCommandController, ChatComposerProps, useComposerMenus } from './ChatComposerPane';

type Props = ChatComposerProps & ReturnType<typeof useComposerMenus> & {
  commandController: ChatComposerCommandController;
  inputText: string;
  composerInputRevision: number;
  composerHeight: number;
  highlightedMentionIndex: number;
  highlightedSlashVerbIndex: number;
  selectHighlightedPaletteItem: () => void;
};

/** Moves a highlighted index through a list of `count` items, wrapping at both ends. */
function cycleIndex(current: number, direction: 1 | -1, count: number) {
  return (Math.min(current, count - 1) + direction + count) % count;
}

/**
 * Arrow keys, Enter and Escape for whichever list is open above the field.
 * The slash palette and the `@`/`#` menus share it. Returns whether it
 * consumed the key; printable keys (notably `>`) always pass through.
 */
function menuKeyPress(
  event: { nativeEvent: { key: string }; preventDefault(): void },
  menu: { count: number; select(): void; move(update: (current: number) => number): void; dismiss(): void },
) {
  const action = mentionKeyboardAction(event.nativeEvent.key);
  if (!action) return false;
  event.preventDefault();
  if (action === 'select') menu.select();
  else if (action === 'dismiss' || !menu.count) menu.dismiss();
  else menu.move((current) => cycleIndex(current, action === 'next' ? 1 : -1, menu.count));
  return true;
}

/** The muted footer that replaces the composer where nobody can write. */
export function ReadOnlyFooter({ inset, variant = 'meta', testID, children }: {
  inset: ChatComposerProps['readOnlyFooterInset'];
  variant?: 'meta' | 'code';
  testID?: string;
  children: string;
}) {
  return (
    <>
      <YStack
        paddingHorizontal="4"
        paddingTop="4"
        paddingBottom={inset.paddingBottom === undefined ? '2' : 0}
        borderTopWidth={1}
        borderTopColor="stroke"
        backgroundColor="canvas"
        alignItems="center"
      >
        <T testID={testID} v={variant} color="secondary">{children}</T>
        {inset.paddingBottom === undefined ? null : <YStack height={inset.paddingBottom} />}
      </YStack>
      {inset.marginBottom === undefined ? null : <YStack height={inset.marginBottom} />}
    </>
  );
}

export const ChatSurfaceComposer = React.memo(function ChatSurfaceComposer({
  commandController, desktopExperience, composerAck, stoppingThisTurn, handleStopTurn,
  transcriptHydrationFailed, transcriptHydrationError, isReadOnlyDirectMessage,
  readOnlyFooterInset, composerBottomPadding, agentByPubkey, highlightedSlashVerbIndex,
  dismissSlashMenu, runSlashVerb, mentionMenuVisible, highlightedMentionIndex, keyboardOpen,
  mentionSuggestions, selectMention, personProfileByPubkey, channelMenuVisible,
  channelSuggestions, selectChannel, activeChannel, cornerOpenRepoPrompt, roomRepoAccessIssue,
  handleReconnectRoomRepository, setCornerOpenRepoPrompt, canManageWorkspace, decodedId,
  roomRepoBusy, roomRepoCandidates, githubInstallations, roomRepoError, roomRepoNotice,
  ownerGrant, handleAddGitHubAccount, handleAskOwnerGrant, handleCreateGitHubRepository,
  handleManageGitHubInstallation, handleSelectRoomRepoCandidate, isDirectMessage, composerRoom,
  isCorner, voice, composerRef, replyTarget, setReplyTarget, composerTagHandles,
  insertedStarterRef, pendingAttachments, pendingAttachmentsRef, attachmentUploader, sending,
  replacePendingAttachments, transport, speechHints, inputText, composerInputRevision,
  composerInputRevisionRef, composerHeight, composerFocused, chooseAttachment, handleDesktopDrop,
  handleDesktopPaste, inputTextRef, setInputText, setComposerHeight, setComposerFocused,
  selectHighlightedPaletteItem, setHighlightedSlashVerbIndex, suggestionCount, handleSend,
  setHighlightedMentionIndex, setDismissedMentionKey, mentionMenuKey, channelMenuKey,
  setInputSelection,
}: Props) {
  const {
    slashMenuVisible, mentionSlashAgentPubkey, slashVerbs, currentSlashQuery, mentionSlash,
    mentionAgentCommands, mentionAgentLacksCommands, selectAgentCommand, paletteItemCount,
  } = commandController;
  const { handleContentSizeChange, handleChangeText } = useComposerHeightSync(
    inputTextRef,
    setInputText,
    setComposerHeight,
    COMPOSER_MIN_HEIGHT,
    COMPOSER_MAX_HEIGHT,
  );
  const roomName = composerRoom?.name?.trim().replace(/^#+/, '').trim();
  const hasAgentMembers = Boolean(composerRoom?.hasAgentMembers);
  let composerPlaceholder: string | undefined;
  if (isCorner) {
    composerPlaceholder = 'Reply in thread';
  } else if (!isDirectMessage) {
    if (!desktopExperience && hasAgentMembers) composerPlaceholder = '@agent #chat /skill';
    else if (roomName) composerPlaceholder = `Message #${roomName}`;
  }
  const callVoice = isDirectMessage && !isCorner && hasAgentMembers ? voice : undefined;
  // On a call, the status line names the agent while it talks (the composer waveform is the caller's mic).
  const speakingName = callVoice?.call && callVoice.speaker
    ? callVoice.agents.find(agent => agent.pubkey === callVoice.speaker)?.name ?? 'Agent' : null;
  const showTurnStatus = Boolean(composerAck || speakingName);
  const mentionPlace = isCorner ? 'this thread' : !isDirectMessage && roomName ? `#${roomName}` : undefined;
  // On the phone, a tall @, # or / list can need more height than the keyboard
  // leaves. The chrome and the composer row may shrink (React Native items do
  // not by default); only the list's scroll inside them gives up height, so the
  // field, attachments and keyboard spacer keep theirs.
  const phoneShrink = desktopExperience ? undefined : { flexShrink: 1, minHeight: 0 };
  const starterUnfilled =
    !pendingAttachments.length && isBareStarterTemplate(inputText, insertedStarterRef.current);
  const sendComposer = (dictated?: DictatedSend) => {
    if (!pendingAttachmentsRef.current.length && isBareStarterTemplate(inputTextRef.current, insertedStarterRef.current))
      return Promise.resolve(false);
    return handleSend(undefined, dictated);
  };
  return (<YStack
                position="relative"
                zIndex={1}
                {...phoneShrink}
                backgroundColor={showTurnStatus || isReadOnlyDirectMessage ? 'canvas' : 'transparent'}
                width={desktopExperience ? '100%' : undefined}
                maxWidth={desktopExperience ? 720 : undefined}
                alignSelf={desktopExperience ? 'center' : undefined}
                testID="room-bottom-chrome"
              >
                {/* No pinned corner line lives here. A Room holds many corners at
                once, so one line above the composer could only ever name one of
                them, and it sat between the reader and the field they were
                typing in. The Room's corners door in the header is the one way
                in; the corner's own state is read there, in the corners list,
                and on the Room-list row. */}
                  {transcriptHydrationFailed && !!transcriptHydrationError && (
                    <YStack backgroundColor="canvas">
                      <IndexRow title={transcriptHydrationError} testID="room-read-error" />
                    </YStack>
                  )}
                {isReadOnlyDirectMessage ? (
                  <ReadOnlyFooter inset={readOnlyFooterInset}>
                    Announcements only · you can't reply here
                  </ReadOnlyFooter>
                ) : (
                  <YStack
                    position="relative"
                    {...phoneShrink}
                    paddingHorizontal="4"
                    paddingTop={space.sm}
                    borderTopWidth={1}
                    borderTopColor={showTurnStatus ? 'canvas' : 'transparent'}
                  >
                    {/* The composer keeps its canvas below the reserved status space. */}
                    {!showTurnStatus && (
                      <YStack
                        position="absolute"
                        top={space.sm + TURN_LINE_BOX_HEIGHT}
                        right={0}
                        bottom={0}
                        left={0}
                        backgroundColor="canvas"
                        pointerEvents="none"
                      />
                    )}
                    <XStack
                      alignItems="center"
                      height={TURN_LINE_BOX_HEIGHT}
                      flexShrink={0}
                      overflow="visible"
                      accessibilityLiveRegion="polite"
                      testID="turn-status-band"
                    >
                      <YStack flex={1} minWidth={0} justifyContent="center">
                        {showTurnStatus ? (
                          <TurnProgressLine
                            inset={false}
                            agents={composerAck?.agents}
                            onStopAgent={composerAck ? handleStopTurn : undefined}
                            label={speakingName ? `${speakingName} speaking` : composerAck!.label}
                            speaking={!!speakingName}
                            live={composerAck?.live}
                            startedAt={composerAck?.startedAt}
                            received={composerAck?.received}
                            stopping={composerAck ? stoppingThisTurn : undefined}
                            onStop={composerAck?.stop ? () => void handleStopTurn(composerAck.stop!) : undefined}
                            testID={composerAck ? 'turn-progress-line' : 'turn-speaking-line'}
                          />
                        ) : null}
                      </YStack>
                    </XStack>
                    {slashMenuVisible &&
                      (() => {
                        const mentionAgent = mentionSlashAgentPubkey
                          ? agentByPubkey.get(mentionSlashAgentPubkey)
                          : undefined;
                        const mentionAgentName = mentionSlashAgentPubkey
                          ? resolveAgentDisplayIdentity(mentionSlashAgentPubkey, mentionAgent).name
                          : undefined;
                        return (
                          <SlashVerbPicker
                            verbs={slashVerbs}
                            query={currentSlashQuery ?? mentionSlash?.query ?? ''}
                            highlightedIndex={highlightedSlashVerbIndex}
                            onDismiss={dismissSlashMenu}
                            onSelect={runSlashVerb}
                            commands={mentionAgentCommands}
                            agentName={mentionAgentName}
                            agentLacksCommands={mentionAgentLacksCommands}
                            onSelectCommand={selectAgentCommand}
                          />
                        );
                      })()}
                    {mentionMenuVisible && (
                      <MentionSuggestionMenu
                        highlightedIndex={highlightedMentionIndex}
                        keyboardOpen={keyboardOpen}
                        matches={mentionSuggestions.matches}
                        onSelect={selectMention}
                        overflow={mentionSuggestions.overflow}
                        personAvatar={(pubkey) => personProfileByPubkey.get(pubkey)?.avatar}
                        place={mentionPlace}
                      />
                    )}
                    {channelMenuVisible && (
                      <ChannelSuggestionMenu
                        highlightedIndex={Math.min(
                          highlightedMentionIndex,
                          channelSuggestions.matches.length - 1,
                        )}
                        keyboardOpen={keyboardOpen}
                        matches={channelSuggestions.matches}
                        onSelect={selectChannel}
                        overflow={channelSuggestions.overflow}
                        query={activeChannel?.query ?? ''}
                      />
                    )}
                    {cornerOpenRepoPrompt && (roomRepoAccessIssue ? (
                      <ErrorBanner inline title={roomRepoAccessIssue.reason === 'revoked' ? 'Access to this repo was revoked' : 'This repo isn’t in the Beeline installation'}
                        description={`${roomRepoAccessIssue.fullName} must be reconnected before a ${CORNER_LABEL} can open.`}
                        retryLabel={roomRepoAccessIssue.reason === 'not_granted' ? 'Add this repo to the Beeline installation' : `Connect ${roomRepoAccessIssue.fullName.split('/')[0]}`}
                        retryDestination="external"
                        onRetry={() => void handleReconnectRoomRepository()} retryTestID="corner-open-repo-connect"
                        secondaryAction={{ label: 'Dismiss', onPress: () => setCornerOpenRepoPrompt(false), testID: 'corner-open-repo-prompt-dismiss' }} testID="corner-open-repo-prompt" />
                    ) : (
                      <YStack
                        minWidth={0}
                        marginBottom="2"
                        padding="2"
                        borderWidth={1}
                        borderLeftWidth={3}
                        borderColor="strongStroke"
                        backgroundColor="highlight"
                        testID="corner-open-repo-prompt"
                      >
                        <T v="metaStrong" textTransform="uppercase">
                          {`THIS ${ROOM_LABEL.toUpperCase()} ISN’T LINKED TO A REPO`}
                        </T>
                        <T v="meta" color="secondary" marginTop="1">
                          {`Pick one to open a ${CORNER_LABEL}.`}
                        </T>
                        {canManageWorkspace ? (
                          <RepoPicker
                            draftContext={decodedId}
                            busy={roomRepoBusy}
                            candidates={roomRepoCandidates}
                            installations={githubInstallations}
                            currentKey={null}
                            error={roomRepoError}
                            notice={roomRepoNotice}
                            ownerGrant={ownerGrant}
                            onAddAccount={() => void handleAddGitHubAccount()}
                            onAskOwnerGrant={(fullName) => void handleAskOwnerGrant(fullName)}
                            onCreateRepository={handleCreateGitHubRepository}
                            onManageInstallation={(installation) =>
                              void handleManageGitHubInstallation(installation)
                            }
                            onSelect={handleSelectRoomRepoCandidate}
                            testIDPrefix="corner-open-repo-picker"
                          />
                        ) : (
                          <T v="meta" color="secondary" marginTop="1">
                            Ask a {ROOM_LABEL} admin to link one.
                          </T>
                        )}
                        <Button
                          label="Dismiss"
                          variant="quiet"
                          accessibilityLabel="Dismiss"
                          onPress={() => setCornerOpenRepoPrompt(false)}
                          testID="corner-open-repo-prompt-dismiss"
                        />
                      </YStack>
                    ))}
                    <ConversationComposer
                      isDirectMessage={isDirectMessage}
                      placeholder={composerPlaceholder}
                      hasAgentMembers={hasAgentMembers}
                      voice={callVoice}
                      onStop={
                        composerAck?.stop ? () => handleStopTurn(composerAck.stop!) : undefined
                      }
                      inputRef={composerRef}
                      reply={
                        replyTarget
                          ? {
                              handle: replyTarget.authorHandle ?? replyTarget.authorName,
                              preview: replyTarget.preview,
                            }
                          : undefined
                      }
                      onCancelReply={() => setReplyTarget(null)}
                      tagHandles={composerTagHandles}
                      attachments={(sending ? [] : pendingAttachments).map((attachment) => ({
                        uri: attachment.uri,
                        name: attachment.name,
                        mimeType: attachment.mimeType,
                        sizeLabel: formatAttachmentSize(attachment.size),
                        uploadState: attachmentUploader.state(attachment),
                      }))}
                      attachmentsUploading={sending}
                      onRemoveAttachment={(index) =>
                        replacePendingAttachments((current) =>
                          current.filter((_, attachmentIndex) => attachmentIndex !== index),
                        )
                      }
                      onRetryAttachment={(index) => {
                        const attachment = pendingAttachments[index];
                        if (!transport || !attachment) return;
                        attachmentUploader.start(transport, [attachment]);
                      }}
                      speechHints={speechHints}
                      value={inputText}
                      nativeInputRevision={composerInputRevisionRef}
                      inputRevision={composerInputRevision}
                      isInputRevisionCurrent={(inputRevision) =>
                        inputRevision === composerInputRevisionRef.current
                      }
                      height={composerHeight}
                      maxHeight={COMPOSER_MAX_HEIGHT}
                      focused={composerFocused}
                      disabled={sending}
                      canSend={
                        slashMenuVisible
                          ? Boolean(inputText.trim())
                          : !starterUnfilled &&
                            Boolean(
                              splitComposerTags(inputText, composerTagHandles).rest.trim() ||
                              pendingAttachments.length,
                            )
                      }
                      onAttach={chooseAttachment}
                      attachDisabled={sending}
                      containerProps={
                        desktopExperience
                          ? ({
                              onDragOver: (event: React.DragEvent<HTMLElement>) =>
                                event.preventDefault(),
                              onDrop: handleDesktopDrop,
                            } as any)
                          : undefined
                      }
                      onDesktopPaste={desktopExperience ? handleDesktopPaste : undefined}
                      onChangeText={handleChangeText}
                      onContentSizeChange={handleContentSizeChange}
                      onFocus={() => setComposerFocused(true)}
                      onBlur={() => setComposerFocused(false)}
                      onKeyPress={(event) => {
                        if (slashMenuVisible) {
                          menuKeyPress(event, {
                            count: paletteItemCount,
                            select: selectHighlightedPaletteItem,
                            move: setHighlightedSlashVerbIndex,
                            dismiss: dismissSlashMenu,
                          });
                          return;
                        }
                        if (suggestionCount) {
                          menuKeyPress(event, {
                            count: suggestionCount,
                            select: () => {
                              const index = Math.min(highlightedMentionIndex, suggestionCount - 1);
                              if (mentionMenuVisible) {
                                const selected = mentionSuggestions.matches[index];
                                if (selected) selectMention(selected);
                              } else {
                                const selected = channelSuggestions.matches[index];
                                if (selected) selectChannel(selected);
                              }
                            },
                            move: setHighlightedMentionIndex,
                            dismiss: () =>
                              setDismissedMentionKey(mentionMenuVisible ? mentionMenuKey : channelMenuKey),
                          });
                          return;
                        }
                        const shiftKey = Boolean((event.nativeEvent as unknown as { shiftKey?: boolean }).shiftKey);
                        if (desktopComposerKeyAction(Platform.OS, event.nativeEvent.key, shiftKey) === 'send') {
                          event.preventDefault();
                          void sendComposer();
                        }
                      }}
                      onSelectionChange={(event) => {
                        const nextSelection = event.nativeEvent.selection;
                        setInputSelection((current) =>
                          current.start === nextSelection.start && current.end === nextSelection.end
                            ? current
                            : nextSelection,
                        );
                      }}
                      onSend={
                        slashMenuVisible
                          ? () => {
                              selectHighlightedPaletteItem();
                            }
                          : sendComposer
                      }
                    />
                    <YStack height={composerBottomPadding} testID="composer-bottom-space" />
                  </YStack>
                )}
              </YStack>);
});
