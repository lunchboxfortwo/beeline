import { useSendConfirmationState } from './send-confirmation';
import { prefetchRoomOpen } from '@/push/push-room-prefetch';
import { focusComposerSelection } from '@/buzz/composer-selection';
import { useTextDraft } from '@/buzz/use-text-draft';
import React, { useEffect, useLayoutEffect, useState, useRef, useCallback } from 'react';
import { Platform, type View } from 'react-native';
import { type ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { scheduleAnimationFrame } from '@/buzz/host-scheduler';
import { activeMentionAtCursor } from '@/buzz/room-participants';
import { type OwnerGrantNeeded } from '@/components/buzz/OwnerGrantNeededCard';
import { type RoomActionsSheetHandle } from '@/components/buzz/RoomRepositoryChoice';
import { subscribeCornerComposerDraft, takeCornerComposerDraft } from '@/buzz/message-corner-forward';
import type { useChatRoute } from './useChatRoute';
import type { useChatRoomSession } from './useChatRoomSession';
import type { useChatComposerRefs } from './useChatComposerRefs';
import type { useChatComposerDraft } from './useChatComposerDraft';

type Props = Pick<ReturnType<typeof useChatRoute>, 'decodedId'> &
  Pick<ReturnType<typeof useChatRoomSession>, 'userPubkey' | 'roomSurface'> &
  Pick<ReturnType<typeof useChatComposerRefs>, 'inputTextRef' | 'composerRef'> &
  Pick<ReturnType<typeof useChatComposerDraft>, 'inputText' | 'setDesktopDeliveryState' | 'setInputSelection' | 'setDismissedMentionKey'> &
  {
  setInputText: (update: string | ((previous: string) => string)) => void;
};

export function useChatActionState({
  decodedId, userPubkey, roomSurface, inputTextRef, inputText, setDesktopDeliveryState, setInputText, setInputSelection, setDismissedMentionKey, composerRef,
}: Props) {

  // Typed "the App does not cover this repository yet" state: rendered as a
  // share-with-owner CTA, never an error wall. `uncoveredOwners` feeds the
  // paste-flow plan so a foreign repo plans the share path instead of a
  // doomed self-connect.
  const [ownerGrant, setOwnerGrant] = useState<OwnerGrantNeeded | null>(null);

  const uncoveredOwnersRef = useRef<Set<string>>(new Set());

  const [cornerOpenRepoPrompt, setCornerOpenRepoPrompt] = useState(false);

  const [roomRepoAccessIssue, setRoomRepoAccessIssue] = useState<{
    fullName: string;
    reason: 'revoked' | 'not_granted';
    installationId?: number;
  } | null>(null);

  const roomActionsRef = useRef<RoomActionsSheetHandle>(null);

  const conversationFrameRef = useRef<View>(null);

  const setRoomActionsVisible = useCallback(
    (visible: boolean) => roomActionsRef.current?.setVisible(visible),
    [],
  );

  const [cornerActionsVisible, setCornerActionsVisible] = useState(false);
  const returnRoomId = roomSurface?.room.parentId;
  useEffect(() => {
    // The close action returns here after acceptance. Read its authorized
    // response while the person is choosing, rather than after route mount.
    if (cornerActionsVisible && returnRoomId) prefetchRoomOpen(returnRoomId);
  }, [cornerActionsVisible, returnRoomId]);

  const [dmActionsVisible, setDmActionsVisible] = useState(false);

  const [renameEditing, setRenameEditing] = useState(false);

  const [renameDraft, setRenameDraft, renameTextDraft] = useTextDraft(
    `rename:${decodedId}`,
    '',
    userPubkey || null,
  );

  const [renameBusy, setRenameBusy] = useState(false);

  const [renameError, setRenameError] = useState<string | null>(null);

  // This is an in-flight guard, not visible conversation state. The shared
  // corner status owns pending feedback without redrawing this transcript.
  const openingRandomCorner = useRef(false);
  const setOpeningRandomCorner = useCallback<React.Dispatch<React.SetStateAction<boolean>>>((next) => {
    openingRandomCorner.current = typeof next === 'function' ? next(openingRandomCorner.current) : next;
  }, []);

  const [forwardCornerPrompt, setForwardCornerPrompt] = useState<ChatDisplayMessage | null>(null);

  const [participantPickerVisible, setParticipantPickerVisible] = useState(false);

  const [participantPickerKind, setParticipantPickerKind] = useState<'person' | 'agent' | null>(
    null,
  );

  const [membershipError, setMembershipError] = useState<string | null>(null);

  const [agentConnectVisible, setAgentConnectVisible] = useState(false);

  const [roomLifecycleBusy, setRoomLifecycleBusy] = useState(false);

  const directMessage = roomSurface?.directMessage ?? null;

  // Hoisted above the pane handlers that need it in their dependency arrays.
  const isDirectMessage = Boolean(directMessage);

  const [composerFocused, setComposerFocused] = useState(false);

  const [createPollVisible, setCreatePollVisible] = useState(false);

  const [createPollBusy, setCreatePollBusy] = useState(false);

  const [permissionActionId, setPermissionActionId] = useState<string | null>(null);

  const [grantActionId, setGrantActionId] = useState<string | null>(null);

  const [connectorOfferActionId, setConnectorOfferActionId] = useState<string | null>(null);

  const [appSignInActionId, setAppSignInActionId] = useState<string | null>(null);

  const [choiceActionId, setChoiceActionId] = useState<string | null>(null);

  /** Proposal currently being confirmed, and the last refusal/failure text. */
  const [targetBranchActionId, setTargetBranchActionId] = useState<string | null>(null);

  const [targetBranchNotice, setTargetBranchNotice] = useState<{
    proposalId: string;
    text: string;
  } | null>(null);

  const { pendingAck, setPendingAck, receivedSteer, setReceivedSteer } = useSendConfirmationState();


  useLayoutEffect(() => {
    inputTextRef.current = inputText;
  }, [inputText]);

  useEffect(() => {
    setDesktopDeliveryState(null);
  }, [decodedId, userPubkey]);


  const stagedComposerFocusRef = useRef<{ start: number; end: number } | null>(null);

  useEffect(() => {
    const consumeStagedDraft = () => {
      // A corner opened by a swipe-right forward or a parent chat recovering
      // a draft from a rolled-back pending thread receives the staged text.
      const staged = takeCornerComposerDraft(decodedId);
      if (staged === undefined) return;
      const existing = inputTextRef.current;
      const merged = existing && existing !== staged ? `${existing}\n${staged}` : staged;
      const selection = { start: merged.length, end: merged.length };
      inputTextRef.current = merged;
      setInputText(merged);
      setInputSelection(selection);
      // The forward ends with the author's @handle; the cursor after it should
      // not reopen the mention menu.
      const mention = activeMentionAtCursor(merged, merged.length);
      setDismissedMentionKey(mention ? `${merged}:${mention.start}:${mention.end}` : null);
      stagedComposerFocusRef.current = selection;
    };
    consumeStagedDraft();
    if (!decodedId || typeof subscribeCornerComposerDraft !== 'function') return;
    return subscribeCornerComposerDraft(decodedId, consumeStagedDraft);
  }, [decodedId]);


  const composerMounted = Boolean(roomSurface);

  useEffect(() => {
    // The composer mounts only once the new corner has loaded, so the staged
    // forward's cursor waits for it.
    const fullSelection = stagedComposerFocusRef.current;
    if (!composerMounted || !fullSelection) return;
    stagedComposerFocusRef.current = null;
    scheduleAnimationFrame(() => {
      focusComposerSelection(composerRef.current, fullSelection, Platform.OS);
    });
  }, [composerMounted, decodedId]);
  return {
    setMembershipError, isDirectMessage, participantPickerVisible, roomRepoAccessIssue, setCornerOpenRepoPrompt, participantPickerKind, composerFocused, directMessage, setAgentConnectVisible, setParticipantPickerKind, setParticipantPickerVisible, targetBranchActionId, pendingAck, setPendingAck, receivedSteer, setReceivedSteer, setPermissionActionId, grantActionId, setGrantActionId, choiceActionId, setChoiceActionId, createPollBusy, setCreatePollBusy, setCreatePollVisible, connectorOfferActionId, setConnectorOfferActionId, setTargetBranchNotice, setTargetBranchActionId, setRoomActionsVisible, roomLifecycleBusy, setRoomLifecycleBusy, renameBusy, setRenameEditing, setRenameError, renameDraft, setRenameBusy, renameTextDraft, openingRandomCorner, setOpeningRandomCorner, setForwardCornerPrompt, forwardCornerPrompt, uncoveredOwnersRef, setOwnerGrant, setRoomRepoAccessIssue, permissionActionId, appSignInActionId, setAppSignInActionId, targetBranchNotice, conversationFrameRef, setCornerActionsVisible, setDmActionsVisible, cornerOpenRepoPrompt, ownerGrant, setComposerFocused, membershipError, roomActionsRef, renameEditing, setRenameDraft, renameError, dmActionsVisible, cornerActionsVisible, agentConnectVisible, createPollVisible,
  };
}
