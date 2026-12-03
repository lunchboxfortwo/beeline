import { useCallback, type MutableRefObject, type Ref } from 'react';
import { YStack } from 'tamagui';
import { KeyboardChatBody, KeyboardChatFooter, T } from '@/ui/grammar';
import { router, type Href } from 'expo-router';
import { CORNER_TITLE, ROOM_TITLE } from '@/buzz/vocabulary';
import {
  type RoomSurfaceSessionBindings,
  type UseRoomSurfaceSessionResult,
} from './useRoomSurfaceSession';
import { BuzzCommunityShell } from '@/components/buzz/CommunityRail';
import { RoomActionsBackground } from '@/components/buzz/RoomRepositoryChoice';
export { ChatOpeningSurface } from '@/components/buzz/ChatOpeningSurface';
import { useChatRoomOwner, type NotificationAnchor } from './useChatRoomOwner';
import { useChatWindowOwner } from './useChatWindowOwner';
import { useChatComposerOwner } from './useChatComposerOwner';
import {
  ChatSurfaceErrorHeader,
  ChatSurfaceHeaderView as ChatSurfaceHeader,
} from './ChatSurfaceHeader';
import { ThreadsDropdown, ThreadsDropdownScope } from '@/ui/screens/chat/ThreadsDropdown';
import { openPlace } from '@/ui/shell/panel';
import { MessageContextSheet } from './MessageContextSheet';
import { LedgerHistoryLine } from '@/components/buzz/Ledger';
import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';
import { WebComposerMeasured } from '@/buzz/use-web-composer-measurement';
import { ChatComposerPane } from './ChatComposerPane';
import { ActivityInspectorScope, type ActivitySelection } from '@/components/buzz/ToolRunInspector';
import { DesktopRoomInspector } from '@/components/DesktopRoomInspector';
import { ChatSurfaceOverlays } from './ChatSurfaceOverlays';
import { ChatLinkProvider } from '@/components/buzz/ChatLinkProvider';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import { openChatMessageLink } from '@/buzz/message-link';

