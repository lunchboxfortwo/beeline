import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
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

type RowCell = { setCell(node: View | null): void; setBody(node: View | null): void };
const TranscriptRowCell = createContext<RowCell | null>(null);
export const TranscriptRowCellProvider = TranscriptRowCell.Provider;

/**
 * One row cell's measurement. React attaches a cell's ref after its children's
 * layout effects run, so whichever of the cell and the text view arrives last
 * takes the measurement; both happen in the commit that FlashList corrects in.
 */
export function useTranscriptRowCell(rowId: string) {
  const cell = useMemo<RowCell>(() => {
    let cellNode: View | null = null;
    let bodyNode: View | null = null;
    const measure = () => {
      if (cellNode && bodyNode) bodyNode.measureLayout(cellNode, (_x, y) => { leadingOffsets.set(rowId, y); });
    };
    return {
      setCell(node) {
        cellNode = node;
        measure();
      },
      setBody(node) {
        bodyNode = node;
        measure();
      },
    };
  }, [rowId]);
  useEffect(() => () => { leadingOffsets.delete(rowId); }, [rowId]);
  return cell;
}

/**
 * Ref for the view that holds a row's text, measured against its cell whenever
 * what sits above it changes. A day caption added or removed above remounts it.
 */
export function useTranscriptRowLeadingRef(above: unknown) {
  const row = useContext(TranscriptRowCell);
  const body = useRef<View>(null);
  useLayoutEffect(() => {
    row?.setBody(body.current);
    return () => row?.setBody(null);
  }, [row, above]);
  return body;
}
