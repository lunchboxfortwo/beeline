import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import equal from 'fast-deep-equal';
import type { ChatListView, RoomView, RoomViewAgentTurn, RoomViewMessage, SurfaceCacheAddress } from '@beeline/buzz-client';
import { ROOM_VIEW_AGENT_LIMIT, ROOM_VIEW_MESSAGE_LIMIT, ROOM_VIEW_TOOL_ROW_LIMIT } from '@beeline/api-contract/phone';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { sharedChatLinkStore } from './chat-link-store';
import { IdentitySelection, identityScope, useIdentityRecords } from './identity-records';
import { purgeRoomCornerSummary } from './room-corner-store';
import { removeStoredRoomCornerSummary, restorePreparedMessageOutboxSync } from './room-corner-storage';
import { currentSurfaceStamp, nextSurfaceStamp } from './surface-clock';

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

type RoomRecords = {
  scope: string;
  roomId: string;
  messages: Map<string, RoomViewMessage>;
  incomplete: Set<string>;
  tailIds: string[];
  toolIds: string[];
  corner: boolean;
  latestId?: string;
  mentionsViewer?: true;
  latestKnownDeckId?: string;
  tailNeedsCoverage: boolean;
  turns: Map<string, { row: RoomViewAgentTurn; stamp: number }>;
  views: Map<string, Set<string>>;
  seenRows: WeakSet<RoomViewMessage>;
  listeners: Set<() => void>;
  revision: number;
};

const rooms = new Map<string, RoomRecords>();
const deckLatestByRoom = new Map<string, DeckLatestEntry>();
const coverageWatermarks = new Map<string, string>();
/** Rooms whose access ended; cleared by the next authoritative read. */
const purgedRooms = new Set<string>();
/** Advances when a Room is purged or re-read, so deferred work started before can tell. */
const roomEpochs = new Map<string, number>();
const surfaceListeners = new Set<(scope: string, roomId: string) => void>();
/** List delivery metadata contains an id, never another message body. */
export const indexedPreviewId = Symbol('indexed-preview-id');
export const roomStoreKey = (scope: string, roomId: string) => `${scope}\u0000${roomId}`;
const keyOf = roomStoreKey;
const readAt = new WeakMap<RoomViewMessage, number>();
const identityRows = new WeakMap<RoomViewMessage, { scope: string; version: number; row: RoomViewMessage }>();
let nextViewId = 0;

export function stampRoomMessageRows(rows: readonly RoomViewMessage[], stamp: number): void {
  for (const row of rows) readAt.set(row, Math.min(readAt.get(row) ?? stamp, stamp));
}

function notify(room: RoomRecords): void {
  room.revision++;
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
  room.views.clear();
  room.seenRows = new WeakSet();
  deckLatestByRoom.delete(key);
  if (!room.listeners.size) rooms.delete(key);
}

export function roomEpoch(key: string): number {
  return roomEpochs.get(key) ?? 0;
}

export function isRoomPurged(key: string): boolean {
  return purgedRooms.has(key);
}

export function advanceRoomEpoch(key: string): void {
  roomEpochs.set(key, roomEpoch(key) + 1);
}

/** An authoritative read admitted this Room again after a purge. */
export function readmitRoom(scope: string | null, roomId: string): void {
  if (scope) purgedRooms.delete(keyOf(scope, roomId));
}

/**
 * Access to one Room ended (401/403/404). The surface registry calls this when
 * it removes the Room's response: every copy the phone holds of the Room goes
 * at once — records, watermark, chat links, thread counts, unsent messages,
 * cached file bytes and image previews — and late writes stay fenced until an
 * authoritative read admits the Room again.
 */
export function purgeRoom(address: SurfaceCacheAddress): void {
  const roomId = /^\/room\/([^/]+)$/.exec(address.endpoint)?.[1];
  if (!roomId) return;
  const { relayOrigin, viewerPubkey } = address;
  const scope = identityScope(relayOrigin, viewerPubkey);
  const key = keyOf(scope, roomId);
  purgedRooms.add(key);
  advanceRoomEpoch(key);
  coverageWatermarks.delete(key);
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
  // File bytes and image previews load on demand; the store itself never needs them.
  void Promise.all([import('./artifact-byte-owner'), import('expo-image')])
    .then(([bytes, { Image }]) => { bytes.purgeArtifactBytes(); return Image.clearMemoryCache(); })
    .catch(() => undefined);
}

subscribeClientReset(() => {
  const previousRooms = [...rooms];
  deckLatestByRoom.clear();
  coverageWatermarks.clear();
  purgedRooms.clear();
  roomEpochs.clear();
  for (const [key, room] of previousRooms) clearRoomRecords(key, room);
  // Settings can leave the chat list mounted. A synchronous snapshot read
  // during notification must see every room cleared before the account changes.
  for (const [, room] of previousRooms) notify(room);
});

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

