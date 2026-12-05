import { useCallback, type MutableRefObject, type Ref } from 'react';
import { Platform } from 'react-native';
import { XStack, YStack } from 'tamagui';
import { KeyboardChatFooter } from '@/ui/grammar';
import { router, type Href } from 'expo-router';
import { CORNER_TITLE, ROOM_TITLE } from '@/buzz/vocabulary';
import {
  type RoomBindings,
  type UseRoomResult,
} from './useRoom';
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
import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';
import { WebComposerMeasured } from '@/buzz/use-web-composer-measurement';
import { ChatComposerPane } from './ChatComposerPane';
import { ReadOnlyFooter } from './ChatSurfaceComposer';
import { ActivityInspectorScope, type ActivitySelection } from '@/components/buzz/ToolRunInspector';
import { DesktopRoomInspector } from '@/components/DesktopRoomInspector';
import { ChatSurfaceOverlays } from './ChatSurfaceOverlays';
import { ChatLinkProvider } from '@/components/buzz/ChatLinkProvider';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import { openChatMessageLink } from '@/buzz/message-link';
import { DesktopMessageMenuContext } from '@/buzz/desktop-message-menu-context';
import { useDesktopMessageMenu } from '@/ui/screens/transcript/desktop-message-action-menu';

export function BuzzChatSurface({
  anchor,
  session,
  bindingsRef,
}: {
  anchor: NotificationAnchor;
  session: UseRoomResult;
  bindingsRef: MutableRefObject<RoomBindings>;
}) {
  // Strictly one-way ownership: room -> window -> composer.
  const room = useChatRoomOwner({ anchor, session });
  const win = useChatWindowOwner({ room, bindingsRef });
  const composer = useChatComposerOwner({ room, window: win });
  const messageMenu = useDesktopMessageMenu();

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

  const header = (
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
  );

  const footer = room.isArchived ? (
    <ReadOnlyFooter inset={room.readOnlyFooterInset} testID="room-read-only"
      variant={room.isCorner ? 'code' : 'meta'}>
      {`${room.parentChannelId ? CORNER_TITLE : ROOM_TITLE} archived (read-only)`}
    </ReadOnlyFooter>
  ) : (
    <WebComposerMeasured.Provider value={win.navigation.followTail}>
      <ChatComposerPane composer={composer.pane} />
    </WebComposerMeasured.Provider>
  );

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
            {Platform.OS === 'web' && room.desktopExperience ? (
              <XStack alignItems="flex-start">
                <YStack flex={1} minWidth={0}>{header}</YStack>
                {messageMenu.trigger}
              </XStack>
            ) : header}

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

              <DesktopMessageMenuContext.Provider value={messageMenu.context}>
                <ChatSurfaceTranscript
                  keyboardOffset={composer.keyboardOffset}
                  navigation={win.navigation}
                  hasTranscriptMessages={win.transcriptMessages.length > 0}
                  emptyLedger={composer.emptyLedger}
                  transcriptHistoryLine={win.transcriptHistoryLine}
                  renderItem={composer.renderItem}
                  transcriptForwardLine={win.transcriptForwardLine}
                  transcriptStore={win.transcriptStore}
                  isArchived={room.isArchived}
                  transcriptPositions={win.transcriptPositions}
                  observeVisibleTranscriptMessages={win.observeVisibleTranscriptMessages}
                  allowOlderHistoryRef={room.allowOlderHistoryRef}
                  loadOlderTranscriptMessages={win.loadOlderTranscriptMessages}
                  retryOlderTranscriptMessages={win.retryOlderTranscriptMessages}
                  starPrompt={room.starPrompt}
                  desktopExperience={room.desktopExperience}
                  isCorner={room.isCorner}
                  newMessageBadgeCount={win.newMessageBadgeCount}
                  newestJumpDiscShown={win.newestJumpDiscShown}
                  landAtNewestMessage={win.landAtNewestMessage}
                  leadBlock={win.threadHeader.titleBlock}
                />
              </DesktopMessageMenuContext.Provider>
                <KeyboardChatFooter native={composer.native} keyboardOffset={composer.keyboardOffset}>
                  {footer}
                </KeyboardChatFooter>
            {composer.reportToast}
            {messageMenu.sheet}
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
