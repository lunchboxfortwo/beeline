import { useRef } from 'react';

/** Retain a sheet after it first opens so native dismissal can finish. */
export function useOpenedSheet(visible: boolean): boolean {
  const opened = useRef(false);
  if (visible) opened.current = true;
  return opened.current;
}
