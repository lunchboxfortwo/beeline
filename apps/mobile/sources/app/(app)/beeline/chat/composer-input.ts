import { useSyncExternalStore, type SetStateAction } from 'react';
import type { TextDraft } from '@/buzz/text-draft-store';
import { COMPOSER_MIN_HEIGHT } from './chat-surface-values';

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