export function BuzzChatSurface({
  anchor,
  session,
  bindingsRef,
}: {
  anchor: NotificationAnchor;
  session: UseRoomSurfaceSessionResult;
  bindingsRef: MutableRefObject<RoomSurfaceSessionBindings>;
}) {
  // Strictly one-way ownership: room -> window -> composer.
  const room = useChatRoomOwner({ anchor, session });
  const win = useChatWindowOwner({ room, bindingsRef });
  const composer = useChatComposerOwner({ room, window: win });

  const openActivity = useCallback((selection: ActivitySelection) => room.desktopExperience &&
    room.commitDesktopWorkPane({ type: 'open-activity', selection }).placement === 'pane',
    [room.desktopExperience, room.commitDesktopWorkPane]);

  const openChatInfo = useCallback(
    () => openPlace({ kind: 'chat-info', roomId: room.decodedId }, room.isDesktop),
    [room.decodedId, room.isDesktop],
  );
  const openMembers = useCallback(
    () => openPlace({ kind: 'members', roomId: room.decodedId }, room.isDesktop),
    [room.decodedId, room.isDesktop],
  );
  const openDmActions = useCallback(() => {
    room.setMembershipError(null);
    room.setDmActionsVisible(true);
  }, [room.setDmActionsVisible, room.setMembershipError]);
  const openCornerActions = useCallback(
    () => room.setCornerActionsVisible(true),
    [room.setCornerActionsVisible],
  );
  const openLinkedThread = (link: { roomId: string; parentRoomId: string }) =>
    void room.handleOpenChannelReference({
      kind: 'corner',
      channelId: link.roomId,
      parentChannelId: link.parentRoomId,
    });
  const openLinkedMessage = (link: { roomId: string; messageId: string; workspaceId: string }) =>
    openChatMessageLink(link, (href) => router.navigate(href as Href));

  if (!room.roomSurface && room.transcriptHydrationFailed) {
    return (
      <ChatSurfaceErrorHeader
        title={win.displayHeaderTitle ?? room.routeChannelTitle ?? ROOM_TITLE}
        showBack
        handleBack={room.handleBack}
        error={room.transcriptHydrationError}
      />
    );
  }

  return (
    <ThreadsDropdownScope>
      <BuzzCommunityShell
        communities={room.communities}
        activeCommunityId={room.activeCommunityId}
        onSelect={room.handleCommunitySelect}
        onAdd={() => router.push('/beeline/community' as Href)}
      >
        <ChatLinkProvider roomId={room.decodedId} store={sharedChatLinkStore()} roomLinks={room.roomSurface?.chatLinks}
          onOpenThread={openLinkedThread} onOpenMessage={openLinkedMessage}>
          <ActivityInspectorScope openDesktop={openActivity}>
        <ConversationFrame
          flex={1}
          minWidth={0}
          flexDirection="row"
          position="relative"
          ref={room.conversationFrameRef as unknown as Ref<never>}
        >
          <YStack testID={`room-frame-${room.decodedId}`} flex={1} backgroundColor="canvas" overflow="visible">
            {/* Header. No surface of its own — the chrome sits on the same
              obsidian as the transcript, parted only by a hairline. */}
            <ChatSurfaceHeader
              isCorner={room.isCorner}
              isDirectMessage={room.isDirectMessage}
              desktop={room.isDesktop}
              showBack={!room.isDesktop || room.isCorner}
              handleBack={room.handleBack}
              title={win.displayHeaderTitle ?? (room.isCorner ? CORNER_TITLE : ROOM_TITLE)}
              memberCount={win.roomParticipantTotal}
              repositoryHomepageIcon={room.roomSurface?.room.homepageIcon}
              openChatInfo={openChatInfo}
              openMembers={openMembers}
              dmPeer={win.dmPeerMark}
              dmHeaderPresence={win.dmHeaderPresence}
              openDmActions={!room.viewerIsAgent && !room.isArchived ? openDmActions : undefined}
              thread={win.threadHeader.thread}
              threadCollapsed={win.threadHeader.collapsed}
              threadExpanded={win.threadHeader.expandedBlock}
              expandThread={win.threadHeader.expand}
              openCornerActions={!room.viewerIsAgent && !room.isArchived ? openCornerActions : undefined}
              threadBarRef={win.threadHeader.barRef}
              onThreadBarLayout={win.threadHeader.onBarLayout}
            />

            {!room.isCorner && !room.isDirectMessage && (
              <YStack paddingTop={room.isDesktop ? '2' : '0'}>
                <ThreadsDropdown
                  roomId={room.decodedId}
                  chatName={room.resolvedChannelName}
                  viewer={room.viewerPubkey ?? undefined}
                  openThread={room.openCorner}
                  onNewThread={() => void room.handleOpenRandomCorner()}
                  newThreadDisabled={room.viewerIsAgent || room.isArchived}
                />
              </YStack>
            )}

              <KeyboardChatBody interactiveDismiss={composer.interactiveDismiss}>
                <ChatSurfaceTranscript
                  keyboardOffset={composer.keyboardOffset}
                  desktopTranscript={win.desktopTranscript}
                  followDesktopTail={win.followDesktopTail}
                  setDesktopScrollNode={win.setDesktopScrollNode}
                  handleDesktopScroll={win.handleDesktopScroll}
                  scrollController={win.scrollController}
                  setDesktopContentNode={win.setDesktopContentNode}
                  hasTranscriptMessages={win.transcriptMessages.length > 0}
                  emptyLedger={composer.emptyLedger}
                  transcriptHistoryLine={win.transcriptHistoryLine}
                  getDesktopRowRefCallback={win.getDesktopRowRefCallback}
                  renderItem={composer.renderItem}
                  transcriptForwardLine={win.transcriptForwardLine}
                  transcriptStore={win.transcriptStore}
                  flatListRef={win.flatListRef}
                  isArchived={room.isArchived}
                  phoneContentHeightRef={win.phoneContentHeightRef}
                  phoneScrollOffsetRef={win.phoneScrollOffsetRef}
                  observePhoneTailOffset={win.observePhoneTailOffset}
                  transcriptPositions={win.transcriptPositions}
                  observeVisibleTranscriptMessages={win.observeVisibleTranscriptMessages}
                  allowOlderHistoryRef={room.allowOlderHistoryRef}
                  phoneListHeightRef={win.phoneListHeightRef}
                  loadEarlier={win.loadEarlier}
                  loadOlderTranscriptIfReaderAsked={win.loadOlderTranscriptIfReaderAsked}
                  starPrompt={room.starPrompt}
                  desktopExperience={room.desktopExperience}
                  turnChromeTopInset={composer.turnChromeTopInset}
                  isCorner={room.isCorner}
                  newMessageBadgeCount={win.newMessageBadgeCount}
                  newestJumpDiscShown={win.newestJumpDiscShown}
                  landAtNewestMessage={win.landAtNewestMessage}
                  landing={win.landing}
                  leadBlock={win.threadHeader.titleBlock}
                  onLeadBlockLayout={win.threadHeader.onTranscriptLayout}
                />
                {session.updatingCachedRoom && (
                  <YStack position="absolute" top={0} alignSelf="center" pointerEvents="none">
                    <LedgerHistoryLine text="Updating conversation…" />
                  </YStack>
                )}
                <KeyboardChatFooter
                  native={composer.native}
                  keyboardOffset={composer.keyboardOffset}
                >
                  {/* P2: Archived channels are read-only */}
                  {room.isArchived ? (
                    <>
                      <YStack
                        paddingHorizontal="4"
                        paddingTop="4"
                        paddingBottom={
                          room.readOnlyFooterInset.paddingBottom === undefined ? '2' : 0
                        }
                        borderTopWidth={1}
                        borderTopColor="stroke"
                        backgroundColor="canvas"
                        alignItems="center"
                      >
                        <T testID="room-read-only" v={room.isCorner ? 'code' : 'meta'} color="secondary">
                          {room.parentChannelId ? CORNER_TITLE : ROOM_TITLE} archived (read-only)
                        </T>
                        {room.readOnlyFooterInset.paddingBottom === undefined ? null : (
                          <YStack height={room.readOnlyFooterInset.paddingBottom} />
                        )}
                      </YStack>
                      {room.readOnlyFooterInset.marginBottom === undefined ? null : (
                        <YStack height={room.readOnlyFooterInset.marginBottom} />
                      )}
                    </>
                  ) : (
                    <WebComposerMeasured.Provider value={win.followDesktopTail}>
                    <ChatComposerPane
                      composerInput={composer.composerInput}
                      composerDraft={composer.composerDraft}
                      describedRoomParticipants={win.describedRoomParticipants}
                      roomParticipants={win.roomParticipants}
                      parentChannelId={room.parentChannelId}
                      roomClient={room.roomClient}
                      channelRooms={composer.channelRooms}
                      replaceInputText={composer.replaceInputText}
                      viewerPubkey={room.viewerPubkey}
                      viewerIsAgent={room.viewerIsAgent}
                      setSessionTransport={room.setSessionTransport}
                      activeCommunityId={room.activeCommunityId}
                      targetBranchActionId={room.targetBranchActionId}
                      pendingCornerRequest={win.pendingCornerRequest}
                      pendingTargetBranchProposal={win.pendingTargetBranchProposal}
                      desktopExperience={room.desktopExperience}
                      setTurnChromeTopInset={composer.setTurnChromeTopInset}
                      composerAck={win.composerAck}
                      stoppingThisTurn={win.stoppingThisTurn}
                      handleStopTurn={win.handleStopTurn}
                      transcriptHydrationFailed={room.transcriptHydrationFailed}
                      transcriptHydrationError={room.transcriptHydrationError}
                      retryHydration={room.retryHydration}
                      isReadOnlyDirectMessage={room.isReadOnlyDirectMessage}
                      readOnlyFooterInset={room.readOnlyFooterInset}
                      composerBottomInset={composer.composerBottomInset}
                      agentByPubkey={win.agentByPubkey}
                      dismissSlashMenu={composer.dismissSlashMenu}
                      runSlashVerb={composer.composerActions.runSlashVerb}
                      keyboardOpen={composer.keyboardOpen}
                      selectMention={composer.selectMention}
                      personProfileByPubkey={win.personProfileByPubkey}
                      selectChannel={composer.selectChannel}
                      cornerOpenRepoPrompt={room.cornerOpenRepoPrompt}
                      roomRepoAccessIssue={room.roomRepoAccessIssue}
                      handleReconnectRoomRepository={
                        composer.composerActions.handleReconnectRoomRepository
                      }
                      setCornerOpenRepoPrompt={room.setCornerOpenRepoPrompt}
                      canManageWorkspace={room.canManageWorkspace}
                      decodedId={room.decodedId}
                      roomRepoBusy={room.roomRepoBusy}
                      roomRepoCandidates={room.roomRepoCandidates}
                      githubInstallations={room.githubInstallations}
                      roomRepoError={room.roomRepoError}
                      roomRepoNotice={room.roomRepoNotice}
                      ownerGrant={room.ownerGrant}
                      handleAddGitHubAccount={composer.composerActions.handleAddGitHubAccount}
                      handleAskOwnerGrant={composer.composerActions.handleAskOwnerGrant}
                      handleCreateGitHubRepository={
                        composer.composerActions.handleCreateGitHubRepository
                      }
                      handleManageGitHubInstallation={
                        composer.composerActions.handleManageGitHubInstallation
                      }
                      handleSelectRoomRepoCandidate={
                        composer.composerActions.handleSelectRoomRepoCandidate
                      }
                      desktopDeliveryState={composer.desktopDeliveryState}
                      isDirectMessage={room.isDirectMessage}
                      composerRoom={composer.composerRoom}
                      isCorner={room.isCorner}
                      voice={room.voice}
                      composerRef={composer.composerRef}
                      replyTarget={composer.replyTarget}
                      setReplyTarget={composer.setReplyTarget}
                      composerTagHandles={win.composerTagHandles}
                      insertedStarterRef={composer.insertedStarterRef}
                      pendingAttachments={composer.pendingAttachments}
                      pendingAttachmentsRef={composer.pendingAttachmentsRef}
                      attachmentUploader={composer.attachmentUploader}
                      sending={composer.sending}
                      replacePendingAttachments={composer.replacePendingAttachments}
                      transport={room.transport}
                      speechHints={composer.composerActions.speechHints}
                      composerInputRevisionRef={composer.composerInputRevisionRef}
                      composerFocused={composer.composerFocused}
                      chooseAttachment={composer.chooseAttachment}
                      handleDesktopDrop={composer.handleDesktopDrop}
                      handleDesktopPaste={composer.handleDesktopPaste}
                      inputTextRef={composer.inputTextRef}
                      setInputText={composer.setInputText}
                      setComposerHeight={composer.setComposerHeight}
                      setComposerFocused={composer.setComposerFocused}
                      setHighlightedSlashVerbIndex={composer.setHighlightedSlashVerbIndex}
                      handleSend={composer.composerActions.handleSend}
                      setHighlightedMentionIndex={composer.setHighlightedMentionIndex}
                      setDismissedMentionKey={composer.setDismissedMentionKey}
                      setInputSelection={composer.setInputSelection}
                    />
                    </WebComposerMeasured.Provider>
                  )}
                </KeyboardChatFooter>
              </KeyboardChatBody>
              {win.messageContext && <MessageContextSheet context={win.messageContext}
                viewer={room.userPubkey} close={win.closeMessageContext} reply={composer.beginReply} />}
            {composer.reportToast}
          </YStack>
          {room.inspectorRoomId && room.displayedDesktopWorkPaneContent ? (
            <DesktopRoomInspector
              roomId={room.inspectorRoomId}
              content={room.displayedDesktopWorkPaneContent}
              onClose={room.closeDesktopWorkPane}
            />
          ) : null}
        </ConversationFrame>
          </ActivityInspectorScope>
        </ChatLinkProvider>

        <ChatSurfaceOverlays
          {...room}
          {...win}
          {...composer}
          handleRoomLifecycle={(action) => room.handleRoomLifecycle(action, win.displayRoomName)}
          confirmForwardToNewCorner={(retry) =>
            room.confirmForwardToNewCorner(win.displayRoomName, retry)
          }
          showCopyToast={composer.showReportToast}
        />
      </BuzzCommunityShell>
    </ThreadsDropdownScope>
  );
}

/** The frosted-behind frame of the conversation and its desktop work pane, laid out across. */
const ConversationFrame = RoomActionsBackground;
