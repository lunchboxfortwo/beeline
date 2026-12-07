import { createStore } from 'zustand/vanilla';
import type { RoomViewMessage } from '@beeline/api-contract/phone';
import { compareDisplayMessages, createRoomMessageProjector, displayRoomMessages, type ChatDisplayMessage } from './room-view-presentation';

export function displayOutboxMessages(records: readonly { row: RoomViewMessage; transcriptKey?: string }[], viewer: string) {
  return records.map(({ row, transcriptKey }) => {
    const message = displayRoomMessages([row], viewer)[0]!;
    return typeof transcriptKey === 'string' ? { ...message, transcriptKey } : message;
  });
}

type State = {
  presentationRevision: number;
  durableMessages: ChatDisplayMessage[];
  rawMessagesById: Map<string, RoomViewMessage>;
  pendingOutboxIds: readonly string[];
  pendingById: ReadonlyMap<string, ChatDisplayMessage>;
  orderedIds: readonly string[];
  rowsById: Map<string, ChatDisplayMessage>;
};

const empty = (): State => ({
  presentationRevision: 0, durableMessages: [], rawMessagesById: new Map(), pendingOutboxIds: [], pendingById: new Map(),
  orderedIds: [], rowsById: new Map(),
});

export function createRoomTranscriptStore(roomId?: string) {
  const store = createStore<State>(() => empty());
  const projector = createRoomMessageProjector();
  let active = true;
  const keys = new Map<string, string>();
  const key = (id: string) => keys.get(id) ?? id;

  function append(messages: readonly (ChatDisplayMessage & { transcriptKey?: string })[]) {
    if (!active || messages.length === 0) return;
    const { pendingById, rawMessagesById, rowsById, orderedIds } = store.getState();
    const pending = new Map(pendingById);
    let nextRows: Map<string, ChatDisplayMessage> | undefined;
    let nextIds: string[] | undefined;
    let tail = rowsById.get(orderedIds.at(-1) ?? '');
    for (const message of messages) {
      if (message.transcriptKey && !rowsById.has(message.id)) keys.set(message.id, message.transcriptKey);
      if (rawMessagesById.has(message.id)) continue;
      const row = { ...message, isNew: true, isPendingSend: true };
      pending.set(message.id, row);
      const rowKey = key(message.id);
      // An ordinary own send that sorts after the loaded tail can enter its
      // final list slot before the Room computes new bylines and projections.
      if (row.isUser && !(nextRows ?? rowsById).has(rowKey) && (!tail || compareDisplayMessages(tail, row) < 0)) {
        nextRows ??= new Map(rowsById);
        nextIds ??= [...orderedIds];
        nextRows.set(rowKey, row);
        nextIds.push(rowKey);
        tail = row;
      }
    }
    store.setState({
      pendingById: pending,
      pendingOutboxIds: [...pending.keys()],
      orderedIds: nextIds ?? orderedIds,
      rowsById: nextRows ?? rowsById,
    });
  }

  function remove(id: string) {
    const pending = new Map(store.getState().pendingById);
    if (pending.delete(id)) store.setState({ pendingById: pending, pendingOutboxIds: [...pending.keys()] });
  }

  function reconcile(from: string, to: string) {
    if (from === to) return;
    const state = store.getState();
    const message = state.pendingById.get(from);
    if (!message) return;
    keys.set(to, key(from));
    const pending = new Map(state.pendingById);
    pending.delete(from);
    if (!state.rawMessagesById.has(to) && !pending.has(to)) pending.set(to, { ...message, id: to });
    store.setState({ pendingById: pending, pendingOutboxIds: [...pending.keys()] });
  }

  function prepareMessages(pages: readonly (readonly RoomViewMessage[])[], viewerPubkey: string) {
    const rawMessagesById = new Map<string, RoomViewMessage>();
    for (const page of pages) for (const row of page) rawMessagesById.set(row.id, row);
    const durableMessages = viewerPubkey ? projector.project([...rawMessagesById.values()], viewerPubkey) : [];
    return { rawMessagesById, durableMessages };
  }

  function projectTranscriptRows(rows: readonly ChatDisplayMessage[], source?: ReturnType<typeof prepareMessages>) {
    const state = store.getState();
    if (!active) return;
    let changedRows: Map<string, ChatDisplayMessage> | undefined;
    let changedOrder: string[] | undefined;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const id = key(row.id);
      if (changedOrder) changedOrder.push(id);
      else if (state.orderedIds[i] !== id) changedOrder = [...state.orderedIds.slice(0, i), id];
      if (state.rowsById.get(id) !== row) {
        changedRows ??= new Map(state.rowsById);
        changedRows.set(id, row);
      }
    }
    const orderedIds = changedOrder ?? (rows.length < state.orderedIds.length
      ? state.orderedIds.slice(0, rows.length) : state.orderedIds);
    if (orderedIds !== state.orderedIds) {
      const retained = new Set(orderedIds);
      for (const id of state.orderedIds) {
        if (retained.has(id)) continue;
        changedRows ??= new Map(state.rowsById);
        changedRows.delete(id);
      }
    }
    const sourceChanged = source && state.rawMessagesById !== source.rawMessagesById;
    if (!changedRows && orderedIds === state.orderedIds && !sourceChanged) return;
    const confirmed = sourceChanged && state.pendingOutboxIds.filter(id => source.rawMessagesById.has(id));
    let pending = state.pendingById;
    if (confirmed && confirmed.length) {
      const remaining = new Map(pending);
      for (const id of confirmed) remaining.delete(id);
      pending = remaining;
    }
    store.setState({
      ...source,
      orderedIds,
      rowsById: changedRows ?? state.rowsById,
      pendingById: pending,
      pendingOutboxIds: pending === state.pendingById ? state.pendingOutboxIds : [...pending.keys()],
    });
  }

  function publishEditedRows(rows: readonly ChatDisplayMessage[]) {
    const state = store.getState();
    for (const row of rows) state.rowsById.set(key(row.id), row);
    store.setState({ presentationRevision: state.presentationRevision + 1 });
  }

  function clear() {
    keys.clear();
    projector.reset();
    store.setState(empty());
  }
  return {
    ...store, roomId, append, reconcile, remove, prepareMessages, publishEditedRows, projectTranscriptRows, clear, key,
    activate() { active = true; },
    dispose() {
      active = false;
      clear();
    },
  };
}

export type RoomTranscriptStore = ReturnType<typeof createRoomTranscriptStore>;
