import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { sameElementRefs, useStable } from './use-stable';
import equal from 'fast-deep-equal';
import type { ChatListView, RoomView, RoomViewAgentTurn, RoomViewMessage } from '@beeline/api-contract/phone';
import type { SurfaceCacheAddress } from '@/buzz/surface-registry';
import { ROOM_VIEW_AGENT_LIMIT, ROOM_VIEW_MESSAGE_LIMIT, ROOM_VIEW_TOOL_ROW_LIMIT } from '@beeline/api-contract/phone';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { sharedChatLinkStore } from './chat-link-store';
import { IdentitySelection, identityScope, useIdentityRecords } from './identity-records';
import { purgeRoomCornerSummary } from './room-corner-store';
import { removeStoredRoomCornerSummary, restorePreparedMessageOutboxSync } from './room-corner-storage';
import { fenceRoom, isRoomPurged, purgeCutoff, readmitRoom, roomStoreKey } from './room-fence';
import { currentSurfaceStamp, nextSurfaceStamp } from './surface-clock';
export {
  activeWatermarkScope, advanceRoomEpoch, clearRoomCoverageWatermark, isRoomPurged, readmitRoom,
  readRoomCoverageWatermark, recordRoomCoverageWatermark, roomEpoch, roomStoreKey, setActiveWatermarkScopeReader,
} from './room-fence';

/**
 * The one scoped Room store. Every per-Room record is keyed by
 * (identity scope, Room id): message bodies, turns, the deck preview, the
 * coverage watermark, and the lifecycle fence that late writes check after a
 * Room is purged. `purgeRoom` clears this with every other cache that holds
 * the Room.
 */

type DeckLatestEntry = {
  message: RoomViewMessage;
  mentionsViewer?: true;
  stamp: number;
};

type MessagePage = {
  rows: readonly RoomViewMessage[];
  index: Map<string, number>;
  dirty: Set<number>;
  selected?: readonly RoomViewMessage[];
  identityVersion?: number;
};

type RoomRecords = {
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
  latestKnownDeckId?: string;
  tailNeedsCoverage: boolean;
  turns: Map<string, { row: RoomViewAgentTurn; stamp: number }>;
  views: Map<string, MessagePage[]>;
  seenRows: WeakSet<RoomViewMessage>;
  listeners: Set<() => void>;
  revision: number;
  turnSnapshot?: readonly RoomViewAgentTurn[];
};

const rooms = new Map<string, RoomRecords>();
const deckLatestByRoom = new Map<string, DeckLatestEntry>();
const surfaceListeners = new Set<(scope: string, roomId: string) => void>();
/** List delivery metadata contains an id, never another message body. */
export const indexedPreviewId = Symbol('indexed-preview-id');
const keyOf = roomStoreKey;
const readAt = new WeakMap<RoomViewMessage, number>();
const identityRows = new WeakMap<RoomViewMessage, { scope: string; version: number; row: RoomViewMessage }>();
let nextViewId = 0;

export function stampRoomMessageRows(rows: readonly RoomViewMessage[], stamp: number): void {
  for (const row of rows) readAt.set(row, Math.min(readAt.get(row) ?? stamp, stamp));
}

function notify(room: RoomRecords, messagesChanged = true): void {
  if (messagesChanged) room.revision++;
  for (const listener of [...room.listeners]) listener();
  for (const listener of surfaceListeners) listener(room.scope, room.roomId);
}

function clearRoomRecords(key: string, room: RoomRecords): void {
  room.messages.clear();
  room.incomplete.clear();
  room.tailIds = [];
  room.toolIds = [];
  room.latestId = undefined;
  room.mentionsViewer = undefined;
  room.latestKnownDeckId = undefined;
  room.tailNeedsCoverage = false;
  room.turns.clear();
  room.turnSnapshot = undefined;
  room.views.clear();
  room.seenRows = new WeakSet();
  deckLatestByRoom.delete(key);
  if (!room.listeners.size) rooms.delete(key);
}

/**
 * Access to one Room ended (401/403/404). The surface registry calls this when
 * it removes the Room's response: every copy the phone holds of the Room goes
 * at once — records, watermark, chat links, thread counts and unsent messages
 * (surface-storage adds file bytes and image previews) — and late writes stay fenced until an
 * authoritative read admits the Room again.
 */
