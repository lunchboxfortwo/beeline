import { useCallback } from 'react';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, type Href } from 'expo-router';
import { scheduleAnimationFrame } from '@/buzz/host-scheduler';
import { openExternalUrl } from '@/utils/open-external-url';
import { type BuiltInSlashVerbId } from '@/buzz/slash-verbs';
import { useNewThread } from '@/ui/screens/chats/use-new-thread';
import { copyEntireTurn } from '@/buzz/message-copy';
import { storeTempText } from '@/sync/persistence';
import { useScopedCallbacks } from '@/buzz/use-stable';
import type { ChatComposerCommandController } from './useChatComposerCommandController';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';
import type { useChatComposerRefs } from './useChatComposerRefs';
import type { useChatComposerDraft } from './useChatComposerDraft';
import type { useChatDesktopLayout } from './useChatDesktopLayout';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatRoute } from './useChatRoute';
import type { useChatActionState } from './useChatActionState';
import type { useChatRoomPresentation } from './useChatRoomPresentation';
import type { useChatComposerSuggestions } from './useChatComposerSuggestions';
import type { useChatCardActions } from './useChatCardActions';
import type { useChatCornerActions } from './useChatCornerActions';
import type { useChatNavigation } from './useChatNavigation';
import type { useChatMembershipActions } from './useChatMembershipActions';
import type { useChatComposerSend } from './useChatComposerSend';
import type { useChatMessageActions } from './useChatMessageActions';

type Props = Pick<ReturnType<typeof useChatComposerRefs>, 'inputTextRef' | 'composerRef'> &
  Pick<ReturnType<typeof useChatComposerDraft>, 'setInputSelection' | 'setComposerHeight' | 'setDismissedSlashText' | 'setHighlightedSlashVerbIndex' | 'inputText' | 'highlightedSlashVerbIndex'> &
  Pick<ReturnType<typeof useChatDesktopLayout>, 'activeCommunityId' | 'openWorkspaceRoster' | 'cacheViewerPubkey'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'transport'> &
  Pick<ReturnType<typeof useChatRoute>, 'decodedId'> &
  Pick<ReturnType<typeof useChatActionState>, 'setCreatePollVisible' | 'setMembershipError' | 'setParticipantPickerKind' | 'setParticipantPickerVisible'> &
  Pick<ReturnType<typeof useChatRoomPresentation>, 'canManageWorkspace' | 'handleOpenChannelReference' | 'handleOpenMention'> &
  Pick<ReturnType<typeof useChatComposerSuggestions>, 'pendingCornerRequest' | 'pendingTargetBranchProposal'> &
  Pick<ReturnType<typeof useChatCardActions>, 'handleWritePermission' | 'handleConfirmTargetBranch'> &
  Pick<ReturnType<typeof useChatCornerActions>, 'startRenameFromTitle' | 'handleForwardToNewCorner'> &
  Pick<ReturnType<typeof useChatNavigation>, 'handleCloseCorner'> &
  Pick<ReturnType<typeof useChatMembershipActions>, 'handleConnectAgent'> &
  Pick<ReturnType<typeof useChatComposerSend>, 'handleSend'> &
  Pick<ReturnType<typeof useChatMessageActions>, 'beginForward'> &
  {
  setInputText: (update: string | ((previous: string) => string)) => void;
  commandController: ChatComposerCommandController;
};

