import type React from 'react';
import { useCallback, useEffect, useMemo, useState, type SetStateAction } from 'react';
import type { AgentComposerCommand, RoomView } from '@beeline/api-contract/phone';
import * as Haptics from 'expo-haptics';
import { loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { MonolithRigTransport, type RoomViewClient as RoomClient } from '@/sync/transport';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { mentionedAgentPubkey, type RoomRosterParticipant } from '@/buzz/room-participants';
import {
  agentMentionSlashQuery,
  availableAgentMentionCommands,
  availableSlashVerbs,
  FAST_MODE_COMMAND,
  fastModeCommandState,
  insertAgentSlashCommand,
  slashVerbQuery,
  type FastModeCommandState,
} from '@/buzz/slash-verbs';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';

export type InputSelection = { start: number; end: number };

/** The few Room facts the composer reads, so a new message or presence tick
 * (a new RoomView object) does not re-render it. */
export type ComposerRoom = {
  name?: string;
  hasAgentMembers: boolean;
  canSend: boolean;
  repositoryResolution?: RoomView['repositoryResolution'];
  cornerLocked?: boolean;
};

/** Pane-local slash-verb and `@agent /command` controller owned 1:1 by `ChatComposerPane`. */
export function useComposerCommandController({
  roomParticipants,
  inputText,
  decodedId,
  viewerPubkey,
  roomClient,
  activeCommunityId,
  transport,
  setSessionTransport,
  replaceInputText,
  setComposerHeight,
  isCorner,
  isDirectMessage,
  viewerIsAgent,
  composerRoom,
  canManageWorkspace,
  pendingCornerRequest,
  pendingTargetBranchProposal,
  targetBranchActionId,
  composerFocused,
  dismissedSlashText,
  setHighlightedSlashVerbIndex,
}: {
  roomParticipants: readonly RoomRosterParticipant[];
  inputText: string;
  decodedId: string;
  viewerPubkey: string | undefined;
  roomClient: RoomClient | null;
  activeCommunityId: string | null;
  transport: MonolithRigTransport | null;
  setSessionTransport: (transport: MonolithRigTransport) => void;
  replaceInputText: (text: string, selection?: SetStateAction<InputSelection>) => void;
  setComposerHeight: React.Dispatch<React.SetStateAction<number>>;
  isCorner: boolean;
  isDirectMessage: boolean;
  viewerIsAgent: boolean;
  composerRoom: ComposerRoom | null;
  canManageWorkspace: boolean;
  pendingCornerRequest: ChatDisplayMessage | undefined;
  pendingTargetBranchProposal: ChatDisplayMessage | undefined;
  targetBranchActionId: string | null;
  composerFocused: boolean;
  dismissedSlashText: string | null;
  setHighlightedSlashVerbIndex: React.Dispatch<React.SetStateAction<number>>;
}) {
  const [agentCommandsByScope, setAgentCommandsByScope] = useState<
    Record<string, readonly AgentComposerCommand[]>
  >({});
  const [agentFastModeByScope, setAgentFastModeByScope] = useState<
    Record<string, FastModeCommandState | null>
  >({});

  const currentSlashQuery = useMemo(() => slashVerbQuery(inputText), [inputText]);
  const mentionSlash = useMemo(() => agentMentionSlashQuery(inputText), [inputText]);
  const mentionSlashAgentPubkey = useMemo(() => {
    if (!mentionSlash) return null;
    return (
      mentionedAgentPubkey(
        `@${mentionSlash.mention}`,
        roomParticipants.filter((member) => member.kind === 'agent'),
      ) ?? null
    );
  }, [mentionSlash, roomParticipants]);
  const mentionAgentCommandScope = mentionSlashAgentPubkey
    ? `${decodedId}:${viewerPubkey}:${mentionSlashAgentPubkey}`
    : null;
  const mentionAgentCommands = useMemo(() => {
    if (!mentionSlash || !mentionAgentCommandScope) return [];
    const published = agentCommandsByScope[mentionAgentCommandScope];
    return availableAgentMentionCommands(
      published ?? [],
      mentionSlash.query,
      agentFastModeByScope[mentionAgentCommandScope],
    );
  }, [agentCommandsByScope, agentFastModeByScope, mentionAgentCommandScope, mentionSlash]);

  const mentionAgentLacksCommands = Boolean(
    mentionSlash &&
      mentionSlashAgentPubkey &&
      mentionAgentCommandScope &&
      agentCommandsByScope[mentionAgentCommandScope] !== undefined &&
      (agentCommandsByScope[mentionAgentCommandScope]?.length ?? 0) === 0,
  );

  useEffect(() => {
    const pubkey = mentionSlashAgentPubkey;
    const scope = mentionAgentCommandScope;
    if (!pubkey || !scope || !roomClient || !activeCommunityId) return;
    if (agentCommandsByScope[scope] !== undefined && agentFastModeByScope[scope] !== undefined) {
      return;
    }
    let cancelled = false;
    roomClient
      .agent(activeCommunityId, pubkey)
      .then((detail) => {
        if (!cancelled) {
          setAgentCommandsByScope((current) => ({ ...current, [scope]: detail.commands ?? [] }));
          setAgentFastModeByScope((current) => ({
            ...current,
            [scope]: fastModeCommandState(detail, viewerPubkey),
          }));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    activeCommunityId,
    agentCommandsByScope,
    agentFastModeByScope,
    decodedId,
    mentionAgentCommandScope,
    mentionSlashAgentPubkey,
    roomClient,
    viewerPubkey,
  ]);

  useEffect(() => {
    if (mentionSlashAgentPubkey) return;
    setAgentFastModeByScope((current) => (Object.keys(current).length ? {} : current));
  }, [mentionSlashAgentPubkey]);

  const insertAgentCommand = useCallback(
    (name: string) => {
      const next = insertAgentSlashCommand(inputText, name);
      replaceInputText(next, { start: next.length, end: next.length });
      setComposerHeight(COMPOSER_MIN_HEIGHT);
      void Haptics.selectionAsync();
    },
    [inputText, replaceInputText, setComposerHeight],
  );

  const toggleAgentFastMode = useCallback(async () => {
    const pubkey = mentionSlashAgentPubkey;
    const scope = mentionAgentCommandScope;
    const current = scope ? agentFastModeByScope[scope] : null;
    if (!pubkey || !scope || !current || current.status === 'saving' || !activeCommunityId) return;
    const enabled = !current.enabled;
    setAgentFastModeByScope((state) => ({
      ...state,
      [scope]: { enabled: current.enabled, status: 'saving' },
    }));
    void Haptics.selectionAsync();
    try {
      let writeTransport = transport;
      if (!writeTransport) {
        const identity = await loadBuzzIdentity();
        if (!identity) throw new Error('Beeline identity is unavailable');
        writeTransport = new MonolithRigTransport(identity);
        setSessionTransport(writeTransport);
      }
      await writeTransport.setAgentModelConfig(activeCommunityId, pubkey, { fastMode: enabled });
      setAgentFastModeByScope((state) => ({ ...state, [scope]: { enabled } }));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch {
      setAgentFastModeByScope((state) => ({
        ...state,
        [scope]: { enabled: current.enabled, status: 'failed' },
      }));
    }
  }, [
    activeCommunityId,
    agentFastModeByScope,
    mentionAgentCommandScope,
    mentionSlashAgentPubkey,
    setSessionTransport,
    transport,
  ]);

  const selectAgentCommand = useCallback(
    (name: string) => {
      if (name === FAST_MODE_COMMAND) {
        void toggleAgentFastMode();
        return;
      }
      insertAgentCommand(name);
    },
    [insertAgentCommand, toggleAgentFastMode],
  );

  const slashVerbs = useMemo(
    () =>
      availableSlashVerbs(
        {
          canBuild: Boolean(!isCorner && !isDirectMessage && !viewerIsAgent && composerRoom?.canSend),
          canCreatePoll: Boolean(
            !isCorner && !isDirectMessage && !viewerIsAgent && composerRoom?.canSend,
          ),
          canManageSchedules: Boolean(
            !isCorner &&
              !viewerIsAgent &&
              (isDirectMessage ? Boolean(composerRoom?.canSend) : canManageWorkspace),
          ),
          canRunWorkflows: Boolean(
            !isCorner &&
              !isDirectMessage &&
              !viewerIsAgent &&
              canManageWorkspace &&
              composerRoom?.repositoryResolution === 'repository',
          ),
          canOpenCorner: Boolean(!isCorner && !viewerIsAgent && pendingCornerRequest),
          canRename: Boolean(!isCorner && !isDirectMessage && !viewerIsAgent && canManageWorkspace),
          canCloseCorner:
            isCorner &&
            !viewerIsAgent &&
            (composerRoom?.cornerLocked !== true || canManageWorkspace),
          canChangeTargetBranch: Boolean(
            !isCorner &&
              !viewerIsAgent &&
              canManageWorkspace &&
              pendingTargetBranchProposal &&
              !targetBranchActionId,
          ),
          canAddAgent: Boolean(!isCorner && !isDirectMessage && !viewerIsAgent),
          canInvitePerson: Boolean(
            !isCorner && !isDirectMessage && !viewerIsAgent && canManageWorkspace,
          ),
        },
        currentSlashQuery ?? mentionSlash?.query ?? '',
      ),
    [
      currentSlashQuery,
      mentionSlash?.query,
      canManageWorkspace,
      isCorner,
      isDirectMessage,
      pendingCornerRequest,
      pendingTargetBranchProposal,
      targetBranchActionId,
      viewerIsAgent,
      composerRoom?.repositoryResolution,
      composerRoom?.canSend,
      composerRoom?.cornerLocked,
    ],
  );

  const slashMenuVisible = Boolean(
    composerFocused &&
      (currentSlashQuery !== null || (mentionSlash !== null && mentionSlashAgentPubkey !== null)) &&
      dismissedSlashText !== inputText,
  );
  const paletteItemCount = mentionAgentCommands.length + slashVerbs.length;

  useEffect(() => {
    setHighlightedSlashVerbIndex(0);
  }, [currentSlashQuery, mentionSlash?.query, paletteItemCount, setHighlightedSlashVerbIndex]);

  return {
    currentSlashQuery,
    mentionSlash,
    mentionSlashAgentPubkey,
    mentionAgentCommands,
    mentionAgentLacksCommands,
    slashVerbs,
    slashMenuVisible,
    paletteItemCount,
    selectAgentCommand,
  };
}

export type ChatComposerCommandController = ReturnType<typeof useComposerCommandController>;