export function purgeRoom(address: SurfaceCacheAddress): void {
  const roomId = /^\/room\/([^/]+)$/.exec(address.endpoint)?.[1];
  if (!roomId) return;
  const { relayOrigin, viewerPubkey } = address;
  const scope = identityScope(relayOrigin, viewerPubkey);
  const key = keyOf(scope, roomId);
  fenceRoom(key, nextSurfaceStamp());
  const room = rooms.get(key);
  const hadDeck = deckLatestByRoom.delete(key);
  if (room) {
    clearRoomRecords(key, room);
    notify(room);
  } else if (hadDeck) {
    for (const listener of surfaceListeners) listener(scope, roomId);
  }
  sharedChatLinkStore().clearRoom(roomId);
  purgeRoomCornerSummary(roomId);
  removeStoredRoomCornerSummary(relayOrigin, viewerPubkey, roomId);
  const outbox = restorePreparedMessageOutboxSync(relayOrigin, viewerPubkey);
  for (const record of outbox?.list(roomId) ?? []) void outbox!.remove(record.event.id).catch(() => undefined);
}

subscribeClientReset(() => {
  const previousRooms = [...rooms];
  deckLatestByRoom.clear();
  for (const [key, room] of previousRooms) clearRoomRecords(key, room);
  // Settings can leave the chat list mounted. A synchronous snapshot read
  // during notification must see every room cleared before the account changes.
  for (const [, room] of previousRooms) notify(room);
});

