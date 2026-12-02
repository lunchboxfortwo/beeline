import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from 'react';
import type { AgentComposerCommand, ChatListItem, RoomView } from '@beeline/api-contract/phone';
import * as Haptics from 'expo-haptics';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { loadBuzzIdentity } from '@/auth/buzz-identity-storage';
import { MonolithRigTransport, type RoomViewClient as RoomClient } from '@/sync/transport';
import { useScrollFollowOnLayoutChange } from '@/buzz/room-scroll-follow';
import type { TextDraft } from '@/buzz/text-draft-store';
import type { TranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import {
  activeChannelAtCursor,
  channelSuggestionCandidates,
  filterChannelSuggestions,
} from '@/buzz/channel-suggestions';
import { useRoomCorners } from '@/buzz/use-room-corners';
import {
  getRoomCorners,
  roomCornerListView,
  roomOpenCornerRows,
  type RoomCorners,
} from '@/buzz/room-corner-store';
import {
  activeMentionAtCursor,
  filterMentionCandidates,
  mentionedAgentPubkey,
  type RoomRosterParticipant,
} from '@/buzz/room-participants';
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
import { ChatSurfaceComposer } from './ChatSurfaceComposer';
import {
  CHANNEL_MENTION_OPTION,
  COMPOSER_MIN_HEIGHT,
  SYSTEM_MENTION_OPTION,
} from './chat-surface-values';

type ComposerProps = React.ComponentProps<typeof ChatSurfaceComposer>;
type FromInput =
  | 'commandController'
  | 'inputText'
  | 'composerInputRevision'
  | 'composerHeight'
  | 'highlightedMentionIndex'
  | 'highlightedSlashVerbIndex'
  | 'selectHighlightedPaletteItem'
  | 'mentionMenuVisible'
  | 'mentionSuggestions'
  | 'channelMenuVisible'
  | 'channelSuggestions'
  | 'activeChannel'
  | 'suggestionCount'
  | 'mentionMenuKey'
  | 'channelMenuKey';
type MenuInputs = Omit<
  Parameters<typeof useComposerMenus>[0],
  'inputText' | 'inputSelection' | 'dismissedMentionKey'
>;
type CommandInputs = Omit<
  Parameters<typeof useComposerCommandController>[0],
  'inputText' | 'dismissedSlashText'
>;

type Props = Omit<ComposerProps, FromInput> &
  MenuInputs &
  CommandInputs & {
    composerInput: ComposerInput;
    composerDraft: TextDraft<string>;
    /** Web follows the tail as the composer and keyboard footprint shrink. */
    webScroll?: TranscriptScrollController<ChatDisplayMessage>;
  };

/**
 * The composer's render boundary. It alone subscribes to the draft text and
 * the per-keystroke state, and derives the `@`/`#` menus and the slash
 * palette from them, so typing never re-renders the chat surface or the
 * transcript.
 */
export const ChatComposerPane = React.memo(function ChatComposerPane({
  composerInput,
  composerDraft,
  webScroll,
  ...props
}: Props) {
  const input = useComposerInput(composerInput, composerDraft);
  const menus = useComposerMenus({
    ...props,
    inputText: input.inputText,
    inputSelection: input.selection,
    dismissedMentionKey: input.dismissedMentionKey,
  });
  const commandController = useComposerCommandController({
    ...props,
    inputText: input.inputText,
    dismissedSlashText: input.dismissedSlashText,
  });
  const { mentionAgentCommands, slashVerbs, selectAgentCommand } = commandController;
  const { runSlashVerb, handleSend } = props;
  const highlighted = input.highlightedSlashVerbIndex;
  const selectHighlightedPaletteItem = useCallback(() => {
    const commandIndex = highlighted - mentionAgentCommands.length;
    if (commandIndex < 0) {
      const command = mentionAgentCommands[highlighted];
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
    void handleSend();
  }, [handleSend, highlighted, mentionAgentCommands, runSlashVerb, selectAgentCommand, slashVerbs]);
  return (
    <>
      {webScroll ? (
        <WebComposerFollow
          composerHeight={input.height}
          turnVisible={Boolean(props.composerAck)}
          scroll={webScroll}
        />
      ) : null}
      <ChatSurfaceComposer
        {...props}
        {...menus}
        commandController={commandController}
        inputText={input.inputText}
        composerInputRevision={input.revision}
        composerHeight={input.height}
        highlightedMentionIndex={input.highlightedMentionIndex}
        highlightedSlashVerbIndex={highlighted}
        selectHighlightedPaletteItem={selectHighlightedPaletteItem}
      />
    </>
  );
});

function WebComposerFollow({
  composerHeight,
  turnVisible,
  scroll,
}: {
  composerHeight: number;
  turnVisible: boolean;
  scroll: TranscriptScrollController<ChatDisplayMessage>;
}) {
  const footprint = composerHeight + useKeyboardState((state) => state.height);
  const decision = useScrollFollowOnLayoutChange({
    footprint,
    layoutKey: turnVisible ? 'turn' : 'no-turn',
    isPinnedToTail: scroll.isPinnedToTail(),
    isUserDragging: scroll.isUserDragging(),
  });
  useLayoutEffect(() => {
    if (decision === 'scroll') scroll.follow();
  }, [decision, footprint, turnVisible, scroll]);
  return null;
}

/** The `@` and `#` menus at the caret. Runs inside the composer, which owns the text. */
export function useComposerMenus({
  inputText,
  inputSelection,
  dismissedMentionKey,
  describedRoomParticipants,
  composerFocused,
  isDirectMessage,
  parentChannelId,
  decodedId,
  roomClient,
  channelRooms,
}: {
  inputText: string;
  inputSelection: InputSelection;
  dismissedMentionKey: string | null;
  describedRoomParticipants: readonly RoomRosterParticipant[];
  composerFocused: boolean;
  isDirectMessage: boolean;
  parentChannelId: string | undefined;
  decodedId: string;
  roomClient: RoomClient | null;
  channelRooms: readonly ChannelRoom[];
}) {
  const activeMention = useMemo(
    () =>
      inputSelection.start === inputSelection.end
        ? activeMentionAtCursor(inputText, inputSelection.start)
        : null,
    [inputSelection.end, inputSelection.start, inputText],
  );
  const mentionMenuKey = activeMention
    ? `${inputText}:${activeMention.start}:${activeMention.end}`
    : null;
  const mentionCandidateRoster = useMemo(
    () => [CHANNEL_MENTION_OPTION, ...describedRoomParticipants, SYSTEM_MENTION_OPTION],
    [describedRoomParticipants],
  );
  const mentionSuggestions = useMemo(
    () =>
      activeMention
        ? filterMentionCandidates(mentionCandidateRoster, activeMention.query)
        : { matches: [], overflow: 0 },
    [activeMention, mentionCandidateRoster],
  );
  const mentionMenuVisible = Boolean(
    composerFocused &&
      mentionMenuKey &&
      mentionMenuKey !== dismissedMentionKey &&
      mentionSuggestions.matches.length > 0,
  );

  const activeChannel = useMemo(
    () =>
      inputSelection.start === inputSelection.end
        ? activeChannelAtCursor(inputText, inputSelection.start)
        : null,
    [inputSelection.end, inputSelection.start, inputText],
  );
  const channelMenuKey = activeChannel
    ? `#${inputText}:${activeChannel.start}:${activeChannel.end}`
    : null;
  const channelCornerRoomId = isDirectMessage ? null : (parentChannelId ?? decodedId);
  const [channelCornersRoomId, setChannelCornersRoomId] = useState<string | null>(null);
  useEffect(() => {
    if (activeChannel && channelCornerRoomId && roomClient) {
      setChannelCornersRoomId(channelCornerRoomId);
    }
  }, [activeChannel, channelCornerRoomId, roomClient]);

  const channelCornerRecord = useRoomCorners(
    channelCornersRoomId === channelCornerRoomId ? (channelCornerRoomId ?? undefined) : undefined,
    roomClient,
    false,
  );
  const residentChannelCorners = useMemo(
    () =>
      activeChannel && channelCornerRoomId && channelCornersRoomId !== channelCornerRoomId
        ? channelCornerSource(getRoomCorners(channelCornerRoomId))
        : null,
    [activeChannel, channelCornerRoomId, channelCornersRoomId],
  );
  const subscribedChannelCorners = useMemo(
    () => (channelCornerRecord.record ? channelCornerSource(channelCornerRecord.record) : null),
    [channelCornerRecord.record],
  );
  const channelCorners = subscribedChannelCorners ?? residentChannelCorners;

  const channelSuggestions = useMemo(() => {
    if (!activeChannel) return { matches: [], overflow: 0 };
    const corners = channelCorners?.roomId === channelCornerRoomId ? channelCorners : null;
    return filterChannelSuggestions(
      channelSuggestionCandidates(
        channelRooms,
        corners?.room ??
          (channelCornerRoomId
            ? (channelRooms.find((room) => room.id === channelCornerRoomId) ?? null)
            : null),
        corners?.corners ?? [],
      ),
      activeChannel.query,
    );
  }, [activeChannel, channelCorners, channelCornerRoomId, channelRooms]);

  const channelMenuVisible = Boolean(
    composerFocused &&
      channelMenuKey &&
      channelMenuKey !== dismissedMentionKey &&
      channelSuggestions.matches.length > 0,
  );
  const suggestionCount = mentionMenuVisible
    ? mentionSuggestions.matches.length
    : channelMenuVisible
      ? channelSuggestions.matches.length
      : 0;

  return {
    activeChannel,
    mentionMenuVisible,
    mentionSuggestions,
    channelMenuVisible,
    channelSuggestions,
    suggestionCount,
    mentionMenuKey,
    channelMenuKey,
  };
}

function channelCornerSource(record: RoomCorners) {
  const view = roomCornerListView(record);
  if (!view) return null;
  return {
    roomId: view.room.id,
    room: { name: view.room.name },
    corners: roomOpenCornerRows(record).map((item) => ({
      id: item.corner.id,
      name: item.corner.name,
      activityAt: item.latestMessage?.createdAt ?? item.stateAt,
    })),
  };
}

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

  return useMemo(
    () => ({
      currentSlashQuery,
      mentionSlash,
      mentionSlashAgentPubkey,
      mentionAgentCommands,
      mentionAgentLacksCommands,
      slashVerbs,
      slashMenuVisible,
      paletteItemCount,
      selectAgentCommand,
    }),
    [
      currentSlashQuery,
      mentionSlash,
      mentionSlashAgentPubkey,
      mentionAgentCommands,
      mentionAgentLacksCommands,
      slashVerbs,
      slashMenuVisible,
      paletteItemCount,
      selectAgentCommand,
    ],
  );
}

export type ChatComposerCommandController = ReturnType<typeof useComposerCommandController>;

export type InputSelection = { start: number; end: number };

type ComposerInputState = {
  selection: InputSelection;
  height: number;
  revision: number;
  highlightedMentionIndex: number;
  dismissedMentionKey: string | null;
  highlightedSlashVerbIndex: number;
  dismissedSlashText: string | null;
};

/**
 * The composer state that changes with every keystroke. The chat surface
 * writes it; only the composer subscribes, so typing re-renders the composer
 * and nothing else.
 */
export function createComposerInput() {
  let state: ComposerInputState = {
    selection: { start: 0, end: 0 },
    height: COMPOSER_MIN_HEIGHT,
    revision: 0,
    highlightedMentionIndex: 0,
    dismissedMentionKey: null,
    highlightedSlashVerbIndex: 0,
    dismissedSlashText: null,
  };
  const listeners = new Set<() => void>();
  const setter =
    <K extends keyof ComposerInputState>(key: K) =>
    (action: SetStateAction<ComposerInputState[K]>) => {
      const value =
        typeof action === 'function'
          ? (action as (previous: ComposerInputState[K]) => ComposerInputState[K])(state[key])
          : action;
      if (Object.is(value, state[key])) return;
      state = { ...state, [key]: value };
      for (const listener of [...listeners]) listener();
    };
  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setInputSelection: setter('selection'),
    setComposerHeight: setter('height'),
    setComposerInputRevision: setter('revision'),
    setHighlightedMentionIndex: setter('highlightedMentionIndex'),
    setDismissedMentionKey: setter('dismissedMentionKey'),
    setHighlightedSlashVerbIndex: setter('highlightedSlashVerbIndex'),
    setDismissedSlashText: setter('dismissedSlashText'),
  };
}

