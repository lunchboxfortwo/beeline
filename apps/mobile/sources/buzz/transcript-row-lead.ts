import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from 'react';
import type { View } from 'react-native';

/**
 * Where each phone transcript row's text starts inside its cell, below any
 * date line and byline. FlashList reads it when the oldest row loses those
 * above its text as older rows land, so it can hold the text in place.
 */
const leadingOffsets = new Map<string, number>();

export function transcriptRowLeadingOffset(rowId: string) {
  return leadingOffsets.get(rowId);
}

export function forgetTranscriptRowLeadingOffset(rowId: string) {
  leadingOffsets.delete(rowId);
}

export const TranscriptRowCell = createContext<{ rowId: string; cell: RefObject<View | null> } | null>(null);

/** Ref for the view that holds a row's text; measured against its cell after each render. */
export function useTranscriptRowLeadingRef() {
  const row = useContext(TranscriptRowCell);
  const body = useRef<View>(null);
  useLayoutEffect(() => {
    const cell = row?.cell.current;
    if (!row || !cell || !body.current) return;
    body.current.measureLayout(cell, (_x, y) => { leadingOffsets.set(row.rowId, y); });
  });
  return body;
}
