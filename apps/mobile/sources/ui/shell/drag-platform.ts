import { useEffect, useRef } from 'react';
import { AccessibilityInfo, Platform } from 'react-native';
import * as Haptics from 'expo-haptics';

/**
 * Platform parts of a list drag, kept out of screens: native screen readers hear an announcement
 * (the web reads a live region instead), a held touch gets one light tick, and the web page
 * takes keys and stops scrolling under a live touch drag.
 */
export function announceDragStep(line: string): void {
  if (Platform.OS !== 'web') AccessibilityInfo?.announceForAccessibility?.(line);
}

export function dragPickUpTick(): void {
  if (Platform.OS !== 'web') void Haptics.selectionAsync().catch(() => {});
}

type KeyListener = (event: KeyboardEvent) => void;

/** Document key listeners on the web; nothing on native. The latest handlers always run. */
export function useWebDocumentKeys(enabled: boolean, onKeyDown: KeyListener, onKeyUp: KeyListener): void {
  const handlers = useRef({ onKeyDown, onKeyUp });
  handlers.current = { onKeyDown, onKeyUp };
  useEffect(() => {
    if (Platform.OS !== 'web' || !enabled || typeof document === 'undefined') return;
    const down: KeyListener = (event) => handlers.current.onKeyDown(event);
    const up: KeyListener = (event) => handlers.current.onKeyUp(event);
    document.addEventListener('keydown', down);
    document.addEventListener('keyup', up);
    return () => {
      document.removeEventListener('keydown', down);
      document.removeEventListener('keyup', up);
    };
  }, [enabled]);
}

/** While a touch drag is live on the web, the browser must not start scrolling the page. */
export function useWebTouchScrollLock(active: boolean): void {
  useEffect(() => {
    if (Platform.OS !== 'web' || !active || typeof document === 'undefined') return;
    const hold = (event: TouchEvent) => event.preventDefault();
    document.addEventListener('touchmove', hold, { passive: false });
    return () => document.removeEventListener('touchmove', hold);
  }, [active]);
}
