import equal from 'fast-deep-equal';
import { ROOM_VIEW_AGENT_LIMIT, type RoomViewAgentTurn } from '@beeline/api-contract/phone';
import { isRoomPurged, roomStoreKey } from './room-fence';
import { type RoomRecords, notify, records, rooms } from './room-records';
import { nextSurfaceStamp } from './surface-clock';

export const emptyTurns: readonly RoomViewAgentTurn[] = [];

function turnLifecycle({ createdAt: _eventTime, version: _sequence, ...lifecycle }: RoomViewAgentTurn) {
  return lifecycle;
}

function storeTurn(room: RoomRecords, turn: RoomViewAgentTurn, stamp: number): void {
  const previous = room.turns.get(turn.agentPubkey)?.row;
  // Only a working heartbeat may advance the event time and version without
  // changing the transcript. Compare every other DTO field, including future ones.
  if (
    previous?.status !== 'working' ||
    turn.status !== 'working' ||
    !equal(turnLifecycle(previous), turnLifecycle(turn))
  ) {
    room.turnLifecycleSnapshot = undefined;
  }
  room.turnSnapshot = undefined;
  room.turns.set(turn.agentPubkey, { row: turn, stamp });
}

export function replaceTurns(room: RoomRecords, turns: readonly RoomViewAgentTurn[], stamp: number): boolean {
  const seen = new Set(turns.map((turn) => turn.agentPubkey));
  let changed = false;
  for (const [id, held] of room.turns) {
    if (!seen.has(id) && held.stamp <= stamp) {
      room.turns.delete(id);
      room.turnSnapshot = undefined;
      room.turnLifecycleSnapshot = undefined;
      changed = true;
    }
  }
  for (const turn of turns) {
    const held = room.turns.get(turn.agentPubkey);
    if (held?.row.version !== undefined && turn.version !== undefined) {
      if (held.row.version > turn.version) continue;
    } else if (
      held &&
      (held.stamp > stamp ||
        (stamp === 0 &&
          held.row.requestId === turn.requestId &&
          held.row.generationId === turn.generationId &&
          held.row.status !== 'working' &&
          turn.status === 'working'))
    ) {
      continue;
    }
    if (held && equal(held.row, turn)) {
      held.stamp = Math.max(held.stamp, stamp);
    } else {
      storeTurn(room, turn, stamp);
      changed = true;
    }
  }
  return changed;
}

/** A Room read replaces only turns it could see; a newer live delta survives it. */
export function offerRoomTurns(
  scope: string | null,
  roomId: string,
  turns: readonly RoomViewAgentTurn[],
  stamp: number,
): void {
  if (!scope) return;
  const room = records(roomStoreKey(scope, roomId));
  if (replaceTurns(room, turns, stamp)) notify(room, false);
}

export function writeRoomTurn(scope: string | null, roomId: string, turn: RoomViewAgentTurn): void {
  if (!scope || isRoomPurged(roomStoreKey(scope, roomId))) return;
  const room = records(roomStoreKey(scope, roomId));
  const held = room.turns.get(turn.agentPubkey)?.row;
  if (held?.version !== undefined && turn.version !== undefined && held.version > turn.version) return;
  storeTurn(room, turn, nextSurfaceStamp());
  notify(room, false);
}

export function roomTurns(scope: string | null, roomId: string): readonly RoomViewAgentTurn[] {
  const room = scope ? rooms.get(roomStoreKey(scope, roomId)) : undefined;
  if (!room?.turns.size) return emptyTurns;
  return (room.turnSnapshot ??= [...room.turns.values()]
    .map(({ row }) => row)
    .sort((a, b) => b.createdAt - a.createdAt || a.agentPubkey.localeCompare(b.agentPubkey))
    .slice(0, ROOM_VIEW_AGENT_LIMIT));
}