function prune(room: RoomRecords): void {
  const kept = new Set([...room.tailIds, ...room.toolIds, ...(room.latestId ? [room.latestId] : [])]);
  for (const ids of room.views.values()) for (const id of ids) kept.add(id);
  for (const id of room.messages.keys()) {
    if (kept.has(id)) continue;
    room.messages.delete(id);
    room.incomplete.delete(id);
  }
}

/** A Room read replaces only turns it could see; a newer live delta survives it. */
export function offerRoomTurns(scope: string | null, roomId: string, turns: readonly RoomViewAgentTurn[], stamp: number): void {
  if (!scope) return;
  const room = records(keyOf(scope, roomId));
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
    if (held?.row !== turn) changed = true;
    room.turns.set(turn.agentPubkey, { row: turn, stamp });
  }
  if (changed) notify(room);
}

export function writeRoomTurn(scope: string | null, roomId: string, turn: RoomViewAgentTurn): void {
  if (!scope || purgedRooms.has(keyOf(scope, roomId))) return;
  const room = records(keyOf(scope, roomId));
  const held = room.turns.get(turn.agentPubkey)?.row;
  if (held?.version !== undefined && turn.version !== undefined && held.version > turn.version) return;
  room.turns.set(turn.agentPubkey, { row: turn, stamp: nextSurfaceStamp() });
  notify(room);
}

export function roomTurns(scope: string | null, roomId: string): readonly RoomViewAgentTurn[] {
  const room = scope ? rooms.get(keyOf(scope, roomId)) : undefined;
  return [...(room?.turns.values() ?? [])].map(({ row }) => row)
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
  if (!scope || purgedRooms.has(keyOf(scope, roomId))) return false;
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
      prune(room);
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
    prune(room);
    notify(room);
  }
  return changed;
}

