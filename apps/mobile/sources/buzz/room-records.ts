import type { RoomViewAgentTurn, RoomViewMessage } from '@beeline/api-contract/phone';

export type DeckLatestEntry = {
  message: RoomViewMessage;
  mentionsViewer?: true;
  stamp: number;
};

type MessagePage = {
  rows: readonly RoomViewMessage[];
  index: Map<string, number>;
  dirty: Set<number>;
  selected?: RoomViewMessage[];
  identityVersion?: number;
};

export type RoomRecords = {
  scope: string;
  roomId: string;
  messages: Map<string, RoomViewMessage>;
  incomplete: Set<string>;
  tailIds: string[];
  toolIds: string[];
  corner: boolean;
  evicted?: 'deck' | 'all';
  latestId?: string;
  mentionsViewer?: true;
  tailNeedsCoverage: boolean;
  turns: Map<string, { row: RoomViewAgentTurn; stamp: number }>;
  views: Map<string, MessagePage[]>;
  seenRows: WeakSet<RoomViewMessage>;
  listeners: Set<() => void>;
  revision: number;
  turnLifecycleSnapshot?: readonly RoomViewAgentTurn[];
  turnSnapshot?: readonly RoomViewAgentTurn[];
};

export const rooms = new Map<string, RoomRecords>();
export const deckLatestByRoom = new Map<string, DeckLatestEntry>();
export const surfaceListeners = new Set<(scope: string, roomId: string) => void>();
export function notify(room: Pick<RoomRecords, 'scope' | 'roomId' | 'listeners' | 'revision'>, messagesChanged = true): void {
  if (messagesChanged) room.revision++;
  for (const listener of [...room.listeners]) listener();
  for (const listener of surfaceListeners) listener(room.scope, room.roomId);
}

export function clearRoomRecords(key: string): void {
  const room = rooms.get(key);
  if (!room) return;
  room.messages.clear();
  room.incomplete.clear();
  room.tailIds = [];
  room.toolIds = [];
  room.latestId = undefined;
  room.mentionsViewer = undefined;
  room.tailNeedsCoverage = false;
  room.turns.clear();
  room.turnSnapshot = undefined;
  room.turnLifecycleSnapshot = undefined;
  room.views.clear();
  room.seenRows = new WeakSet();
  deckLatestByRoom.delete(key);
  if (!room.listeners.size) rooms.delete(key);
}

export function releaseEvictedRoom(key: string) {
  const room = rooms.get(key);
  if (!room?.evicted || room.listeners.size || room.views.size) return;
  if (room.evicted === 'all') {
    deckLatestByRoom.delete(key);
    rooms.delete(key);
    return;
  }
  room.messages.clear();
  room.incomplete.clear();
  room.tailIds = [];
  room.toolIds = [];
  room.latestId = undefined;
}

export function records(key: string): RoomRecords {
  let room = rooms.get(key);
  if (!room) {
    const [scope, roomId] = key.split('\u0000');
    room = {
      scope: scope!,
      roomId: roomId!,
      messages: new Map(),
      incomplete: new Set(),
      tailIds: [],
      toolIds: [],
      corner: false,
      tailNeedsCoverage: false,
      turns: new Map(),
      views: new Map(),
      seenRows: new WeakSet(),
      listeners: new Set(),
      revision: 0,
    };
    rooms.set(key, room);
  }
  return room;
}

export function prune(room: Pick<RoomRecords, 'messages' | 'tailIds' | 'toolIds' | 'latestId' | 'views' | 'incomplete'>, candidates: Iterable<string | undefined> = room.messages.keys()): void {
  const retained = new Set([...room.tailIds, ...room.toolIds, room.latestId]);
  const pages = [...room.views.values()].flat();
  for (const id of candidates) {
    if (!id || retained.has(id) || pages.some(page => page.index.has(id))) continue;
    room.messages.delete(id);
    room.incomplete.delete(id);
  }
}

export function compareRows(a: RoomViewMessage, b: RoomViewMessage): number {
  return (a.createdAtMs ?? a.createdAt * 1000) - (b.createdAtMs ?? b.createdAt * 1000) || a.id.localeCompare(b.id);
}

export function orderedRows(room: Pick<RoomRecords, 'messages'>, ids: readonly string[]): RoomViewMessage[] {
  return ids.map(id => room.messages.get(id)).filter((row): row is RoomViewMessage => !!row).sort(compareRows);
}

export function selectLatest(room: Pick<RoomRecords, 'messages' | 'tailIds' | 'latestId' | 'scope' | 'mentionsViewer'>, message: RoomViewMessage): void {
  message = room.messages.get(message.id) ?? message;
  if (message.deleted && room.latestId === message.id) {
    room.latestId = orderedRows(room, room.tailIds).filter(row => !row.deleted && ['message', 'system', 'card'].includes(row.presentation)).at(-1)?.id;
  }
  if (message.deleted || !['message', 'system', 'card'].includes(message.presentation)) return;
  const held = room.latestId ? room.messages.get(room.latestId) : undefined;
  if (!held || compareRows(message, held) >= 0) {
    room.latestId = message.id;
    room.mentionsViewer = message.mentionPubkeys?.includes((JSON.parse(room.scope) as string[])[1]!)
      ? true : 'mentionsViewer' in message && message.mentionsViewer === true ? true : undefined;
  }
}
