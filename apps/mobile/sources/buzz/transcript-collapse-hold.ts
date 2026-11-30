import { createContext } from 'react';

/**
 * Called by a transcript row just before the reader collapses part of it,
 * with the height the collapse removes. The phone transcript keeps its scroll
 * offset instead of letting the shorter content clamp it, so what sits above
 * the collapsed part stays put. Null outside the phone transcript.
 */
export const TranscriptCollapseHold = createContext<((removedHeight: number) => void) | null>(null);