/** Update one loaded row; the server version and viewer state remain authoritative. */
export function writeRoomMessage(scope: string | null, roomId: string, message: RoomViewMessage, complete = true): void {
  if (!scope || purgedRooms.has(keyOf(scope, roomId))) return;
  if (!complete) {
    const key = keyOf(scope, roomId);
    const existing = rooms.get(key);
    if (existing?.messages.has(message.id) && !existing.incomplete.has(message.id)) return;
    writeDeckPreview(scope, roomId, message, false, nextSurfaceStamp());
    return;
  }
  const key = keyOf(scope, roomId);
  const room = records(key);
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
    prune(room);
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
  if (!held || message.createdAt > held.createdAt ||
    (message.createdAt === held.createdAt && message.id >= held.id)) {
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

  room.toolIds = [...new Set([...(view.toolRows?.map(row => row.id) ?? []),
    ...room.toolIds.filter(id => (readAt.get(room.messages.get(id)!) ?? 0) > stamp)])];
  room.toolIds = orderedRows(room, room.toolIds).slice(-ROOM_VIEW_TOOL_ROW_LIMIT).map(row => row.id);
  prune(room);
  offerRoomTurns(scope, view.room.id, view.latestAgentTurns, stamp);
  if (changed) notify(room);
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
      if (latest) {
        const room = records(keyOf(scope, item.room.id));
        const complete = latest.presentation !== undefined && (!room.incomplete.has(latest.id) ||
          latest.version !== undefined || latest.reference !== undefined || latest.requestId !== undefined);
        writeDeckPreview(scope, item.room.id, latest, complete, stamp, latest.mentionsViewer);
      }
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

function offer(key: string, viewKey: string, groups: readonly (readonly RoomViewMessage[])[]): boolean {
  const room = records(key);
  const previous = room.views.get(viewKey);
  const next = new Set<string>();
  let changed = false;
  for (const rows of groups) for (const row of rows) {
    next.add(row.id);
    if (room.seenRows.has(row) && room.messages.has(row.id)) continue;
    room.seenRows.add(row);
    if (accept(room, row, false)) changed = true;
  }
  room.views.set(viewKey, next);
  if (previous && [...previous].some((id) => !next.has(id))) prune(room);
  return changed;
}

function useRevision(key: string | undefined): number {
  const subscribe = useCallback((listener: () => void) => {
    if (!key) return () => undefined;
    const room = records(key);
    room.listeners.add(listener);
    return () => { room.listeners.delete(listener); prune(room); };
  }, [key]);
  return useSyncExternalStore(subscribe, () => key ? rooms.get(key)?.revision ?? 0 : 0);
}

export function useRoomTurnRecords(scope: string | null, roomId: string | undefined) {
  const key = scope && roomId ? keyOf(scope, roomId) : undefined;
  const revision = useRevision(key);
  return useMemo(() => roomTurns(scope, roomId ?? ''), [key, revision]);
}

function select(room: RoomRecords | undefined, rows: readonly RoomViewMessage[], scope: string | null, version: number) {
  if (!room) return rows;
  let changed = false;
  const selected = rows.map((row) => {
    const record = room.messages.get(row.id) ?? row;
    let result = record;
    if (scope) {
      const cached = identityRows.get(record);
      result = cached?.scope === scope && cached.version === version ? cached.row
        : new IdentitySelection(scope, readAt.get(record) ?? 0).message(record);
      if (cached?.scope !== scope || cached.version !== version)
        identityRows.set(record, { scope, version, row: result });
    }
    if (result !== row) changed = true;
    return result;
  });
  return changed ? selected : rows;
}

/** Windows keep their order; all mounted views select content from one id-keyed record. */
export function useRoomMessageRecords<const Groups extends readonly (readonly RoomViewMessage[])[]>(
  scope: string | null, roomId: string | undefined, groups: Groups,
): Groups {
  const [viewKey] = useState(() => `view:${++nextViewId}`);
  const held = useRef({ generation: clientResetGeneration(), scope, roomId,
    groups: [...groups] as readonly (readonly RoomViewMessage[])[], blocked: false });
  const generation = clientResetGeneration();
  if (generation !== held.current.generation)
    held.current = { generation, scope, roomId, groups: [...groups], blocked: true };
  else if (held.current.blocked && (scope !== held.current.scope || roomId !== held.current.roomId ||
    groups.length !== held.current.groups.length ||
    groups.some((rows, index) => rows !== held.current.groups[index])))
    held.current.blocked = false;
  const visible = held.current.blocked ? groups.map(() => []) : groups;
  const identityVersion = useIdentityRecords();
  const key = scope && roomId ? keyOf(scope, roomId) : undefined;
  const room = key ? rooms.get(key) : undefined;
  useRevision(key);
  // Rows enter the shared records after commit; until then a window shows its own rows.
  useLayoutEffect(() => { if (key && offer(key, viewKey, visible)) notify(rooms.get(key)!); });
  useLayoutEffect(() => {
    if (!key) return;
    return () => { const held = rooms.get(key); held?.views.delete(viewKey); if (held) prune(held); };
  }, [key, viewKey]);
  const selected = visible.map((rows) => select(room, rows, scope, identityVersion));
  const previous = useRef<readonly (readonly RoomViewMessage[])[]>([]);
  // A canonical edit can replace an input row without replacing that window.
  // Keep the selected window while its row references are unchanged, so typing
  // does not refold cards and recreate their neighbouring row context.
  const stable = selected.map((rows, index) => {
    const held = previous.current[index];
    return held && held.length === rows.length && rows.every((row, index) => row === held[index])
      ? held : rows;
  });
  if (stable.length !== previous.current.length || stable.some((rows, index) => rows !== previous.current[index]))
    previous.current = stable;
  return previous.current as unknown as Groups;
}

const MAX_WATERMARK_LENGTH = 512;
let activeScopeReader: (() => string | null) | null = null;

export function setActiveWatermarkScopeReader(reader: () => string | null): () => void {
  activeScopeReader = reader;
  return () => {
    if (activeScopeReader === reader) activeScopeReader = null;
  };
}

export function activeWatermarkScope(): string | null {
  return activeScopeReader?.() ?? null;
}

export function readRoomCoverageWatermark(scope: string | null, roomId: string): string | undefined {
  if (!scope || !roomId) return undefined;
  return coverageWatermarks.get(keyOf(scope, roomId));
}

export function recordRoomCoverageWatermark(scope: string | null, roomId: string, watermark: string | undefined): void {
  if (!scope || !roomId || typeof watermark !== 'string' || !watermark || watermark.length > MAX_WATERMARK_LENGTH) return;
  const key = keyOf(scope, roomId);
  if (!purgedRooms.has(key)) coverageWatermarks.set(key, watermark);
}

export function clearRoomCoverageWatermark(scope: string | null, roomId: string): void {
  if (scope && roomId) coverageWatermarks.delete(keyOf(scope, roomId));
}

type SubscribeReplayState = 'awaiting-replay' | 'awaiting-plain' | 'ambiguous';

export class SubscribeReplayTracker {
  private readonly states = new Map<string, SubscribeReplayState>();

  recordSent(roomId: string, sentWatermark: boolean): void {
    if (!roomId) return;
    if (this.states.has(roomId)) {
      // An earlier subscribe on this socket has not been admitted (skipped or still in flight),
      // so admissions for this room can no longer be matched unambiguously on this socket.
      this.states.set(roomId, 'ambiguous');
      return;
    }
    this.states.set(roomId, sentWatermark ? 'awaiting-replay' : 'awaiting-plain');
  }

  markGap(roomId: string): void {
    if (!roomId) return;
    if (this.states.has(roomId)) this.states.set(roomId, 'ambiguous');
  }

  consumeSubscribed(roomId: string, coverageWatermark: string | undefined): boolean {
    const state = this.states.get(roomId);
    if (state === 'awaiting-replay') {
      this.states.delete(roomId);
      return Boolean(coverageWatermark);
    }
    if (state === 'awaiting-plain') {
      this.states.delete(roomId);
      return false;
    }
    return false;
  }

  clear(): void {
    this.states.clear();
  }
}
