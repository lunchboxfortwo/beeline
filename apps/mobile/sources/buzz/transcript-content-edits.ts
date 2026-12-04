import equal from 'fast-deep-equal';
import { useLayoutEffect, useMemo } from 'react';
import { draftRequestId, joinedTurnRowId } from './draft-settle';
import type { buildMessageIndexes } from '@/app/(app)/beeline/chat/chat-roster';
import type { RoomTranscriptStore } from './room-transcript-store';
import type { ChatDisplayMessage } from './room-view-presentation';

// Each list owns an order. Content edits can reuse that order and its index.
const positions = new WeakMap<ChatDisplayMessage[], Map<string, number>>();
function indexRows(rows: ChatDisplayMessage[]) {
  let index = positions.get(rows);
  if (!index) {
    index = new Map(rows.map((row, i) => [row.id, i]));
    positions.set(rows, index);
  }
  return { rows, index };
}

/** A live draft's active tool step patches the row it shows in place. */
export function useTranscriptContentEdits(
  store: RoomTranscriptStore,
  lists: ChatDisplayMessage[][],
  drafts: ChatDisplayMessage[],
  currentDrafts: ChatDisplayMessage[],
  indexes: ReturnType<typeof buildMessageIndexes>,
) {
  const { byId } = indexes;
  const orders = useMemo(() => [...new Set(lists)].map(indexRows), [lists]);
  useLayoutEffect(() => {
    const changed: ChatDisplayMessage[] = [];
    for (const [i, draft] of currentDrafts.entries()) {
      const request = draftRequestId(draft.id);
      if (!request || !draft.pubkey) continue;
      drafts[i] = draft;
      for (const id of [draft.id, joinedTurnRowId(draft.pubkey, request)]) {
        const previous = byId.get(id);
        if (!previous || equal(previous.activeTool, draft.activeTool)) continue;
        const row = { ...previous, activeTool: draft.activeTool };
        byId.set(id, row);
        for (const { rows, index } of orders) {
          const position = index.get(id);
          if (position !== undefined) rows[position] = row;
        }
        if (store.getState().rowsById.has(store.key(id))) changed.push(row);
      }
    }
    if (changed.length) store.publishEditedRows(changed);
  }, [store, orders, byId, drafts, currentDrafts]);
}