export function useChatComposerCommands({
  inputTextRef, setInputText, setInputSelection, setComposerHeight, setDismissedSlashText, setHighlightedSlashVerbIndex, composerRef, inputText, commandController, activeCommunityId, transport, decodedId, setCreatePollVisible, canManageWorkspace, pendingCornerRequest, handleWritePermission, startRenameFromTitle, handleCloseCorner, pendingTargetBranchProposal, handleConfirmTargetBranch, handleConnectAgent, setMembershipError, setParticipantPickerKind, openWorkspaceRoster, setParticipantPickerVisible, highlightedSlashVerbIndex, handleSend, beginForward, handleForwardToNewCorner, handleOpenChannelReference, handleOpenMention, cacheViewerPubkey,
}: Props) {

  const { mentionAgentCommands, slashVerbs, selectAgentCommand } = commandController;

  const clearSlashComposer = useCallback(() => {
    inputTextRef.current = '';
    setInputText('');
    setInputSelection({ start: 0, end: 0 });
    setComposerHeight(COMPOSER_MIN_HEIGHT);
    setDismissedSlashText(null);
    setHighlightedSlashVerbIndex(0);
    scheduleAnimationFrame(() => composerRef.current?.focus());
  }, []);


  const dismissSlashMenu = useCallback(() => {
    clearSlashComposer();
    void Haptics.selectionAsync();
  }, [clearSlashComposer]);


  const openNewThread = useNewThread(() => transport);

  const runSlashVerb = useCallback(
    (verb: BuiltInSlashVerbId) => {
      clearSlashComposer();
      void Haptics.selectionAsync();
      switch (verb) {
        case 'build':
          void openNewThread(decodedId);
          return;
        case 'poll':
          setCreatePollVisible(true);
          return;
        case 'schedule':
          if (!canManageWorkspace || !activeCommunityId) return;
          router.push({
            pathname: '/beeline/settings/schedules',
            params: { roomId: decodedId, workspaceId: activeCommunityId },
          } as unknown as Href);
          return;
        case 'workflow':
          if (!canManageWorkspace) return;
          router.push({
            pathname: '/beeline/settings/workflows',
            params: { roomId: decodedId },
          } as unknown as Href);
          return;
        case 'open-corner':
          if (pendingCornerRequest) void handleWritePermission(pendingCornerRequest, 'allow');
          return;
        case 'rename':
          startRenameFromTitle();
          return;
        case 'close-corner':
          void handleCloseCorner();
          return;
        case 'change-target-branch':
          if (pendingTargetBranchProposal) {
            void handleConfirmTargetBranch(pendingTargetBranchProposal);
          }
          return;
        case 'add-agent':
          if (!canManageWorkspace) {
            handleConnectAgent();
            return;
          }
          setMembershipError(null);
          setParticipantPickerKind('agent');
          openWorkspaceRoster();setParticipantPickerVisible(true);
          return;
        case 'invite':
          if (!canManageWorkspace) return;
          setMembershipError(null);
          setParticipantPickerKind('person');
          openWorkspaceRoster();setParticipantPickerVisible(true);
      }
    },
    [
      openNewThread,
      clearSlashComposer,
      openWorkspaceRoster,
      activeCommunityId,
      canManageWorkspace,
      decodedId,
      handleCloseCorner,
      handleConnectAgent,
      handleConfirmTargetBranch,
      handleWritePermission,
      pendingCornerRequest,
      pendingTargetBranchProposal,
      startRenameFromTitle,
    ],
  );


  /** Select whatever the highlight points at across commands-then-verbs. */
  const selectHighlightedPaletteItem = useCallback(() => {
    const commandIndex = highlightedSlashVerbIndex - mentionAgentCommands.length;
    if (commandIndex < 0) {
      const command = mentionAgentCommands[highlightedSlashVerbIndex];
      if (command) {
        selectAgentCommand(command.name);
        return;
      }
    } else {
      const verb = slashVerbs[commandIndex];
      if (verb) {
        runSlashVerb(verb.id);
        return;
      }
    }
    // No match at all: Enter/the send button passes the text through as an
    // ordinary message instead of dying as a dead end. The daemon visibly
    // marks such text on the other side.
    handleSend();
  }, [
    handleSend,
    highlightedSlashVerbIndex,
    selectAgentCommand,
    inputText,
    mentionAgentCommands,
    runSlashVerb,
    slashVerbs,
  ]);


  const handleOpenGitHubEvent = useCallback((url: string) => {
    void openExternalUrl(url).catch(() => undefined);
  }, []);

  // A name in a system line opens the roster, where that identity lives.
  const handleOpenSystemIdentity = useCallback(() => {
    router.push({
      pathname: '/beeline/members',
      params: activeCommunityId ? { communityId: activeCommunityId } : {},
    } as Href);
  }, [activeCommunityId]);

  const handleCopyLedgerMessage = useCallback((text: string) => {
    void copyEntireTurn(text, Clipboard.setStringAsync);
  }, []);

  const handleSelectLedgerMessage = useCallback((text: string) => {
    const textId = storeTempText(text);
    router.push({ pathname: '/text-selection', params: { textId } } as Href);
  }, []);

  const rowActions = useScopedCallbacks({
    handleWritePermission,
    beginForward,
    handleForwardToNewCorner,
    handleConfirmTargetBranch,
    handleOpenChannelReference,
    handleOpenMention
  }, `${decodedId}\0${cacheViewerPubkey}`);
  return {
    rowActions, handleOpenGitHubEvent, handleOpenSystemIdentity, handleCopyLedgerMessage, dismissSlashMenu, runSlashVerb, selectHighlightedPaletteItem, handleSelectLedgerMessage,
  };
}