export type ComposerInput = ReturnType<typeof createComposerInput>;

/** Subscribe to the draft text and keystroke state; call only inside the composer. */
export function useComposerInput(input: ComposerInput, draft: TextDraft<string>) {
  const state = useSyncExternalStore(input.subscribe, input.get, input.get);
  const text = useSyncExternalStore(draft.subscribe, () => draft.value, () => draft.value);
  return { ...state, inputText: text };
}

/** The few Room facts the composer reads, so a new message or presence tick
 * (a new RoomView object) does not re-render it. */
export type ComposerRoom = {
  name?: string;
  hasAgentMembers: boolean;
  canSend: boolean;
  repositoryResolution?: RoomView['repositoryResolution'];
  cornerLocked?: boolean;
};

export function useComposerRoom(room: RoomView | null): ComposerRoom | null {
  const name = room?.room.name;
  const hasAgentMembers = Boolean(room?.members.some((member) => member.identity.kind === 'agent'));
  const canSend = Boolean(room?.viewer.permissions.send);
  const repositoryResolution = room?.repositoryResolution;
  const cornerLocked = room?.cornerLocked;
  const present = Boolean(room);
  return useMemo(
    () => (present ? { name, hasAgentMembers, canSend, repositoryResolution, cornerLocked } : null),
    [present, name, hasAgentMembers, canSend, repositoryResolution, cornerLocked],
  );
}

/** A Room the `#` menu can offer. */
export type ChannelRoom = { id: string; name: string; repositoryName?: string };

/** The Workspace's non-DM Rooms for the `#` menu, kept as one reference while
 * only their latest messages change. */
export function useChannelRooms(chats: readonly ChatListItem[]): readonly ChannelRoom[] {
  const held = useRef<readonly ChannelRoom[]>([]);
  const next = chats
    .filter((item) => !item.directMessage)
    .map((item) => ({
      id: item.room.id,
      name: item.room.name,
      repositoryName: item.repositoryName,
    }));
  if (
    next.length !== held.current.length ||
    next.some((room, index) => {
      const previous = held.current[index]!;
      return (
        room.id !== previous.id ||
        room.name !== previous.name ||
        room.repositoryName !== previous.repositoryName
      );
    })
  ) {
    held.current = next;
  }
  return held.current;
}
