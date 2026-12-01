import React, { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type SetStateAction } from 'react';
import type { ChatListItem, RoomView } from '@beeline/api-contract/phone';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useScrollFollowOnLayoutChange } from '@/buzz/room-scroll-follow';
import type { TextDraft } from '@/buzz/text-draft-store';
import type { TranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { ChatSurfaceComposer } from './ChatSurfaceComposer';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';
import { useComposerMenus } from './useChatComposerSuggestions';
import { useChatComposerCommandController } from './useChatComposerCommandController';

type ComposerProps = React.ComponentProps<typeof ChatSurfaceComposer>;
type FromInput =
  | 'commandController' | 'inputText' | 'composerInputRevision' | 'composerHeight'
  | 'highlightedMentionIndex' | 'highlightedSlashVerbIndex' | 'selectHighlightedPaletteItem'
  | 'mentionMenuVisible' | 'mentionSuggestions' | 'channelMenuVisible' | 'channelSuggestions'
  | 'activeChannel' | 'suggestionCount' | 'mentionMenuKey' | 'channelMenuKey';
type MenuInputs = Omit<Parameters<typeof useComposerMenus>[0], 'inputText' | 'inputSelection' | 'dismissedMentionKey'>;
type CommandInputs = Omit<Parameters<typeof useChatComposerCommandController>[0], 'inputText' | 'dismissedSlashText'>;

type Props = Omit<ComposerProps, FromInput> & MenuInputs & CommandInputs & {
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
  composerInput, composerDraft, webScroll, ...props
}: Props) {
  const input = useComposerInput(composerInput, composerDraft);
  const menus = useComposerMenus({
    ...props, inputText: input.inputText, inputSelection: input.selection, dismissedMentionKey: input.dismissedMentionKey,
  });
  const commandController = useChatComposerCommandController({
    ...props, inputText: input.inputText, dismissedSlashText: input.dismissedSlashText,
  });
  const { mentionAgentCommands, slashVerbs, selectAgentCommand } = commandController;
  const { runSlashVerb, handleSend } = props;
  const highlighted = input.highlightedSlashVerbIndex;
  /** Select whatever the highlight points at across commands-then-verbs. */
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
    // No match at all: Enter/the send button passes the text through as an
    // ordinary message instead of dying as a dead end. The daemon visibly
    // marks such text on the other side.
    void handleSend();
  }, [handleSend, highlighted, mentionAgentCommands, runSlashVerb, selectAgentCommand, slashVerbs]);
  return (
    <>
      {webScroll ? <WebComposerFollow composerHeight={input.height} turnVisible={Boolean(props.composerAck)} scroll={webScroll} /> : null}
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

function WebComposerFollow({ composerHeight, turnVisible, scroll }: {
  composerHeight: number;
  turnVisible: boolean;
  scroll: TranscriptScrollController<ChatDisplayMessage>;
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
  const setter = <K extends keyof ComposerInputState>(key: K) =>
    (action: SetStateAction<ComposerInputState[K]>) => {
      const value = typeof action === 'function'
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
      return () => { listeners.delete(listener); };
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
  const hasAgentMembers = Boolean(room?.members.some(member => member.identity.kind === 'agent'));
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
  const next = chats.filter(item => !item.directMessage)
    .map(item => ({ id: item.room.id, name: item.room.name, repositoryName: item.repositoryName }));
  if (next.length !== held.current.length || next.some((room, index) => {
    const previous = held.current[index]!;
    return room.id !== previous.id || room.name !== previous.name || room.repositoryName !== previous.repositoryName;
  })) held.current = next;
  return held.current;
}