function releaseEvictedRoom(key: string, room: RoomRecords) {
  if (!room.evicted || room.listeners.size || room.views.size) return;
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

function records(key: string): RoomRecords {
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

function prune(room: RoomRecords, candidates: Iterable<string | undefined> = room.messages.keys()): void {
  const retained = new Set([...room.tailIds, ...room.toolIds, room.latestId]);
  const pages = [...room.views.values()].flat();
  for (const id of candidates) {
    if (!id || retained.has(id) || pages.some(page => page.index.has(id))) continue;
    room.messages.delete(id);
    room.incomplete.delete(id);
  }
}

/** A Room read replaces only turns it could see; a newer live delta survives it. */
export function offerRoomTurns(scope: string | null, roomId: string, turns: readonly RoomViewAgentTurn[], stamp: number): void {
  if (!scope) return;
  const room = records(keyOf(scope, roomId));
  if (replaceTurns(room, turns, stamp)) notify(room, false);
}

function replaceTurns(room: RoomRecords, turns: readonly RoomViewAgentTurn[], stamp: number): boolean {
  const seen = new Set(turns.map((turn) => turn.agentPubkey));
  let changed = false;
  for (const [id, held] of room.turns) {
    if (!seen.has(id) && held.stamp <= stamp) { room.turns.delete(id); changed = true; }
  }
  for (const turn of turns) {
    const held = room.turns.get(turn.agentPubkey);
    if (held?.row.version !== undefined && turn.version !== undefined) {
      if (held.row.version > turn.version) continue;
    } else if (held && (held.stamp > stamp || (stamp === 0 && held.row.requestId === turn.requestId &&
      held.row.generationId === turn.generationId && held.row.status !== 'working' && turn.status === 'working'))) continue;
    if (held && equal(held.row, turn)) {
      held.stamp = Math.max(held.stamp, stamp);
    } else {
      room.turns.set(turn.agentPubkey, { row: turn, stamp });
      changed = true;
    }
  }
  if (changed) room.turnSnapshot = undefined;
  return changed;
}

export function writeRoomTurn(scope: string | null, roomId: string, turn: RoomViewAgentTurn): void {
  if (!scope || isRoomPurged(keyOf(scope, roomId))) return;
  const room = records(keyOf(scope, roomId));
  const held = room.turns.get(turn.agentPubkey)?.row;
  if (held?.version !== undefined && turn.version !== undefined && held.version > turn.version) return;
  room.turns.set(turn.agentPubkey, { row: turn, stamp: nextSurfaceStamp() });
  room.turnSnapshot = undefined;
  notify(room, false);
}

const emptyTurns: readonly RoomViewAgentTurn[] = [];

export function roomTurns(scope: string | null, roomId: string): readonly RoomViewAgentTurn[] {
  const room = scope ? rooms.get(keyOf(scope, roomId)) : undefined;
  if (!room?.turns.size) return emptyTurns;
  return room.turnSnapshot ??= [...room.turns.values()].map(({ row }) => row)
    .sort((a, b) => b.createdAt - a.createdAt || a.agentPubkey.localeCompare(b.agentPubkey))
    .slice(0, ROOM_VIEW_AGENT_LIMIT);
}

function accept(
  room: RoomRecords, incoming: RoomViewMessage, shared: boolean, complete = true, listCopy = false,
): boolean {
  const held = room.messages.get(incoming.id);
  const upgrading = complete && room.incomplete.delete(incoming.id);
  if (held === incoming || (held && (held.version ?? 0) > (incoming.version ?? 0))) return false;
  if (shared) readAt.set(incoming, nextSurfaceStamp());
  else if (!readAt.has(incoming)) readAt.set(incoming, currentSurfaceStamp());
  if (held && !shared && !upgrading && (held.version ?? 0) === (incoming.version ?? 0) &&
    (readAt.get(held) ?? 0) > readAt.get(incoming)!) return false;
  const feedbackReported = Boolean(held?.feedbackReported || incoming.feedbackReported);
  // Only the chat list's latest-message copy leaves the reply preview out; keep
  // the one the Room read gave for the same original. Any other read is
  // authoritative, so a missing preview there clears it (the original was deleted).
  const replyPreview = listCopy && !incoming.replyPreview && held?.replyPreview && incoming.reply &&
    incoming.reply.eventId === held.reply?.eventId ? held.replyPreview : undefined;
  const next = feedbackReported === Boolean(incoming.feedbackReported) && !replyPreview
    ? incoming
    : {
      ...incoming,
      ...(feedbackReported ? { feedbackReported } : {}),
      ...(replyPreview ? { replyPreview } : {}),
    };
  // Identity selection can recreate an unchanged row when turn subscribers refresh.
  // Keep its record stable so the layout effect does not notify those subscribers again.
  if (held && equal(held, next)) return false;
  if (next !== incoming) readAt.set(next, readAt.get(incoming)!);
  room.messages.set(incoming.id, next);
  for (const pages of room.views.values()) for (const page of pages) {
    const index = page.index.get(incoming.id);
    if (index !== undefined) page.dirty.add(index);
  }
  return next !== held;
}

function viewerMentioned(scope: string, message: RoomViewMessage): true | undefined {
  const viewerPubkey = (JSON.parse(scope) as string[])[1]!;
  if (message.mentionPubkeys?.includes(viewerPubkey)) return true;
  if ('mentionsViewer' in message && message.mentionsViewer === true) return true;
  return undefined;
}

function isPreviewPresentation(message: RoomViewMessage): boolean {
  return !message.deleted && ['message', 'system', 'card'].includes(message.presentation);
}

function newestPreviewForRoom(key: string, room: RoomRecords | undefined): { message: RoomViewMessage; mentionsViewer?: true } | undefined {
  const deck = deckLatestByRoom.get(key);
  const roomLatest = room?.latestId ? room.messages.get(room.latestId) : undefined;
  if (deck && !deck.message.deleted && roomLatest && !roomLatest.deleted) {
    if (compareRows(roomLatest, deck.message) >= 0) {
      return {
        message: roomLatest,
        ...(room?.mentionsViewer || (deck.message.id === roomLatest.id && deck.mentionsViewer)
          ? { mentionsViewer: true as const }
          : {}),
      };
    }
    return { message: deck.message, ...(deck.mentionsViewer ? { mentionsViewer: true as const } : {}) };
  }
  if (roomLatest && !roomLatest.deleted) {
    return { message: roomLatest, ...(room?.mentionsViewer ? { mentionsViewer: true as const } : {}) };
  }
  if (deck && !deck.message.deleted) {
    return { message: deck.message, ...(deck.mentionsViewer ? { mentionsViewer: true as const } : {}) };
  }
  return undefined;
}

/** Whether the sidebar knows of a newer message that the room's transcript tail has not authoritatively covered. */
export function roomTailNeedsCoverage(scope: string | null, roomId: string): boolean {
  if (!scope) return false;
  const room = rooms.get(keyOf(scope, roomId));
  if (!room) return false;
  if (room.tailNeedsCoverage) return true;
  if (room.latestKnownDeckId && room.tailIds.at(-1) !== room.latestKnownDeckId) return true;
  return false;
}

/** Store a ChatListView latestMessage or sidebar-preview in the dedicated deck slot without overwriting cached tailIds. */
export function writeDeckPreview(
  scope: string | null,
  roomId: string,
  preview: RoomViewMessage | (Omit<RoomViewMessage, 'presentation'> & { presentation?: RoomViewMessage['presentation'] }),
  complete?: boolean,
  stamp = nextSurfaceStamp(),
  mentionsViewerOverride?: true,
): boolean {
  if (!scope || isRoomPurged(keyOf(scope, roomId))) return false;
  const key = keyOf(scope, roomId);
  const room = records(key);
  const message: RoomViewMessage = preview.presentation
    ? (preview as RoomViewMessage)
    : ({ ...preview, presentation: 'message' as const } as RoomViewMessage);
  const isComplete = complete ?? (
    preview.presentation !== undefined &&
    (!room.incomplete.has(message.id) ||
      message.version !== undefined ||
      message.reference !== undefined ||
      message.requestId !== undefined)
  );
  const held = room.messages.get(message.id);
  const currentDeck = deckLatestByRoom.get(key);
  const roomLatest = room.latestId ? room.messages.get(room.latestId) : undefined;
  const tailLast = room.tailIds.length ? room.messages.get(room.tailIds.at(-1)!) : undefined;
  let changed = false;

  if (message.deleted) {
    if (held) changed = accept(room, message, false, isComplete, true);
    if (currentDeck?.message.id === message.id) {
      const replacement = orderedRows(room, room.tailIds).filter(isPreviewPresentation).at(-1);
      if (replacement) {
        deckLatestByRoom.set(key, {
          message: replacement,
          mentionsViewer: viewerMentioned(room.scope, replacement),
          stamp,
        });
      } else {
        deckLatestByRoom.delete(key);
      }
      changed = true;
    }
    selectLatest(room, message);
    if (changed) {
      prune(room, [held?.id, roomLatest?.id]);
      notify(room);
    }
    return changed;
  }

  let effectiveMessage = message;
  if (held) {
    if (isComplete || room.incomplete.has(message.id)) {
      if (held !== message) stampRoomMessageRows([message], stamp);
      if (accept(room, message, false, isComplete, true)) changed = true;
      if (!isComplete) room.incomplete.add(message.id);
    }
    effectiveMessage = room.messages.get(message.id) ?? message;
  } else if (!isComplete) {
    room.incomplete.add(message.id);
  }

  const newest = currentDeck && roomLatest
    ? (compareRows(roomLatest, currentDeck.message) >= 0 ? roomLatest : currentDeck.message)
    : (roomLatest ?? currentDeck?.message);
  const newestStamp = currentDeck && newest === currentDeck.message
    ? currentDeck.stamp
    : (newest ? (readAt.get(newest) ?? 0) : 0);
  const indexedLatest = !newest || (newestStamp <= stamp && (stamp > 0 || compareRows(effectiveMessage, newest) >= 0));

  if (indexedLatest) {
    const mentionsViewer = mentionsViewerOverride ?? viewerMentioned(room.scope, effectiveMessage);
    const nextEntry: DeckLatestEntry = {
      message: effectiveMessage,
      ...(mentionsViewer ? { mentionsViewer } : {}),
      stamp,
    };
    if (!currentDeck || !equal(currentDeck.message, nextEntry.message) || currentDeck.mentionsViewer !== nextEntry.mentionsViewer) {
      changed = true;
    }
    deckLatestByRoom.set(key, nextEntry);
    room.latestKnownDeckId = effectiveMessage.id;
    const tailCovers =
      room.tailIds.at(-1) === effectiveMessage.id &&
      !room.incomplete.has(effectiveMessage.id) &&
      isComplete;
    const tailAhead = Boolean(tailLast && compareRows(tailLast, effectiveMessage) > 0);
    if (!tailCovers && !tailAhead) {
      room.tailNeedsCoverage = true;
    }
    if (held) {
      selectLatest(room, effectiveMessage);
      if (room.latestId === effectiveMessage.id && mentionsViewerOverride !== undefined) {
        room.mentionsViewer = mentionsViewerOverride;
      }
    }
  } else if (currentDeck?.message.id === effectiveMessage.id && !equal(currentDeck.message, effectiveMessage)) {
    deckLatestByRoom.set(key, { ...currentDeck, message: effectiveMessage });
    changed = true;
  }

  if (changed) {
    prune(room, [held?.id, roomLatest?.id]);
    notify(room);
  }
  return changed;
}

/** Update one loaded row; the server version and viewer state remain authoritative. */
export function writeRoomMessage(scope: string | null, roomId: string, message: RoomViewMessage): void {
  if (!scope || isRoomPurged(keyOf(scope, roomId))) return;
  const key = keyOf(scope, roomId);
  const room = records(key);
  const previousLatest = room.latestId;
  if (accept(room, message, true, true)) {
    const tool = room.corner && message.presentation === 'activity' && !message.durableFact &&
      message.activity?.some(item => item.kind === 'tool' || item.kind === 'output');
    const ids = tool ? room.toolIds : room.tailIds;
    if (!ids.includes(message.id)) ids.push(message.id);
    const bounded = orderedRows(room, ids).slice(-(tool ? ROOM_VIEW_TOOL_ROW_LIMIT : ROOM_VIEW_MESSAGE_LIMIT)).map(row => row.id);
    if (tool) room.toolIds = bounded;
    else room.tailIds = bounded;
    selectLatest(room, message);
    const stored = room.messages.get(message.id) ?? message;
    const currentDeck = deckLatestByRoom.get(key);
    if (stored.deleted) {
      if (currentDeck?.message.id === stored.id) {
        const replacement = orderedRows(room, room.tailIds).filter(isPreviewPresentation).at(-1);
        if (replacement) {
          deckLatestByRoom.set(key, {
            message: replacement,
            mentionsViewer: viewerMentioned(room.scope, replacement),
            stamp: readAt.get(stored) ?? nextSurfaceStamp(),
          });
        } else {
          deckLatestByRoom.delete(key);
        }
      }
    } else if (isPreviewPresentation(stored) && (!currentDeck || compareRows(stored, currentDeck.message) >= 0)) {
      deckLatestByRoom.set(key, {
        message: stored,
        mentionsViewer: viewerMentioned(room.scope, stored),
        stamp: readAt.get(stored) ?? nextSurfaceStamp(),
      });
    }
    prune(room, [...ids, previousLatest]);
    notify(room);
  }
}

function compareRows(a: RoomViewMessage, b: RoomViewMessage): number {
  return (a.createdAtMs ?? a.createdAt * 1000) - (b.createdAtMs ?? b.createdAt * 1000) || a.id.localeCompare(b.id);
}

function orderedRows(room: RoomRecords, ids: readonly string[]): RoomViewMessage[] {
  return ids.map(id => room.messages.get(id)).filter((row): row is RoomViewMessage => !!row).sort(compareRows);
}

function selectLatest(room: RoomRecords, message: RoomViewMessage): void {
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

/** Windows hold membership; message bodies and turns live here, including
 * arrivals when no full Room response or transcript is resident. */
export function offerRoomView(
  scope: string | null,
  view: RoomView,
  stamp: number,
  options?: { readonly authoritative?: boolean },
): void {
  if (!scope) return;
  const key = keyOf(scope, view.room.id);
  const room = records(key);
  const authoritative = stamp > 0 && options?.authoritative !== false;
  const oldMembership = [...room.tailIds, ...room.toolIds, room.latestId];
  room.evicted = undefined;
  room.corner = Boolean(view.parent?.id ?? view.room.parentId);
  stampRoomMessageRows([...view.messages, ...(view.toolRows ?? [])]
    .filter(row => room.messages.get(row.id) !== row), stamp);
  let changed = false;
  for (const message of [...view.messages, ...(view.toolRows ?? [])]) {
    if (accept(room, message, false)) changed = true;
    selectLatest(room, message);
  }
  const newest = view.messages.at(-1)?.createdAt ?? 0;
  const later = orderedRows(room, room.tailIds).filter(row => row.createdAt >= newest || (readAt.get(row) ?? 0) > stamp);
  const ids = [...new Map([...view.messages, ...later].map(row => [row.id, row])).values()]
    .sort(compareRows).slice(-ROOM_VIEW_MESSAGE_LIMIT).map(row => row.id);
  changed ||= ids.length !== room.tailIds.length || ids.some((id, index) => id !== room.tailIds[index]);
  room.tailIds = ids;

  const deck = deckLatestByRoom.get(key);
  if (authoritative) {
    const coversDeck = !deck || room.tailIds.includes(deck.message.id) || stamp >= deck.stamp;
    if (coversDeck) {
      room.tailNeedsCoverage = false;
      const authoritativeLatest = orderedRows(room, room.tailIds).filter(isPreviewPresentation).at(-1);
      if (authoritativeLatest) {
        if (!deck || room.tailIds.includes(deck.message.id) || stamp >= deck.stamp) {
          const nextDeck: DeckLatestEntry = {
            message: authoritativeLatest,
            mentionsViewer: viewerMentioned(room.scope, authoritativeLatest),
            stamp,
          };
          if (!deck || !equal(deck.message, nextDeck.message)) changed = true;
          deckLatestByRoom.set(key, nextDeck);
          room.latestKnownDeckId = authoritativeLatest.id;
        }
      } else if (deck && stamp >= deck.stamp) {
        deckLatestByRoom.delete(key);
        room.latestKnownDeckId = undefined;
        changed = true;
      }
    }
  } else if (room.latestKnownDeckId && room.tailIds.at(-1) !== room.latestKnownDeckId) {
    room.tailNeedsCoverage = true;
  }

  const toolIds = [...new Set([...(view.toolRows?.map(row => row.id) ?? []),
    ...room.toolIds.filter(id => (readAt.get(room.messages.get(id)!) ?? 0) > stamp)])];
  const boundedTools = orderedRows(room, toolIds).slice(-ROOM_VIEW_TOOL_ROW_LIMIT).map(row => row.id);
  if (!sameElementRefs(room.toolIds, boundedTools)) changed = true;
  room.toolIds = boundedTools;
  prune(room, [...oldMembership, ...view.messages.map(row => row.id), ...toolIds]);
  if (replaceTurns(room, view.latestAgentTurns, stamp) || changed) notify(room, changed);
}

export function selectRoomViewRecords(
  scope: string | null,
  view: RoomView,
  options?: { readonly includeDeckPreview?: boolean },
): RoomView {
  if (!scope) return view;
  const key = keyOf(scope, view.room.id);
  const room = rooms.get(key);
  const deck = options?.includeDeckPreview === false ? undefined : deckLatestByRoom.get(key);
  if (!room && !deck) return view;
  const baseIds = room ? [...new Set([...room.tailIds, ...(room.latestId ? [room.latestId] : [])])] : [];
  const rows = room ? orderedRows(room, baseIds) : [];
  if (
    deck &&
    isPreviewPresentation(deck.message) &&
    !rows.some(row => row.id === deck.message.id) &&
    (rows.length === 0 || compareRows(deck.message, rows.at(-1)!) >= 0)
  ) {
    rows.push(deck.message);
  }
  const turns = roomTurns(scope, view.room.id);
  let messages = rows
    .filter(row => row.presentation !== 'activity' || row.durableFact ||
      !turns.some(turn => turn.agentPubkey === row.author.pubkey && (turn.status !== 'working' || row.createdAt < turn.createdAt)))
    .sort(compareRows);
  const pinnedLatestId = deck && isPreviewPresentation(deck.message) ? deck.message.id : room?.latestId;
  if (messages.length > ROOM_VIEW_MESSAGE_LIMIT) {
    const latest = messages.find(row => row.id === pinnedLatestId);
    messages = latest ? [...messages.filter(row => row !== latest).slice(-(ROOM_VIEW_MESSAGE_LIMIT - 1)), latest].sort(compareRows)
      : messages.slice(-ROOM_VIEW_MESSAGE_LIMIT);
  }
  return { ...view, messages, latestAgentTurns: turns,
    ...(room?.corner ? { toolRows: orderedRows(room, room.toolIds) } : {}),
    ...(view.pendingAgentCommands ? { pendingAgentCommands: view.pendingAgentCommands.filter(command =>
      !turns.some(turn => turn.status !== 'working' && turn.requestId === command.requestId && turn.agentPubkey === command.agentPubkey)) } : {}) };
}

/** The registry keeps response metadata and membership only. Both deck and
 * transcript select the same id-keyed records, also when a covering read is held. */
export const roomSurfaceRecords = {
  snapshot(address: SurfaceCacheAddress, value: unknown): unknown {
    const scope = identityScope(address.relayOrigin, address.viewerPubkey);
    // Select records here, never through stored object-literal getters: Metro
    // lowers spreads to Object.assign, which evaluates those getters once.
    if (address.endpoint === '/workspace/:id/chats') {
      const view = value as ChatListView;
      return { ...view, chats: view.chats.map(item => {
        const key = keyOf(scope, item.room.id);
        const room = rooms.get(key);
        const preview = newestPreviewForRoom(key, room);
        return { ...item,
          latestMessage: preview ? { ...preview.message, ...(preview.mentionsViewer ? { mentionsViewer: true as const } : {}) } : undefined,
          latestAgentTurns: roomTurns(scope, item.room.id),
        };
      }) };
    }
    return /^\/room\/[^/]+$/.test(address.endpoint) && value && typeof value === 'object' && 'room' in value && 'viewer' in value
      ? selectRoomViewRecords(scope, value as RoomView) : value;
  },
  subscribe(listener: (scope: string, roomId: string) => void) {
    surfaceListeners.add(listener);
    return () => { surfaceListeners.delete(listener); };
  },
  evict(address: SurfaceCacheAddress, retained: Iterable<readonly [SurfaceCacheAddress, unknown]>) {
    const roomId = /^\/room\/([^/]+)$/.exec(address.endpoint)?.[1];
    if (!roomId) return;
    const key = keyOf(identityScope(address.relayOrigin, address.viewerPubkey), roomId);
    const room = rooms.get(key);
    if (!room) return;
    let deckOwnsRoom = false;
    for (const [held, metadata] of retained) {
      if (held.relayOrigin !== address.relayOrigin || held.viewerPubkey !== address.viewerPubkey) continue;
      if (held.endpoint === address.endpoint) return;
      if (held.endpoint === '/workspace/:id/chats' && (metadata as ChatListView).chats.some(chat => chat.room.id === roomId)) {
        deckOwnsRoom = true;
      }
    }
    room.evicted = deckOwnsRoom ? 'deck' : 'all';
    releaseEvictedRoom(key, room);
  },
  purge: purgeRoom,
  matches(address: SurfaceCacheAddress, scope: string, roomId: string) {
    return identityScope(address.relayOrigin, address.viewerPubkey) === scope &&
      (address.endpoint === `/room/${roomId}` || address.endpoint === '/workspace/:id/chats');
  },
  store(
    address: SurfaceCacheAddress,
    value: unknown,
    stamp: number,
    options?: { readonly metadataOnly?: boolean; readonly authoritative?: boolean },
  ): unknown {
    const scope = identityScope(address.relayOrigin, address.viewerPubkey);
    if (/^\/room\/[^/]+$/.test(address.endpoint)) {
      if (!value || typeof value !== 'object' || !('room' in value) || !('viewer' in value)) return value;
      const view = value as RoomView;
      if (!options?.metadataOnly) {
        offerRoomView(scope, view, stamp, { authoritative: options?.authoritative ?? (stamp > 0) });
      }
      const { messages, toolRows, latestAgentTurns: _turns, ...metadata } = view;
      // Keep response metadata only; snapshot selects the shared rows/turns.
      return { ...metadata, messages: [], latestAgentTurns: [] };
    }
    if (address.endpoint !== '/workspace/:id/chats') return value;
    const view = value as ChatListView;
    return { ...view, chats: view.chats.map(item => {
      const latest = item.latestMessage;
      // The list read shows the viewer is a member again.
      if (stamp > 0) readmitRoom(scope, item.room.id, stamp);
      if (latest) writeDeckPreview(scope, item.room.id, latest, undefined, stamp, latest.mentionsViewer);
      if (item.latestAgentTurns) offerRoomTurns(scope, item.room.id, item.latestAgentTurns, stamp);
      const { latestMessage: _latest, latestAgentTurns: _turns, ...metadata } = item;
      return { ...metadata, [indexedPreviewId]: latest?.id };
    }) };
  },
};

export function roomMessageRecord(scope: string | null, roomId: string, id: string): RoomViewMessage | undefined {
  if (!scope) return undefined;
  const key = keyOf(scope, roomId);
  const held = rooms.get(key)?.messages.get(id);
  if (held) return held;
  const deck = deckLatestByRoom.get(key);
  return deck?.message.id === id ? deck.message : undefined;
}

function offer(key: string, viewKey: string, groups: readonly (readonly RoomViewMessage[])[], version: number): boolean {
  const room = records(key);
  const previous = room.views.get(viewKey) ?? [];
  let changed = false;
  const pages = groups.map(rows => {
    const existing = previous.find(page => page.rows === rows);
    if (existing) return existing;
    const index = new Map<string, number>();
    rows.forEach((row, position) => {
      index.set(row.id, position);
      if (room.seenRows.has(row) && room.messages.has(row.id)) return;
      room.seenRows.add(row);
      if (accept(room, row, false)) changed = true;
    });
    return { rows, index, dirty: new Set<number>() };
  });
  room.views.set(viewKey, pages);
  for (const page of pages) if (!previous.includes(page)) selectPage(room, viewKey, page.rows, version);
  for (const page of previous) if (!pages.includes(page)) prune(room, page.index.keys());
  return changed;
}

/** Rows not read before `cutoff`; the same array when none were. Local rows carry no read stamp. */
function readAfter(rows: readonly RoomViewMessage[], cutoff: number): readonly RoomViewMessage[] {
  const kept = rows.filter(row => (readAt.get(row) ?? Infinity) > cutoff);
  return kept.length === rows.length ? rows : kept;
}

function useRoomSubscription(key: string | undefined) {
  return useCallback((listener: () => void) => {
    if (!key) return () => undefined;
    const room = records(key);
    room.listeners.add(listener);
    return () => { room.listeners.delete(listener); releaseEvictedRoom(key, room); };
  }, [key]);
}

export function useRoomTurnRecords(scope: string | null, roomId: string | undefined) {
  const key = scope && roomId ? keyOf(scope, roomId) : undefined;
  return useSyncExternalStore(useRoomSubscription(key), () => roomTurns(scope, roomId ?? ''));
}

function selectPage(room: RoomRecords | undefined, viewKey: string, rows: readonly RoomViewMessage[], version: number) {
  if (!room) return rows;
  const selectRow = (row: RoomViewMessage) => {
    const record = room.messages.get(row.id) ?? row;
    const cached = identityRows.get(record);
    if (cached?.scope === room.scope && cached.version === version) return cached.row;
    const result = new IdentitySelection(room.scope, readAt.get(record) ?? 0).message(record);
    identityRows.set(record, { scope: room.scope, version, row: result });
    return result;
  };
  const page = room.views.get(viewKey)?.find(page => page.rows === rows);
  if (!page) return rows.map(selectRow);
  if (!page.selected || page.identityVersion !== version) {
    page.selected = rows.map(selectRow);
    page.identityVersion = version;
  } else if (page.dirty.size) {
    const next = page.selected.slice();
    for (const index of page.dirty) next[index] = selectRow(rows[index]!);
    page.selected = next;
  }
  page.dirty.clear();
  return page.selected;
}

/** Windows keep their order; all mounted views select content from one id-keyed record. */
export function useRoomMessageRecords<const Groups extends readonly (readonly RoomViewMessage[])[]>(
  scope: string | null, roomId: string | undefined, groups: Groups,
): Groups {
  const [viewKey] = useState(() => `view:${++nextViewId}`);
  const key = scope && roomId ? keyOf(scope, roomId) : undefined;
  const revision = useSyncExternalStore(useRoomSubscription(key), () => key ? rooms.get(key)?.revision ?? 0 : 0);
  groups = useStable(groups, sameElementRefs);
  // An account reset retires the rows a window already holds: they stay
  // hidden until the window is given new rows.
  const generation = clientResetGeneration();
  const held = useRef({ generation, scope, roomId,
    groups: [...groups] as readonly (readonly RoomViewMessage[])[], blocked: false });
  if (generation !== held.current.generation)
    held.current = { generation, scope, roomId, groups: [...groups], blocked: true };
  else if (held.current.blocked && (scope !== held.current.scope || roomId !== held.current.roomId ||
    groups.length !== held.current.groups.length ||
    groups.some((rows, index) => rows !== held.current.groups[index])))
    held.current.blocked = false;
  // A purged Room shows nothing until a newer read admits it again; after
  // that, rows read before the purge (an old page, a late reply) stay out.
  const fenced = held.current.blocked || (key !== undefined && isRoomPurged(key));
  const cutoff = key ? purgeCutoff(key) : 0;
  const visible = useMemo(() => fenced ? groups.map(() => []) : cutoff ? groups.map(rows => readAfter(rows, cutoff)) : groups, [groups, fenced, cutoff]);
  const identityVersion = useIdentityRecords();
  const room = key ? rooms.get(key) : undefined;
  // Rows enter the shared records after commit; until then a window shows its own rows.
  useLayoutEffect(() => { if (key && offer(key, viewKey, visible, identityVersion)) notify(rooms.get(key)!); }, [key, viewKey, visible, identityVersion]);
  useLayoutEffect(() => {
    if (!key) return;
    return () => {
      const room = rooms.get(key);
      if (!room) return;
      room.views.delete(viewKey);
      prune(room);
      releaseEvictedRoom(key, room);
    };
  }, [key, viewKey]);
  const selected = useMemo(() => visible.map(rows => selectPage(room, viewKey, rows, identityVersion)),
    [visible, room, viewKey, identityVersion, revision]);
  return useStable(selected, sameElementRefs) as unknown as Groups;
}
