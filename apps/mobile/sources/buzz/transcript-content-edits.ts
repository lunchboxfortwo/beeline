import equal from 'fast-deep-equal';
import { useLayoutEffect, useMemo, type RefObject } from 'react';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { draftRequestId, joinedTurnRowId } from './draft-settle';
import { cornerProposalDecision } from './corner-proposal';
import type { buildMessageIndexes } from '@/app/(app)/beeline/chat/chat-roster';
import type { RoomPageEdits } from './room-message-pages';
import type { RoomTranscriptStore } from './room-transcript-store';
import { displayRoomMessage, type ChatDisplayMessage } from './room-view-presentation';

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

function shape({ text, mentionPubkeys, reactions, version, bookmarked, feedbackReported, ...rest }: RoomViewMessage) {
  return rest;
}

export function useTranscriptContentEdits(
  target: RefObject<RoomPageEdits | null>,
  store: RoomTranscriptStore,
  viewer: string,
  lists: ChatDisplayMessage[][],
  drafts: ChatDisplayMessage[],
  currentDrafts: ChatDisplayMessage[],
  indexes: ReturnType<typeof buildMessageIndexes>,
) {
  const { byId, preceding, answerSources, answers } = indexes;
  const orders = useMemo(() => [...new Set(lists)].map(indexRows), [lists]);
  useLayoutEffect(() => {
    const successors = new Map<string, string[]>();
    for (const [id, previous] of preceding) {
      const ids = successors.get(previous.id);
      if (ids) ids.push(id);
      else successors.set(previous.id, [id]);
    }

    target.current = changes => {
      const state = store.getState();
      const edits: (() => ChatDisplayMessage)[] = [];
      for (const [id, record] of changes) {
        const old = state.rawMessagesById.get(id);
        const visible = byId.get(id);
        const durable = indexRows(state.durableMessages);
        const sourceIndex = durable.index.get(id);
        if (!old || !visible || sourceIndex === undefined || old.presentation !== 'message' ||
            !equal(shape(old), shape(record)) || state.pendingById.has(id)) return;
        if (state.rowsById.get(store.key(id)) !== visible || visible.foldedIds || visible.pillRun) return;
        const original = durable.rows[sourceIndex]!;
        const projected = displayRoomMessage(record, viewer);
        const replacements = new Map<ChatDisplayMessage, ChatDisplayMessage>([[original, projected]]);
        const slots: { rows: ChatDisplayMessage[]; position: number; value: ChatDisplayMessage }[] = [];
        for (const { rows, index } of orders) {
          const position = index.get(id);
          if (position === undefined) return;
          const previous = rows[position]!;
          // Keep decorations owned by the fold and pending local actions.
          if (!replacements.has(previous)) replacements.set(previous, {
            ...previous,
            text: previous.deleted && !original.deleted ? previous.text : projected.text,
            reactions: previous.reactions === original.reactions ? projected.reactions : previous.reactions,
            mentionPubkeys: projected.mentionPubkeys,
            feedbackReported: projected.feedbackReported,
          });
          slots.push({ rows, position, value: replacements.get(previous)! });
        }
        const row = replacements.get(visible);
        if (!row) return;
        edits.push(() => {
          for (const slot of slots) slot.rows[slot.position] = slot.value;
          byId.set(row.id, row);
          if (row.relayId) byId.set(row.relayId, row);
          if (row.replyToId && answerSources.get(row.replyToId) === row.id) {
            const answer = answers.get(row.replyToId)!;
            const decision = cornerProposalDecision(row.text);
            if (decision !== answer.decision) answers.set(row.replyToId, { ...answer, decision });
          }
          const nextIds = successors.get(row.id);
          if (nextIds) for (const next of nextIds) preceding.set(next, projected);
          state.rawMessagesById.set(row.id, record);
          return row;
        });
      }
      return () => store.publishEditedRows(edits.map(apply => apply()));
    };
    return () => { target.current = null; };
  }, [target, store, viewer, orders, byId, preceding, answers, answerSources]);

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
