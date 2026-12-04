import type { RoomViewAgentTurn, RoomViewMessage } from '@beeline/api-contract/phone';

export type DeckLatestEntry = {
  message: RoomViewMessage;
  mentionsViewer?: true;
  stamp: number;
};

/** What the Room list holds per Room: agent turns. Messages live in the Room query. */
export type RoomRecords = {
  scope: string;
  roomId: string;
  turns: Map<string, { row: RoomViewAgentTurn; stamp: number }>;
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
  deckLatestByRoom.delete(key);
  if (!room) return;
  room.turns.clear();
  room.turnSnapshot = undefined;
  room.turnLifecycleSnapshot = undefined;
  if (!room.listeners.size) rooms.delete(key);
}

export function records(key: string): RoomRecords {
  let room = rooms.get(key);
  if (!room) {
    const [scope, roomId] = key.split('\u0000');
    room = { scope: scope!, roomId: roomId!, turns: new Map(), listeners: new Set(), revision: 0 };
    rooms.set(key, room);
  }
  return room;
}

export function compareRows(a: RoomViewMessage, b: RoomViewMessage): number {
  return (a.createdAtMs ?? a.createdAt * 1_000) - (b.createdAtMs ?? b.createdAt * 1_000) || a.id.localeCompare(b.id);
}
