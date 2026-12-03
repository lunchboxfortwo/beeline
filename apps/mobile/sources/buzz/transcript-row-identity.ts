import { createContext, useCallback, useContext, useState, type SetStateAction } from 'react';

export const TranscriptRowIdentity = createContext<string | null>(null);

/** Reset local controls when a native cell is recycled. A late response for
 * the previous message must not open or overwrite the new message's control. */
export function useTranscriptRowState<T>(initial: T | (() => T)) {
  const id = useContext(TranscriptRowIdentity);
  const initialize = () => ({ id, value: initial instanceof Function ? initial() : initial });
  const [state, setState] = useState(initialize);
  let current = state;
  if (current.id !== id) {
    current = initialize();
    setState(current);
  }
  const update = useCallback((next: SetStateAction<T>) => setState(previous => {
    if (previous.id !== id) return previous;
    const value = next instanceof Function ? next(previous.value) : next;
    return Object.is(previous.value, value) ? previous : { id, value };
  }), [id]);
  return [current.value, update] as const;
}
