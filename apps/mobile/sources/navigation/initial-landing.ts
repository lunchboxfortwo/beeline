import { createContext } from 'react';

/**
 * A tapped push claims navigation before local account/launch-URL restoration
 * can redirect. Other startup consumers can wait for that destination to
 * commit. The saved deck is the ordinary initial route and never replaces itself.
 * Resolution is once per process; later taps and Back do not wait again.
 */

let resolved = false;
let suppressed = false;
let waiters: Array<(result: InitialLandingResult) => void> = [];

export type InitialLandingResult = 'committed';

/** Called after Expo Router reports the landing destination as committed. */
export function markInitialLandingResolved(): void {
  if (resolved) return;
  resolved = true;
  const pending = waiters;
  waiters = [];
  for (const wake of pending) wake('committed');
}

export function isInitialLandingResolved(): boolean {
  return resolved;
}

/**
 * A tapped push with a routable destination has claimed the navigation —
 * while the landing replace is still pending.
 * The app root must then not run its landing replace at all: it would
 * overwrite the notification navigation (the push opens its Room and is
 * thrown straight back to the deck).
 */
export function suppressInitialLandingNavigation(): void {
  suppressed = true;
  markInitialLandingResolved();
}

export function isInitialLandingNavigationSuppressed(): boolean {
  return suppressed;
}

/** Resolves on the committed route event; no elapsed-time inference. */
export function whenInitialLandingResolved(): Promise<InitialLandingResult> {
  if (resolved) return Promise.resolve('committed');
  return new Promise(resolve => waiters.push(resolve));
}

/** Test-only reset. */
export function resetInitialLandingForTests(): void {
  resolved = false;
  suppressed = false;
  waiters = [];
}

/** A layout notification, not a prerequisite for painting or routing. */
export const FirstContentDrawContext = createContext<() => void>(() => {});

/** Let the native layout draw before starting nonvisual work. */
export function afterFirstFrame(run: () => void): () => void {
  let secondFrame: number | undefined;
  const firstFrame = requestAnimationFrame(() => {
    secondFrame = requestAnimationFrame(run);
  });
  return () => {
    cancelAnimationFrame(firstFrame);
    if (secondFrame !== undefined) cancelAnimationFrame(secondFrame);
  };
}

// Older native binaries load fonts at runtime. Give that work a bounded head start.
const FONT_REVEAL_TIMEOUT_MS = 1500;

/** Reveal after the first draw and any bounded wait for native fonts. */
export function afterContentReady(run: () => void, fonts?: Promise<void>): () => void {
  if (!fonts) return afterFirstFrame(run);
  let cancelled = false;
  let drawn = false;
  let fontsSettled = false;
  const settleFonts = () => {
    if (cancelled || fontsSettled) return;
    fontsSettled = true;
    clearTimeout(timeout);
    if (drawn) run();
  };
  const timeout = setTimeout(settleFonts, FONT_REVEAL_TIMEOUT_MS);
  const cancelFrame = afterFirstFrame(() => {
    drawn = true;
    if (fontsSettled && !cancelled) run();
  });
  void fonts.then(settleFonts, settleFonts);
  return () => {
    cancelled = true;
    clearTimeout(timeout);
    cancelFrame();
  };
}
