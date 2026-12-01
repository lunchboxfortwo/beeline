import { PageLoader } from '@/ui/PageLoader';
import { useChannelsRouteState } from './useChannelsRouteState';
import { useChannelsPresentation } from './useChannelsPresentation';
import { useChannelsRequestedActions } from './useChannelsRequestedActions';
import { useChannelsRoomActions } from './useChannelsRoomActions';
import { useChannelsSubscriptions } from './useChannelsSubscriptions';
import { useChannelsNavigation } from './useChannelsNavigation';
import { useChannelsRepositories } from './useChannelsRepositories';
import { useChannelsCompose } from './useChannelsCompose';
import { appErrorCopy } from '@/buzz/app-error-copy';
import { getEffectiveRelayUrl, loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { restoreStoredSurface, surfaceAddress } from '@/buzz/surface-storage';
import { saveActiveCommunityId, watchActiveCommunityId } from '@/buzz/community-storage';
import { messageSearchHref } from '@/buzz/use-message-search';
import { roomRowName } from '@/buzz/room-list-row';
import { roomHref } from '@/buzz/corner-navigation';
import { BuzzCommunityShell } from '@/components/buzz/CommunityRail';
import { WorkspaceAddAgentSheet } from '@/ui/screens/members/ChatAddSheets';
import { WORKSPACE_LABEL } from '@/buzz/vocabulary';
import { Btn, Copy, Glyph, SafeTop, T } from '@/ui/grammar';
import { ChatListHeader } from '@/ui/screens/chats/ChatListHeader';
import { TabHeader, useScrolledUnder } from '@/ui/shell/TabHeader';
import { ChatRow, ChatRowDivider, JoinableChats } from '@/ui/screens/chats/ChatTree';
import { MessageMatches } from '@/ui/screens/chats/MessageMatches';
import { NewChatSheet } from '@/ui/screens/chats/NewChatSheet';
import { isWorkspaceListView, type ChatListItem } from '@beeline/api-contract/phone';
import type { Identity } from '@/auth/buzz-identity-storage';
import { router, useLocalSearchParams, usePathname, type Href } from 'expo-router';
import { memo, useCallback, useContext, useEffect, useRef, useState, type MutableRefObject, type ReactElement } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { FlatList } from 'react-native';
import { Swipeable } from 'react-native-gesture-handler';
import { XStack, YStack } from 'tamagui';
import { LogOut } from 'lucide-react-native';
import {
  FirstContentDrawContext,
  isInitialLandingNavigationSuppressed,
  isInitialLandingResolved,
  markInitialLandingResolved,
} from '@/navigation/initial-landing';
import { isPersonNameOnboardingPending } from '@/buzz/person-name';
import { initialAuthUrl } from '@/auth/desktop-auth-session';
import { deliverDesktopDeepLink } from '@/auth/desktop-deep-link';
import { parseCommunityInviteToken } from '@/buzz/community-invite';
import { parseReviewSecret } from '@/buzz/review-link';
import { subscribeClientReset } from '@/sync/client-reset';

const ROW_HEIGHT = 64;

/** The first Workspace view: quiet orientation, then two restrained actions. */
function EmptyRoomActions({
  canAddRoom,
  canConnectAgent,
  onAddRoom,
  onConnectAgent,
  testID = 'room-list-empty',
}: {
  canAddRoom: boolean;
  canConnectAgent: boolean;
  onAddRoom: () => void;
  onConnectAgent: () => void;
  testID?: string;
}) {
  return (
    <YStack padding="4" paddingTop="8" gap="2" testID={testID}>
      <T v="heading">No chats yet</T>
      <Copy small quiet>
        A chat holds the people and agents working on one thing.
      </Copy>
      <XStack gap="2" paddingTop="3">
        {canAddRoom ? (
          <Btn kind="primary" label="New chat" onPress={onAddRoom} testID="empty-add-room">
            New chat
          </Btn>
        ) : null}
        {canConnectAgent ? (
          <Btn label="Connect an agent" onPress={onConnectAgent} testID="empty-connect-agent">
            Connect an agent
          </Btn>
        ) : null}
      </XStack>
    </YStack>
  );
}

export function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export type DeckSession = { identity: Identity; relayUrl: string; workspaceId: string | null };

export default function SavedRoomDeck() {
  const rootRoute = useRef(usePathname() === '/').current;
  const requestedWorkspaceId = firstParam(
    useLocalSearchParams<{ communityId?: string | string[] }>().communityId,
  );
  const notifyDraw = useContext(FirstContentDrawContext);
  const [session, setSession] = useState<DeckSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  // Explicit launch routes can leave this root mounted under their screen.
  // Back must restore it even when its first attempt ended in a redirect.
  useFocusEffect(
    useCallback(() => {
      if (rootRoute && !session && isInitialLandingResolved()) setRetry((value) => value + 1);
    }, [rootRoute, session]),
  );
  useEffect(() => {
    const rootLanding = rootRoute && !isInitialLandingResolved();
    let cancelled = false;
    let stopWorkspace: (() => void) | undefined;
    const restore = async () => {
      stopWorkspace?.();
      setSession(null);
      setError(null);
      const [identity, relayUrl, url, naming] = await Promise.all([
        loadBuzzIdentity(),
        getEffectiveRelayUrl(),
        rootLanding ? initialAuthUrl().catch(() => null) : null,
        rootRoute ? isPersonNameOnboardingPending() : false,
      ]);
      if (cancelled) return;
      const mayRedirect = !rootLanding || !isInitialLandingNavigationSuppressed();
      if (rootLanding && url && mayRedirect) {
        if (deliverDesktopDeepLink(url, router)) return;
        const review = parseReviewSecret(url);
        const invite = parseCommunityInviteToken(url);
        if (review) {
          router.replace({ pathname: '/review/[secret]', params: { secret: review } });
          return;
        }
        if (invite) {
          router.replace({ pathname: '/join/[token]', params: { token: invite } });
          return;
        }
      }
      if (!identity || naming) {
        if (mayRedirect) router.replace('/beeline/onboarding');
        return;
      }
      stopWorkspace = watchActiveCommunityId(identity.publicKey, (workspaceId) => {
        if (cancelled) return;
        restoreStoredSurface(
          surfaceAddress(relayUrl, identity.publicKey, '/workspaces'),
          isWorkspaceListView,
        );
        // A Room saves its Workspace on arrival. The already drawn deck's
        // session does not change when that is the Workspace it is showing.
        setSession((current) =>
          current?.identity === identity &&
          current.relayUrl === relayUrl &&
          current.workspaceId === workspaceId
            ? current
            : { identity, relayUrl, workspaceId },
        );
      });
    };
    void restore().catch((reason) => {
      if (!cancelled) setError(appErrorCopy(reason));
    });
    const stopReset = subscribeClientReset(() => {
      cancelled = true;
      stopWorkspace?.();
      setSession(null);
      setRetry((value) => value + 1);
    });
    return () => {
      cancelled = true;
      stopWorkspace?.();
      stopReset();
    };
  }, [rootRoute, retry]);
  useEffect(() => {
    if (session || error) markInitialLandingResolved();
  }, [session, error]);
  if (error)
    return (
      <YStack
        flex={1}
        backgroundColor="canvas"
        onLayout={notifyDraw}
        testID="room-deck-unavailable"
      >
        <SafeTop />
        <YStack padding="4" gap="2">
          <T v="heading">Secure storage unavailable</T>
          <Copy small quiet>
            {error}
          </Copy>
          <XStack>
            <Btn
              label="Retry"
              accessibilityHint="Secure storage unavailable"
              onPress={() => setRetry((value) => value + 1)}
              testID="room-deck-error-retry"
            >
              {'Retry'}
            </Btn>
          </XStack>
        </YStack>
      </YStack>
    );
  return session ? (
    <BuzzChannels
      key={`${session.identity.publicKey}:${session.relayUrl}:${requestedWorkspaceId ?? session.workspaceId}`}
      session={session}
    />
  ) : (
    <PageLoader testID="rooms-loader-gate" />
  );
}

const EMPTY_CHATS: readonly ChatListItem[] = [];

/** A list re-render on navigation reaches every visible row. The memo keeps an
 * unchanged row's swipe and gesture handlers from rendering again. */
const SwipeableChatRow = memo(function SwipeableChatRow({
  item,
  swipesEnabled,
  canInteract,
  swipeableRefs,
  onClose,
  onLeave,
  children,
}: {
  item: ChatListItem;
  swipesEnabled: boolean;
  canInteract: () => boolean;
  swipeableRefs: MutableRefObject<Map<string, Swipeable | null>>;
  onClose: (item: ChatListItem) => Promise<void>;
  onLeave: (item: ChatListItem) => Promise<void>;
  children: ReactElement;
}) {
  const roomId = item.room.id;
  const setRef = useCallback(
    (ref: Swipeable | null) => {
      if (ref) swipeableRefs.current.set(roomId, ref);
      else swipeableRefs.current.delete(roomId);
    },
    [roomId, swipeableRefs],
  );
  const renderRightActions = useCallback(
    () => <RowSwipeAction item={item} canInteract={canInteract} onClose={onClose} onLeave={onLeave} />,
    [item, canInteract, onClose, onLeave],
  );
  return (
    <Swipeable
      enabled={swipesEnabled}
      activeOffsetX={[-15, 15]}
      failOffsetY={[-10, 10]}
      ref={setRef}
      friction={1}
      overshootRight={false}
      rightThreshold={ROW_HEIGHT}
      renderRightActions={renderRightActions}
      testID={`chat-close-swipe-${roomId}`}
    >
      {children}
    </Swipeable>
  );
}, (previous, next) => {
  // The row element is rebuilt on every list render; its memoized ChatRow
  // decides its own update, so compare the props it was built from instead.
  const a = previous.children.props as Record<string, unknown>;
  const b = next.children.props as Record<string, unknown>;
  return previous.item === next.item && previous.swipesEnabled === next.swipesEnabled
    && previous.canInteract === next.canInteract && previous.swipeableRefs === next.swipeableRefs
    && previous.onClose === next.onClose && previous.onLeave === next.onLeave
    && Object.keys(b).length === Object.keys(a).length && Object.keys(b).every((key) => a[key] === b[key]);
});

// Swipeable re-renders every row when the list is covered or measured; a memoized
// action keeps those re-renders from rebuilding each row's hidden button.
const RowSwipeAction = memo(function RowSwipeAction({
  item,
  canInteract,
  onClose,
  onLeave,
}: {
  item: ChatListItem;
  canInteract: () => boolean;
  onClose: (item: ChatListItem) => Promise<void>;
  onLeave: (item: ChatListItem) => Promise<void>;
}) {
  const title = `${roomRowName(item).sigil}${roomRowName(item).name}`;
  return (
    <YStack
      width={ROW_HEIGHT}
      backgroundColor="highlight"
      alignItems="center"
      justifyContent="center"
    >
      {item.directMessage ? (
        <Btn
          kind="quiet"
          label={`Close ${title}`}
          testID={`chat-close-action-${item.room.id}`}
          onPress={() => {
            if (canInteract()) void onClose(item);
          }}
        >
          <YStack alignItems="center" gap="0.5">
            <Glyph icon={LogOut} />
            <T v="meta" color="secondary" numberOfLines={1}>
              Close
            </T>
          </YStack>
        </Btn>
      ) : (
        <Btn
          kind="icon"
          label={`Leave ${title}`}
          testID={`room-leave-action-${item.room.id}`}
          onPress={() => {
            if (canInteract()) void onLeave(item);
          }}
        >
          <Glyph icon={LogOut} />
        </Btn>
      )}
    </YStack>
  );
});

const BuzzChannels = memo(function BuzzChannels({ session }: { session: DeckSession }) {
  const state = useChannelsRouteState(session);
  const view = useChannelsPresentation(state);
  // A chat open stores its Workspace. The list itself only derived one, so a
  // fresh session that never opened a chat left Tasks and Team spinning.
  useEffect(() => {
    if (session.workspaceId || !view.activeCommunityId) return;
    void saveActiveCommunityId(state.identity.publicKey, view.activeCommunityId);
  }, [session.workspaceId, view.activeCommunityId, state.identity.publicKey]);
  const { refreshMissed, refreshNow } = useChannelsRequestedActions(state, view);
  const actions = useChannelsRoomActions(state, view.rows, state.chatList?.chats ?? EMPTY_CHATS);
  useChannelsSubscriptions(state, view.activeCommunityId, refreshMissed);
  const { selectWorkspace, rowActions, openRoom, joining, join, clearing, clearJoinable } =
    useChannelsNavigation(state, view, actions);
  const repositories = useChannelsRepositories(state, view, openRoom);
  const { landing, closeAgentConnect, connectAgent } = useChannelsCompose(state, view);
  const { chatList, identity, isDesktop, error, refreshing, ageNow, onLayout } = state;
  const {
    activeCommunity,
    activeCommunityId,
    viewerIsAgent,
    canManageWorkspace,
    search,
    setSearch,
    pinned,
  } = view;
  const {
    roomListGestures,
    swipeableRefs,
    handleLeaveRoom,
    handleCloseChat,
    visibleRows: rows,
  } = actions;
  const canCreate = !viewerIsAgent && canManageWorkspace;
  const { scrolled, scrollProps } = useScrolledUnder();
  const workspaceName = chatList?.workspace.name ?? activeCommunity?.name ?? WORKSPACE_LABEL;
  // Desktop has no bare list in the middle: the top chat of the already loaded
  // list opens there (build spec, desktop walk "open: sidebar, #beeline in the middle").
  // A sidebar New chat request owns this deck instead: the chat it creates opens.
  const composingChat =
    state.newChatStep !== null ||
    Boolean(
      canCreate &&
      state.requestedNewRoom &&
      state.requestedNewRoom !== state.handledNewRoomRequest.current,
    );
  const desktopFirstChat = isDesktop && landing.kind === 'deck' ? rows[0]?.room.id : undefined;
  const openedDesktopChat = useRef(false);
  useEffect(() => {
    if (composingChat) openedDesktopChat.current = true;
    if (!desktopFirstChat || openedDesktopChat.current) return;
    openedDesktopChat.current = true;
    router.replace(roomHref(desktopFirstChat));
  }, [composingChat, desktopFirstChat]);

  if (landing.kind === 'error') {
    return (
      <YStack flex={1} backgroundColor="canvas" testID="room-deck-unavailable">
        <SafeTop />
        <ChatListHeader workspaceName={workspaceName} search={search} onSearch={setSearch} />
        <YStack padding="4">
          <Copy small quiet testID="room-deck-error-retry">
            {error ?? ''}
          </Copy>
        </YStack>
      </YStack>
    );
  }
  if (landing.kind !== 'deck' || !chatList) {
    // Other landings navigate above; pins only mark rows, so they never hold the list.
    // The header (name, Search, New chat) stays put while the list loads.
    return (
      <YStack flex={1} minHeight={0} backgroundColor="canvas">
        {isDesktop ? null : (
          <TabHeader
            workspaceName={workspaceName}
            onNew={canCreate ? () => state.setNewChatStep('menu') : undefined}
            search={search}
            onSearch={setSearch}
            scrolled={false}
          />
        )}
        <PageLoader testID="rooms-loader-gate" onLayout={onLayout} />
      </YStack>
    );
  }

  const empty = (
    <EmptyRoomActions
      canAddRoom={canCreate}
      canConnectAgent={!viewerIsAgent}
      onAddRoom={() => state.setNewChatStep('menu')}
      onConnectAgent={() => void connectAgent()}
      testID={isDesktop ? 'desktop-room-list-empty' : 'room-list-empty'}
    />
  );
  const footer = (
    <>
      <MessageMatches
        search={view.messageSearch}
        now={ageNow}
        onOpen={(result) => {
          if (activeCommunityId) router.push(messageSearchHref(result, activeCommunityId) as Href);
        }}
      />
      {search.open ? null : (
        <JoinableChats
          clearing={clearing}
          onClear={() => void clearJoinable(chatList.workspace.id)}
          chats={chatList.joinable ?? []}
          joining={joining}
          onJoin={(id, name) => void join(id, name)}
        />
      )}
    </>
  );
  const renderRow = (item: ChatListItem, index: number) => {
    const row = (
      <ChatRow
        item={item}
        viewer={chatList.viewer.pubkey}
        now={ageNow}
        first={index === 0}
        dividerOutside={!viewerIsAgent}
        last={index === rows.length - 1}
        pinned={pinned.includes(item.room.id)}
        onOpen={rowActions.press}
        onPin={rowActions.pin}
        onOpenThread={rowActions.thread}
        onNewThread={viewerIsAgent ? undefined : rowActions.newThread}
      />
    );
    if (viewerIsAgent) return row;
    return (
      <>
        {index === 0 ? null : <ChatRowDivider roomId={item.room.id} />}
        <SwipeableChatRow
          item={item}
          swipesEnabled={roomListGestures.swipesEnabled}
          canInteract={roomListGestures.canInteract}
          swipeableRefs={swipeableRefs}
          onClose={handleCloseChat}
          onLeave={handleLeaveRoom}
        >
          {row}
        </SwipeableChatRow>
      </>
    );
  };

  return (
    <BuzzCommunityShell
      communities={view.communities}
      activeCommunityId={activeCommunityId}
      onSelect={selectWorkspace}
      onAdd={() => router.push('/beeline/community' as Href)}
    >
      <YStack
        flex={1}
        minHeight={0}
        backgroundColor="canvas"
        onLayout={onLayout}
        testID={refreshing ? 'room-list-refreshing' : 'room-list-idle'}
      >
        {isDesktop ? null : (
          <TabHeader
            workspaceName={workspaceName}
            onNew={canCreate ? () => state.setNewChatStep('menu') : undefined}
            search={search}
            onSearch={setSearch}
            scrolled={scrolled}
          />
        )}
        {view.pinError ? (
          <YStack paddingHorizontal="4" paddingVertical="2">
            <Copy small color="removed">
              {view.pinError}
            </Copy>
          </YStack>
        ) : null}
        {state.deletedWorkspaceNotice ? (
          <YStack paddingHorizontal="4" paddingVertical="2">
            <Btn
              kind="quiet"
              label={state.deletedWorkspaceNotice}
              onPress={() => state.setDeletedWorkspaceNotice(null)}
              testID="workspace-deleted-notice"
            >
              <Copy small color="removed">
                {state.deletedWorkspaceNotice}
              </Copy>
            </Btn>
          </YStack>
        ) : null}
        {error ? (
          <YStack paddingHorizontal="4" paddingVertical="2">
            <Copy small color="removed">
              {error}
            </Copy>
          </YStack>
        ) : null}
        {isDesktop ? (
          chatList.chats.length === 0 ? (
            empty
          ) : (
            <YStack
              flex={1}
              alignItems="center"
              justifyContent="center"
              gap="2"
              padding="6"
              testID="desktop-room-selection-empty"
            >
              <Copy small quiet>
                Choose a chat from the sidebar.
              </Copy>
            </YStack>
          )
        ) : (
          <YStack
            flex={1}
            minHeight={0}
            testID="room-list-gestures"
            {...roomListGestures.touchHandlers}
          >
            <FlatList
              testID="room-list"
              {...roomListGestures.listHandlers}
              {...scrollProps}
              data={rows}
              keyExtractor={(item) => item.room.id}
              extraData={[roomListGestures.swipesEnabled, pinned, ageNow]}
              refreshing={refreshing}
              onRefresh={() => {
                state.setRefreshing(true);
                refreshNow();
              }}
              keyboardShouldPersistTaps="handled"
              renderItem={({ item, index }) => renderRow(item, index)}
              ListFooterComponent={footer}
              ListEmptyComponent={
                view.messageSearch.status !== 'unavailable' ? null : search.open ? (
                  <YStack padding="4" gap="2" testID="room-list-no-match">
                    <Copy quiet>No chats match.</Copy>
                  </YStack>
                ) : (
                  empty
                )
              }
            />
          </YStack>
        )}
      </YStack>
      <NewChatSheet
        step={state.newChatStep}
        onStep={state.setNewChatStep}
        busy={state.creatingRoom}
        name={view.roomName}
        onName={view.setRoomName}
        onCreateEmpty={(name, inviteOnly) => void repositories.createChat(name, null, inviteOnly)}
        candidates={state.repoCandidates}
        installations={state.repoInstallations}
        loading={state.repoAccessLoading}
        error={state.repoPickerError}
        notice={state.repoPickerNotice}
        onLoadRepositories={() => void repositories.loadRepositories()}
        onConnectGitHub={() => void repositories.handleAddGitHubAccount()}
        onPickRepository={(candidate) => void repositories.createRepositoryChat(candidate)}
      />
      {state.agentConnectVisible && activeCommunityId ? (
        <WorkspaceAddAgentSheet workspaceId={activeCommunityId} close={closeAgentConnect} />
      ) : null}
    </BuzzCommunityShell>
  );
});
