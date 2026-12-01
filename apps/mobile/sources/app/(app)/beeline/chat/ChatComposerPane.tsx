import React, { useCallback, useLayoutEffect } from 'react';
import { useKeyboardState } from 'react-native-keyboard-controller';
import { useScrollFollowOnLayoutChange } from '@/buzz/room-scroll-follow';
import type { TextDraft } from '@/buzz/text-draft-store';
import type { TranscriptScrollController } from '@/buzz/transcript-scroll-controller';
import type { ChatDisplayMessage } from '@/buzz/room-view-presentation';
import { ChatSurfaceComposer } from './ChatSurfaceComposer';
import { useComposerInput, type ComposerInput } from './composer-input';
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
