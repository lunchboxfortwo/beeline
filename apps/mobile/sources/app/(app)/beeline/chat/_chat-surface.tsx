import { useDesktopLayout } from '@/buzz/desktop-layout-state';
import { useLayoutEffect, useCallback, useMemo, useRef, type MutableRefObject, type Ref } from 'react';
import { chatKeyboardPlatform } from '@/ui/grammar-chat-keyboard';
import { useKeyboardState, useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import { useSharedValue, useAnimatedStyle } from 'react-native-reanimated';
import { YStack } from 'tamagui';
import { useScrollFollowOnLayoutChange } from '@/buzz/room-scroll-follow';
import { composerBottomPadding } from '@/buzz/composer-keyboard';
import {
  chatChromeDraftLineCount,
  chatChromeHeightCacheKey,
  readCachedChatChromeHeight,
  recordCachedChatChromeHeight,
  type ChatChromeHeightKeyInput,
} from '@/buzz/chat-chrome-height-cache';
import { KeyboardChatBody, KeyboardChatFooter, T, useTextSize } from '@/ui/grammar';
import { useWindowDimensions } from '@/ui/window-dimensions';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';
import { router, type Href } from 'expo-router';
import { CORNER_TITLE, ROOM_TITLE } from '@/buzz/vocabulary';
import { type RoomSurfaceSessionBindings, type UseRoomSurfaceSessionResult } from './useRoomSurfaceSession';
import { BuzzCommunityShell } from '@/components/buzz/CommunityRail';
import { RoomActionsBackground } from '@/components/buzz/RoomRepositoryChoice';
import { RoomReviewerSurfaceNotice, RoomReviewerAutoMergeNotice } from '@/components/buzz/RoomReviewerActions';
export { ChatOpeningSurface } from '@/components/buzz/ChatOpeningSurface';
import { useChatRoute, type NotificationAnchor } from './useChatRoute';
import { useChatScrollState } from './useChatScrollState';
import { useChatComposerRefs } from './useChatComposerRefs';
import { useChatRoomSession } from './useChatRoomSession';
import { useChatComposerDraft } from './useChatComposerDraft';
import { useChatActionState } from './useChatActionState';
import { useChatDesktopLayout } from './useChatDesktopLayout';
import { useChatRoomPresentation } from './useChatRoomPresentation';
import { useChatTranscriptHistory } from './useChatTranscriptHistory';
import { useChatRoster } from './useChatRoster';
import { useChatComposerSuggestions } from './useChatComposerSuggestions';
import { useChatComposerCommandController } from './useChatComposerCommandController';
import { useChatHeader } from './useChatHeader';
import { useChatTranscriptProjection } from './useChatTranscriptProjection';
import { useChatTranscriptWindow } from './useChatTranscriptWindow';
import { useChatDesktopScroll, useChatDesktopScrollLayout } from './useChatDesktopScroll';
import { useChatTranscriptLanding } from './useChatTranscriptLanding';
import { useChatTurnPresentation } from './useChatTurnPresentation';
import { useChatMessageActions } from './useChatMessageActions';
import { useChatComposerSend } from './useChatComposerSend';
import { useChatComposerAttachments } from './useChatComposerAttachments';
import { useChatCardActions } from './useChatCardActions';
import { useChatMembershipActions } from './useChatMembershipActions';
import { useChatCornerActions } from './useChatCornerActions';
import { useChatRepositories } from './useChatRepositories';
import { useChatNavigation } from './useChatNavigation';
import { useChatComposerCommands } from './useChatComposerCommands';
import { useChatTranscriptRenderer } from './useChatTranscriptRenderer';
import { ChatSurfaceErrorHeader, ChatSurfaceHeaderView as ChatSurfaceHeader } from './ChatSurfaceHeader';
import { useChatThreadHeader } from './useChatThreadHeader';
import { ThreadsDropdown, ThreadsDropdownScope } from '@/ui/screens/chat/ThreadsDropdown';
import { openPlace } from '@/ui/shell/panel';
import { ChatSurfaceTranscript } from './ChatSurfaceTranscript';
import { ChatSurfaceComposer } from './ChatSurfaceComposer';
import { ChatSurfaceWorkPane } from './ChatSurfaceWorkPane';
import { ChatSurfaceOverlays } from './ChatSurfaceOverlays';
import { ChatLinkProvider } from '@/components/buzz/ChatLinkProvider';
import { sharedChatLinkStore } from '@/buzz/chat-link-store';
import { openChatMessageLink } from '@/buzz/message-link';



function WebComposerFollow({ composerHeight, turnVisible, scroll }: {
  composerHeight: number;
  turnVisible: boolean;
  scroll: import('@/buzz/transcript-scroll-controller').TranscriptScrollController<import('@/buzz/room-view-presentation').ChatDisplayMessage>;
}) {
  const footprint = composerHeight + useKeyboardState(state => state.height);
  const decision = useScrollFollowOnLayoutChange({
    footprint, layoutKey: turnVisible ? 'turn' : 'no-turn',
    isPinnedToTail: scroll.isPinnedToTail(), isUserDragging: scroll.isUserDragging(),
  });
  useLayoutEffect(() => {
    if (decision === 'scroll') scroll.follow();
  }, [decision, footprint, turnVisible, scroll]);
  return null;
}

export function BuzzChatSurface({
  anchor,
  session,
  bindingsRef,
}: {
  anchor: NotificationAnchor;
  session: UseRoomSurfaceSessionResult;
  bindingsRef: MutableRefObject<RoomSurfaceSessionBindings>;
}) {
  const route = useChatRoute(anchor);
  const scroll = useChatScrollState({ ...route, readDesktopScrollNodeRef: () => viewport.desktopScrollNodeRef, readDesktopRowNodesRef: () => desktopScroll.desktopRowNodesRef, readDesktopTranscript: () => projection.desktopTranscript, readTranscriptMessagesRef: () => projection.transcriptMessagesRef, readTranscriptHostIdsRef: () => transcript.transcriptHostIdsRef, readMessageJumpCanScrollTo: () => desktopScroll.messageJumpCanScrollTo, readFoldedMessages: () => transcript.foldedMessages, readRevealTranscriptThrough: () => presentation.revealTranscriptThrough, readTranscriptHistoryStatus: () => presentation.transcriptHistoryStatus, readLoadOlderTranscriptMessages: () => transcript.loadOlderTranscriptMessages, readTranscriptJump: () => presentation.transcriptJump, readEndTranscriptJump: () => presentation.endTranscriptJump, readPhoneContentHeightRef: () => viewport.phoneContentHeightRef, readPhoneScrollOffsetRef: () => viewport.phoneScrollOffsetRef, readPhoneListHeightRef: () => viewport.phoneListHeightRef, readRaiseSourceLandingFlash: () => desktopScroll.raiseSourceLandingFlash, readMessageAnchorIdRef: () => desktopScroll.messageAnchorIdRef, readRaiseArrivalFlash: () => desktopScroll.raiseArrivalFlash });
  const refs = useChatComposerRefs();
  const room = useChatRoomSession({ ...route, readSetMembershipError: () => actions.setMembershipError, session });
  const draft = useChatComposerDraft({ ...route, ...room });
  const insertedStarterRef = useRef<string | null>(null);
  const setInputText = useCallback((update: string | ((previous: string) => string)) => {
    insertedStarterRef.current = null;
    draft.setInputText(update);
  }, [draft.setInputText]);
  const actions = useChatActionState({ ...route, ...refs, ...room, ...draft, setInputText });
  const { content: desktopWorkPaneContent, select: commitDesktopWorkPane } = useDesktopLayout();
  const layout = useChatDesktopLayout({ ...route, ...room, ...actions, desktopWorkPaneContent: room.isFocused() ? desktopWorkPaneContent : null });
  const presentation = useChatRoomPresentation({ ...route, ...room, ...actions, ...layout, commitDesktopWorkPane });
  const transcript = useChatTranscriptHistory({ ...route, ...scroll, ...refs, ...room, ...layout, ...presentation, bindingsRef });
  const roster = useChatRoster({ ...room, ...layout, ...transcript });
  const suggestions = useChatComposerSuggestions({ ...route, ...room, ...draft, ...actions, ...layout, ...presentation, ...transcript, ...roster });
  const commandController = useChatComposerCommandController({
    roomParticipants: roster.roomParticipants, inputText: draft.inputText, decodedId: route.decodedId, viewerPubkey: presentation.viewerPubkey, roomClient: room.roomClient, activeCommunityId: layout.activeCommunityId,
    transport: room.transport, setSessionTransport: room.setSessionTransport, inputTextRef: refs.inputTextRef, setInputText, setInputSelection: draft.setInputSelection, setComposerHeight: draft.setComposerHeight,
    isCorner: layout.isCorner, isDirectMessage: actions.isDirectMessage, viewerIsAgent: presentation.viewerIsAgent, roomSurface: room.roomSurface, canManageWorkspace: presentation.canManageWorkspace, pendingCornerRequest: suggestions.pendingCornerRequest,
    pendingTargetBranchProposal: suggestions.pendingTargetBranchProposal, targetBranchActionId: actions.targetBranchActionId, composerFocused: actions.composerFocused, dismissedSlashText: draft.dismissedSlashText,
    setHighlightedSlashVerbIndex: draft.setHighlightedSlashVerbIndex,
  });
  const header = useChatHeader({ ...route, ...refs, ...room, ...draft, ...actions, ...layout, ...presentation, ...roster, ...suggestions, setInputText }, insertedStarterRef);
  const projection = useChatTranscriptProjection({ ...route, ...room, ...draft, ...actions, ...layout, ...presentation, ...roster, ...suggestions, ...header });
  const reviewerNoticeEligible = presentation.canManageWorkspace && !layout.isCorner && Boolean(room.roomSurface?.room.reviewerAgentId);
  const showReviewerNotice = reviewerNoticeEligible && presentation.roomRepository?.allowAutoMerge === true;
  // An empty ledger is centered in the remaining space. Reserve the warning's
  // actual wrapped height in eligible empty rooms while settings change.
  const reserveReviewerNotice = reviewerNoticeEligible && projection.transcriptMessages.length === 0;
  const emptyLedger = room.roomSurface ? <>
    {reserveReviewerNotice && !showReviewerNotice ? (
      <YStack opacity={0} aria-hidden importantForAccessibility="no-hide-descendants" pointerEvents="none">
        <RoomReviewerAutoMergeNotice visible surface testID="room-reviewer-notice-space" />
      </YStack>
    ) : (
      <RoomReviewerSurfaceNotice
        allowAutoMerge={presentation.roomRepository?.allowAutoMerge}
        canManage={presentation.canManageWorkspace}
        isCorner={layout.isCorner}
        reviewerAgentId={room.roomSurface.room.reviewerAgentId}
      />
    )}
    {projection.emptyLedger}
  </> : null;
  const threadHeader = useChatThreadHeader({
    sourceMessageId:route.notificationMessageId??route.notificationTarget,
    isCorner: layout.isCorner, roomSurface: room.roomSurface, resolvedChannelName: layout.resolvedChannelName, decodedId: route.decodedId, parentChannelId: layout.parentChannelId,
    state: projection.cornerHeaderSource?.state,
    objective: transcript.cornerObjectiveText, isArchived: layout.isArchived, isDesktop: route.isDesktop, positions: presentation.transcriptPositions,
    conversationIdentities: transcript.conversationIdentities, agentByPubkey: roster.agentByPubkey,
  });
  const viewport = useChatTranscriptWindow({ ...route, ...scroll, ...refs, ...room, ...draft, ...actions, ...layout, ...presentation, ...transcript, ...roster, ...projection, setInputText });
  const desktopScroll = useChatDesktopScroll({ ...route, ...scroll, ...room, ...presentation, ...transcript, ...projection, ...viewport });
  const lander = useChatTranscriptLanding({ ...route, ...scroll, ...room, ...layout, ...presentation, ...transcript, ...projection, ...viewport, ...desktopScroll });
  useChatDesktopScrollLayout(desktopScroll.commitDesktopScroll);
  const turn = useChatTurnPresentation({ ...route, ...room, ...draft, ...actions, ...layout, ...presentation, ...transcript, ...roster, ...suggestions, ...projection, residentMessages: transcript.combinedMessages });
  // The composer's foot follows the keyboard on the UI thread: the same inset
  // as the turn presentation's padding, drawn as the height under the row.
  // Keep the measured footer stable during IME movement. The scroll view
  // and the footer both subtract the covered safe area from the keyboard lift.
  const { os, native, interactiveDismiss, nativeChrome } = chatKeyboardPlatform();
  const { width: windowWidth, fontScale = 1 } = useWindowDimensions();
  const textSize = useTextSize();
  const closedPadding = composerBottomPadding(os, route.insets.bottom, 0);
  const keyboardOffset = layout.isArchived || suggestions.isReadOnlyDirectMessage ? 0
    : closedPadding - composerBottomPadding(os, route.insets.bottom, 1);
  const keyboardOpen = useKeyboardState(state => state.height > 0);
  const isReadOnlyFooter = layout.isArchived || suggestions.isReadOnlyDirectMessage;
  const hasTurnChrome = Boolean(turn.composerAck || turn.settledTurn);
  const draftLineCount = isReadOnlyFooter
    ? 0
    : chatChromeDraftLineCount(draft.inputText, draft.composerHeight, COMPOSER_MIN_HEIGHT);
  const chromeHeightInput = useMemo<ChatChromeHeightKeyInput>(() => ({
    os,
    windowWidth,
    fontScale,
    insetsBottom: route.insets.bottom,
    hasTurnChrome,
    isReadOnlyFooter,
    draftLineCount,
    textSize,
  }), [os, windowWidth, fontScale, route.insets.bottom, hasTurnChrome, isReadOnlyFooter, draftLineCount, textSize]);
  const chromeHeightKey = chatChromeHeightCacheKey(chromeHeightInput);
  const hasTransientFooterTray =
    Boolean(draft.replyTarget) ||
    draft.pendingAttachments.length > 0 ||
    suggestions.mentionMenuVisible ||
    suggestions.channelMenuVisible ||
    commandController.slashMenuVisible ||
    actions.cornerOpenRepoPrompt ||
    (room.transcriptHydrationFailed && Boolean(room.transcriptHydrationError));
  const cachedChromeHeight = native && !hasTransientFooterTray
    ? readCachedChatChromeHeight(chromeHeightInput)
    : null;
  const chromeHeight = useSharedValue(cachedChromeHeight ?? 0);
  const previousChromeScopeRef = useRef({ roomId: route.decodedId, key: chromeHeightKey });
  useLayoutEffect(() => {
    const previous = previousChromeScopeRef.current;
    if (previous.roomId === route.decodedId && previous.key === chromeHeightKey) return;
    const roomChanged = previous.roomId !== route.decodedId;
    previousChromeScopeRef.current = { roomId: route.decodedId, key: chromeHeightKey };
    if (!native || keyboardOpen || hasTransientFooterTray) return;
    if (cachedChromeHeight !== null) {
      chromeHeight.value = cachedChromeHeight;
    } else if (roomChanged) {
      chromeHeight.value = 0;
    }
  }, [cachedChromeHeight, chromeHeight, chromeHeightKey, route.decodedId, hasTransientFooterTray, keyboardOpen, native]);
  const chromeCacheContextRef = useRef({
    key: chromeHeightKey,
    input: chromeHeightInput,
    keyboardOpen,
    hasTransientFooterTray,
  });
  chromeCacheContextRef.current = {
    key: chromeHeightKey,
    input: chromeHeightInput,
    keyboardOpen,
    hasTransientFooterTray,
  };
  const handleRestingChromeHeight = useCallback((measuredHeight: number, measuredKey: string) => {
    const context = chromeCacheContextRef.current;
    if (context.keyboardOpen || context.hasTransientFooterTray) return;
    if (measuredKey !== context.key) return;
    recordCachedChatChromeHeight(context.input, measuredHeight, { keyboardOpen: context.keyboardOpen });
  }, []);
  const { progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const composerBottomInset = useAnimatedStyle(
    () => ({ height: !native
      ? composerBottomPadding('web', route.insets.bottom, keyboardProgress.value)
      : closedPadding }),
    [closedPadding, route.insets.bottom, native],
  );
  const messageActions = useChatMessageActions({ ...route, ...scroll, ...refs, ...room, ...draft, ...layout, ...presentation, ...roster, ...suggestions, ...header, ...viewport });
  const send = useChatComposerSend({ ...route, ...scroll, ...refs, ...room, ...draft, ...actions, ...layout, ...presentation, ...transcript, ...roster, ...suggestions, ...projection, ...lander, ...messageActions });
  const attachments = useChatComposerAttachments({ ...refs, ...draft, ...suggestions, setInputText });
  const cards = useChatCardActions({ ...route, ...room, ...actions, ...layout, ...presentation, ...header });
  const membership = useChatMembershipActions({ ...route, ...room, ...actions, ...layout, ...presentation, ...header });
  const cornerActions = useChatCornerActions({ ...route, ...room, ...actions, ...layout, ...presentation, ...header });
  const repos = useChatRepositories({ ...route, ...room, ...draft, ...actions, ...layout, ...presentation, ...membership });
  const nav = useChatNavigation({ ...route, ...room, ...draft, ...layout, ...presentation, ...header, commitDesktopWorkPane });
  const commands = useChatComposerCommands({ ...route, ...refs, ...room, ...draft, ...actions, ...layout, ...presentation, ...suggestions, ...messageActions, ...send, ...cards, ...membership, ...cornerActions, ...nav, setInputText, commandController });
  const renderer = useChatTranscriptRenderer({ ...route, ...room, ...draft, ...actions, ...layout, ...presentation, ...transcript, ...roster, ...suggestions, ...header, ...projection, ...desktopScroll, ...turn, ...messageActions, ...send, ...cards, ...nav, ...commands });

  const openChatInfo = useCallback(() => openPlace({ kind: 'chat-info', roomId: route.decodedId }, route.isDesktop), [route.decodedId, route.isDesktop]);
  const openMembers = useCallback(() => openPlace({ kind: 'members', roomId: route.decodedId }, route.isDesktop), [route.decodedId, route.isDesktop]);
  const openDmActions = useCallback(() => {
    actions.setMembershipError(null);
    actions.setDmActionsVisible(true);
  }, [actions.setMembershipError, actions.setDmActionsVisible]);
  const openCornerActions = useCallback(() => actions.setCornerActionsVisible(true), [actions.setCornerActionsVisible]);
  const openLinkedThread = (link: { roomId: string; parentRoomId: string }) =>
    void presentation.handleOpenChannelReference({ kind: 'corner', channelId: link.roomId, parentChannelId: link.parentRoomId });
  const openLinkedMessage = (link: { roomId: string; messageId: string; workspaceId: string }) =>
    openChatMessageLink(link, (href) => router.navigate(href as Href));

  if (!room.roomSurface && room.transcriptHydrationFailed) {
    return (
      <ChatSurfaceErrorHeader
        title={header.displayHeaderTitle ?? route.routeChannelTitle ?? ROOM_TITLE}
        showBack
        handleBack={nav.handleBack}
        error={room.transcriptHydrationError}
      />
    );
  }

  return (
    <ThreadsDropdownScope>
    <BuzzCommunityShell
      communities={presentation.communities}
      activeCommunityId={layout.activeCommunityId}
      onSelect={nav.handleCommunitySelect}
      onAdd={() => router.push('/beeline/community' as Href)}
    >
      <ConversationFrame flex={1} minWidth={0} flexDirection="row" position="relative" ref={actions.conversationFrameRef as unknown as Ref<never>}>
        <YStack flex={1} backgroundColor="canvas">
          {/* Header. No surface of its own — the chrome sits on the same
            obsidian as the transcript, parted only by a hairline. */}
          <ChatSurfaceHeader
  isCorner={layout.isCorner}
  isDirectMessage={actions.isDirectMessage}
  desktop={route.isDesktop}
  showBack={!route.isDesktop || layout.isCorner}
  handleBack={nav.handleBack}
  title={header.displayHeaderTitle ?? (layout.isCorner ? CORNER_TITLE : ROOM_TITLE)}
  memberCount={roster.roomParticipantTotal}
  repositoryHomepageIcon={room.roomSurface?.room.homepageIcon}
  openChatInfo={openChatInfo}
  openMembers={openMembers}
  dmPeer={header.dmPeerMark}
  dmHeaderPresence={header.dmHeaderPresence}
  openDmActions={!presentation.viewerIsAgent && !layout.isArchived ? openDmActions : undefined}
  thread={threadHeader.thread}
  threadCollapsed={!room.roomSurface || threadHeader.collapsed}
  threadExpanded={threadHeader.expandedBlock}
  expandThread={threadHeader.expand}
  openCornerActions={!presentation.viewerIsAgent && !layout.isArchived ? openCornerActions : undefined}
  threadBarRef={threadHeader.barRef}
  onThreadBarLayout={threadHeader.onBarLayout}
/>

          {!layout.isCorner && !actions.isDirectMessage && (
            <YStack paddingTop={route.isDesktop ? '2' : '0'}>
              <ThreadsDropdown roomId={route.decodedId} chatName={layout.resolvedChannelName} viewer={presentation.viewerPubkey ?? undefined} openThread={nav.openCorner}
                onNewThread={() => void cornerActions.handleOpenRandomCorner()}
                newThreadDisabled={presentation.viewerIsAgent || layout.isArchived} />
            </YStack>
          )}

          <ChatLinkProvider
            roomId={route.decodedId}
            store={sharedChatLinkStore()}
            roomLinks={room.roomSurface?.chatLinks}
            onOpenThread={openLinkedThread}
            onOpenMessage={openLinkedMessage}
          >
          <KeyboardChatBody interactiveDismiss={interactiveDismiss}>
            {/* A corner's title, status, PR, objective and brief are the
            transcript's first block (header B, `useChatThreadHeader`). */}
            <ChatSurfaceTranscript
  chromeHeight={native ? chromeHeight : undefined}
  keyboardOffset={keyboardOffset}
  desktopTranscript={projection.desktopTranscript}
  setDesktopScrollNode={desktopScroll.setDesktopScrollNode}
  handleDesktopScroll={desktopScroll.handleDesktopScroll}
  scrollController={scroll.scrollController}
  setDesktopContentNode={desktopScroll.setDesktopContentNode}
  transcriptMessages={projection.transcriptMessages}
  emptyLedger={emptyLedger}
  transcriptHistoryLine={transcript.transcriptHistoryLine}
  getDesktopRowRefCallback={desktopScroll.getDesktopRowRefCallback}
  renderItem={renderer.renderItem}
  transcriptForwardLine={transcript.transcriptForwardLine}
  sendPreview={route.sendPreview}
  flatListRef={scroll.flatListRef}
  phoneRowKey={scroll.phoneRowKey}
  isArchived={layout.isArchived}
  composerAck={turn.composerAck}
  settledTurn={turn.settledTurn}
  anchoredSegmentActive={transcript.anchoredSegmentActive}
  phoneContentHeightRef={viewport.phoneContentHeightRef}
  phoneScrollOffsetRef={viewport.phoneScrollOffsetRef}
  observePhoneTailOffset={lander.observePhoneTailOffset}
  transcriptPositions={presentation.transcriptPositions}
  loadNewerTranscriptMessages={presentation.loadNewerTranscriptMessages}
  observeVisibleTranscriptMessages={desktopScroll.observeVisibleTranscriptMessages}
  allowOlderHistoryRef={route.allowOlderHistoryRef}
  phoneListHeightRef={viewport.phoneListHeightRef}
  phoneUnderfill={viewport.phoneUnderfill}
  detachedFillMeasuredRef={viewport.detachedFillMeasuredRef}
  loadOlderTranscriptIfReaderAsked={transcript.loadOlderTranscriptIfReaderAsked}
  starPrompt={suggestions.starPrompt}
  loadOlderTranscriptMessages={transcript.loadOlderTranscriptMessages}
  desktopExperience={route.desktopExperience}
  turnChromeTopInset={draft.turnChromeTopInset}
  isCorner={layout.isCorner}
  newMessageBadgeCount={viewport.newMessageBadgeCount}
  newestJumpDiscShown={viewport.newestJumpDiscShown}
  landAtNewestMessage={lander.landAtNewestMessage}
  landing={lander.landing}
  leadBlock={threadHeader.titleBlock}
/>

            {!native && <WebComposerFollow composerHeight={draft.composerHeight} turnVisible={Boolean(turn.composerAck)} scroll={scroll.scrollController} />}
            <KeyboardChatFooter
              native={native}
              nativeChrome={nativeChrome}
              chromeHeight={chromeHeight}
              keyboardOffset={keyboardOffset}
              restingKey={hasTransientFooterTray ? undefined : chromeHeightKey}
              onRestingChromeHeight={handleRestingChromeHeight}
            >
            {/* P2: Archived channels are read-only */}
            {layout.isArchived ? (
              <>
                <YStack
                  paddingHorizontal="4"
                  paddingTop="4"
                  paddingBottom={route.readOnlyFooterInset.paddingBottom === undefined ? '2' : 0}
                  borderTopWidth={1}
                  borderTopColor="stroke"
                  backgroundColor="canvas"
                  alignItems="center"
                >
                  <T v={layout.isCorner ? 'code' : 'meta'} color="secondary">
                    {layout.parentChannelId ? CORNER_TITLE : ROOM_TITLE} archived (read-only)
                  </T>
                  {route.readOnlyFooterInset.paddingBottom === undefined ? null : <YStack height={route.readOnlyFooterInset.paddingBottom} />}
                </YStack>
                {route.readOnlyFooterInset.marginBottom === undefined ? null : <YStack height={route.readOnlyFooterInset.marginBottom} />}
              </>
            ) : (
              <ChatSurfaceComposer
  desktopExperience={route.desktopExperience}
  setTurnChromeTopInset={draft.setTurnChromeTopInset}
  composerAck={turn.composerAck}
  stoppingThisTurn={turn.stoppingThisTurn}
  handleStopTurn={turn.handleStopTurn}
  settledTurn={turn.settledTurn}
  transcriptHydrationFailed={room.transcriptHydrationFailed}
  transcriptHydrationError={room.transcriptHydrationError}
  retryHydration={room.retryHydration}
  isReadOnlyDirectMessage={suggestions.isReadOnlyDirectMessage}
  readOnlyFooterInset={route.readOnlyFooterInset}
  composerBottomInset={composerBottomInset}
  commandController={commandController}
  agentByPubkey={roster.agentByPubkey}
  highlightedSlashVerbIndex={draft.highlightedSlashVerbIndex}
  dismissSlashMenu={commands.dismissSlashMenu}
  runSlashVerb={commands.runSlashVerb}
  mentionMenuVisible={suggestions.mentionMenuVisible}
  highlightedMentionIndex={draft.highlightedMentionIndex}
  keyboardOpen={keyboardOpen}
  mentionSuggestions={suggestions.mentionSuggestions}
  selectMention={attachments.selectMention}
  personProfileByPubkey={roster.personProfileByPubkey}
  channelMenuVisible={suggestions.channelMenuVisible}
  channelSuggestions={suggestions.channelSuggestions}
  selectChannel={attachments.selectChannel}
  activeChannel={suggestions.activeChannel}
  cornerOpenRepoPrompt={actions.cornerOpenRepoPrompt}
  roomRepoAccessIssue={actions.roomRepoAccessIssue}
  handleReconnectRoomRepository={repos.handleReconnectRoomRepository}
  setCornerOpenRepoPrompt={actions.setCornerOpenRepoPrompt}
  canManageWorkspace={presentation.canManageWorkspace}
  decodedId={route.decodedId}
  roomRepoBusy={draft.roomRepoBusy}
  roomRepoCandidates={layout.roomRepoCandidates}
  githubInstallations={layout.githubInstallations}
  roomRepoError={draft.roomRepoError}
  roomRepoNotice={draft.roomRepoNotice}
  ownerGrant={actions.ownerGrant}
  handleAddGitHubAccount={repos.handleAddGitHubAccount}
  handleAskOwnerGrant={repos.handleAskOwnerGrant}
  handleCreateGitHubRepository={repos.handleCreateGitHubRepository}
  handleManageGitHubInstallation={repos.handleManageGitHubInstallation}
  handleSelectRoomRepoCandidate={repos.handleSelectRoomRepoCandidate}
  desktopDeliveryState={draft.desktopDeliveryState}
  isDirectMessage={actions.isDirectMessage}
  roomSurface={room.roomSurface}
  isCorner={layout.isCorner}
  voice={presentation.voice}
  composerRef={refs.composerRef}
  replyTarget={draft.replyTarget}
  setReplyTarget={draft.setReplyTarget}
  composerTagHandles={roster.composerTagHandles}
  insertedStarterRef={insertedStarterRef}
  pendingAttachments={draft.pendingAttachments}
  pendingAttachmentsRef={draft.pendingAttachmentsRef}
  attachmentUploader={draft.attachmentUploader}
  sending={draft.sending}
  replacePendingAttachments={draft.replacePendingAttachments}
  transport={room.transport}
  speechHints={roster.speechHints}
  inputText={draft.inputText}
  composerInputRevision={draft.composerInputRevision}
  composerInputRevisionRef={refs.composerInputRevisionRef}
  composerHeight={draft.composerHeight}
  composerFocused={actions.composerFocused}
  chooseAttachment={attachments.chooseAttachment}
  handleDesktopDrop={nav.handleDesktopDrop}
  handleDesktopPaste={nav.handleDesktopPaste}
  inputTextRef={refs.inputTextRef}
  setInputText={setInputText}
  setComposerHeight={draft.setComposerHeight}
  setComposerFocused={actions.setComposerFocused}
  selectHighlightedPaletteItem={commands.selectHighlightedPaletteItem}
  setHighlightedSlashVerbIndex={draft.setHighlightedSlashVerbIndex}
  suggestionCount={suggestions.suggestionCount}
  handleSend={send.handleSend}
  setHighlightedMentionIndex={draft.setHighlightedMentionIndex}
  setDismissedMentionKey={draft.setDismissedMentionKey}
  mentionMenuKey={suggestions.mentionMenuKey}
  channelMenuKey={suggestions.channelMenuKey}
  setInputSelection={draft.setInputSelection}
/>
            )}
            </KeyboardChatFooter>
          </KeyboardChatBody>
          </ChatLinkProvider>
          {draft.reportToast}
        </YStack>
<ChatSurfaceWorkPane
  inspectorRoomId={layout.inspectorRoomId}
  displayedDesktopWorkPaneContent={layout.displayedDesktopWorkPaneContent}
  closeDesktopWorkPane={nav.closeDesktopWorkPane}
/>
      </ConversationFrame>

<ChatSurfaceOverlays
  {...route} {...room} {...draft} {...actions} {...layout} {...presentation} {...roster} {...suggestions} {...header} {...projection} {...messageActions} {...attachments} {...cards} {...membership} {...cornerActions} {...repos} {...nav} {...commands}
  showCopyToast={draft.showReportToast}
/>
    </BuzzCommunityShell>
    </ThreadsDropdownScope>
  );
}

/** The frosted-behind frame of the conversation and its desktop work pane, laid out across. */
const ConversationFrame = RoomActionsBackground;
