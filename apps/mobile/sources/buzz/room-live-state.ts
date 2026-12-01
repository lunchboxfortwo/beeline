import {
  isRoomView,
  type RoomView,
  type RoomViewAgentTurn,
  type RoomViewMessage,
  type SurfaceCacheAddress,
} from '@beeline/buzz-client';
import { ROOM_VIEW_AGENT_LIMIT, ROOM_VIEW_MESSAGE_LIMIT } from '@beeline/api-contract/phone';
import { clientResetGeneration, subscribeClientReset } from '@/sync/client-reset';
import { subscribePhoneLiveEvents } from '@/sync/transport/phone-live-events';
import { mergeAgentPresence, mergeAgentPresenceBatch, type RoomAgentPresence } from './agent-presence';
import { sharedChatLinkStore } from './chat-link-store';
import { identityScope } from './identity-records';
import {
  offerRoomTurns,
  selectRoomViewRecords,
  writeDeckPreview,
  writeRoomMessage,
  writeRoomTurn,
} from './room-message-records';
import { nextSurfaceStamp } from './surface-clock';
import type { SurfaceRegistry } from './surface-registry';

type Viewer = { relayUrl: string; viewerPubkey: string };
type Cache = Pick<SurfaceRegistry, 'peek' | 'publish' | 'persist'> &
  Partial<Pick<SurfaceRegistry, 'readDurable' | 'isRemoved'>>;

type RoomDeltaJournalEntry = {
  readonly key: string;
  readonly scope: string;
  readonly roomId: string;
  readonly address: SurfaceCacheAddress;
  readonly generation: number;
  readonly lifecycleEpoch: number;
  messages: Map<string, { value: RoomViewMessage; stamp: number }>;
  turns: Map<string, { value: RoomViewAgentTurn; stamp: number }>;
  readCursor?: { value: NonNullable<RoomView['viewer']['readCursor']>; stamp: number };
  pendingAgentCommands?: { value: NonNullable<RoomView['pendingAgentCommands']>; stamp: number };
  version: number;
  dirty: boolean;
  retired: boolean;
};

const MAX_JOURNAL_ROOMS = 64;
const MAX_WATERMARK_LENGTH = 512;
const deltaJournal = new Map<string, RoomDeltaJournalEntry>();
const retryableEvicted = new Map<string, RoomDeltaJournalEntry>();
const roomLifecycleEpoch = new Map<string, number>();
const purgedKeys = new Set<string>();
const inFlightCompactions = new Map<string, Promise<void>>();
const livePresencesByScope = new Map<string, Record<string, RoomAgentPresence>>();
const coverageWatermarks = new Map<string, string>();
const journalKey = (scope: string, roomId: string) => `${scope}\u0000${roomId}`;

export function readRoomCoverageWatermark(scope: string | null, roomId: string): string | undefined {
  if (!scope || !roomId) return undefined;
  return coverageWatermarks.get(journalKey(scope, roomId));
}

export function recordRoomCoverageWatermark(
  scope: string | null,
  roomId: string,
  watermark: string | undefined,
): void {
  if (!scope || !roomId || typeof watermark !== 'string' || !watermark || watermark.length > MAX_WATERMARK_LENGTH) {
    return;
  }
  const key = journalKey(scope, roomId);
  if (purgedKeys.has(key)) return;
  coverageWatermarks.set(key, watermark);
}

export function clearRoomCoverageWatermark(scope: string | null, roomId: string): void {
  if (!scope || !roomId) return;
  coverageWatermarks.delete(journalKey(scope, roomId));
}

let activeFlushCache: Cache | null = null;
let activeViewerReader: (() => Viewer | null) | null = null;
let flushScheduled = false;

export function activeLiveViewerScope(): string | null {
  const current = activeViewerReader?.();
  return current ? identityScope(current.relayUrl, current.viewerPubkey) : null;
}

function retireEntry(entry: RoomDeltaJournalEntry | undefined): void {
  if (!entry) return;
  entry.retired = true;
  entry.dirty = false;
}

function advanceRoomLifecycleEpoch(key: string): void {
  roomLifecycleEpoch.set(key, (roomLifecycleEpoch.get(key) ?? 0) + 1);
}

subscribeClientReset(() => {
  for (const entry of deltaJournal.values()) retireEntry(entry);
  for (const entry of retryableEvicted.values()) retireEntry(entry);
  deltaJournal.clear();
  retryableEvicted.clear();
  roomLifecycleEpoch.clear();
  purgedKeys.clear();
  inFlightCompactions.clear();
  livePresencesByScope.clear();
  coverageWatermarks.clear();
  flushScheduled = false;
});

function isEntryLive(entry: RoomDeltaJournalEntry, cache: Cache, generation: number): boolean {
  return (
    !entry.retired &&
    entry.generation === generation &&
    generation === clientResetGeneration() &&
    entry.lifecycleEpoch === (roomLifecycleEpoch.get(entry.key) ?? 0) &&
    !purgedKeys.has(entry.key) &&
    !cache.isRemoved?.(entry.address)
  );
}

function dropRetryableEntry(entry: RoomDeltaJournalEntry): void {
  if (retryableEvicted.get(entry.key) === entry) retryableEvicted.delete(entry.key);
}

function rememberRetryableEvicted(entry: RoomDeltaJournalEntry): void {
  if (entry.retired || deltaJournal.get(entry.key) === entry) return;
  retryableEvicted.delete(entry.key);
  retryableEvicted.set(entry.key, entry);
  while (retryableEvicted.size > MAX_JOURNAL_ROOMS) {
    const oldest = retryableEvicted.keys().next().value;
    if (oldest === undefined) break;
    // Drop from the retry map without retiring: any already-queued compaction
    // remains eligible to finish writing under healthy storage while still
    // fenced by generation, lifecycleEpoch, purgedKeys, and cache.isRemoved.
    retryableEvicted.delete(oldest);
  }
}

function compareMessages(a: RoomViewMessage, b: RoomViewMessage): number {
  return (a.createdAtMs ?? a.createdAt * 1_000) - (b.createdAtMs ?? b.createdAt * 1_000) || a.id.localeCompare(b.id);
}

function touchJournalEntry(
  scope: string,
  roomId: string,
  address: SurfaceCacheAddress,
  generation: number,
): RoomDeltaJournalEntry {
  const key = journalKey(scope, roomId);
  const currentEpoch = roomLifecycleEpoch.get(key) ?? 0;
  let entry = deltaJournal.get(key) ?? retryableEvicted.get(key);
  retryableEvicted.delete(key);
  if (entry && (entry.retired || entry.generation !== generation || entry.lifecycleEpoch !== currentEpoch)) {
    retireEntry(entry);
    deltaJournal.delete(key);
    entry = undefined;
  }
  if (!entry) {
    entry = {
      key,
      scope,
      roomId,
      address,
      generation,
      lifecycleEpoch: currentEpoch,
      messages: new Map(),
      turns: new Map(),
      version: 0,
      dirty: false,
      retired: false,
    };
  } else {
    deltaJournal.delete(key);
  }
  deltaJournal.set(key, entry);
  while (deltaJournal.size > MAX_JOURNAL_ROOMS) {
    const oldest = deltaJournal.keys().next().value;
    if (oldest === undefined) break;
    const evicted = deltaJournal.get(oldest);
    deltaJournal.delete(oldest);
    if (evicted?.dirty && activeFlushCache && !purgedKeys.has(oldest)) {
      rememberRetryableEvicted(evicted);
      void compactEvictedEntry(activeFlushCache, evicted, evicted.generation);
    }
  }
  return entry;
}

function recordJournalMessage(entry: RoomDeltaJournalEntry, message: RoomViewMessage, stamp: number): void {
  const held = entry.messages.get(message.id);
  if (held && (held.value.version ?? 0) > (message.version ?? 0)) return;
  entry.messages.set(message.id, { value: message, stamp });
  if (entry.messages.size > ROOM_VIEW_MESSAGE_LIMIT) {
    const kept = [...entry.messages.values()]
      .sort((a, b) => compareMessages(a.value, b.value))
      .slice(-ROOM_VIEW_MESSAGE_LIMIT);
    entry.messages = new Map(kept.map((row) => [row.value.id, row]));
  }
}

function recordJournalTurn(entry: RoomDeltaJournalEntry, turn: RoomViewAgentTurn, stamp: number): void {
  const held = entry.turns.get(turn.agentPubkey);
  if (held?.value.version !== undefined && turn.version !== undefined && held.value.version > turn.version) return;
  entry.turns.set(turn.agentPubkey, { value: turn, stamp });
  if (entry.turns.size > ROOM_VIEW_AGENT_LIMIT) {
    const kept = [...entry.turns.values()]
      .sort((a, b) => b.value.createdAt - a.value.createdAt || a.value.agentPubkey.localeCompare(b.value.agentPubkey))
      .slice(0, ROOM_VIEW_AGENT_LIMIT);
    entry.turns = new Map(kept.map((row) => [row.value.agentPubkey, row]));
  }
}

function applyJournalMetadata(view: RoomView, entry: RoomDeltaJournalEntry, viewStamp: number): RoomView {
  let next = view;
  if (entry.readCursor && entry.readCursor.stamp > viewStamp) {
    next = {
      ...next,
      viewer: { ...next.viewer, readCursor: entry.readCursor.value },
    };
  }
  if (entry.pendingAgentCommands && entry.pendingAgentCommands.stamp > viewStamp) {
    next = {
      ...next,
      pendingAgentCommands: entry.pendingAgentCommands.value,
    };
  }
  return next;
}

function applyJournalEntryToView(view: RoomView, entry: RoomDeltaJournalEntry, viewStamp: number): RoomView {
  let next = applyJournalMetadata(view, entry, viewStamp);
  if (entry.messages.size > 0) {
    const byId = new Map(next.messages.map((row) => [row.id, row]));
    let changed = false;
    for (const [id, { value: message, stamp }] of entry.messages) {
      if (viewStamp > 0 && stamp <= viewStamp) continue;
      const held = byId.get(id);
      if (held && (held.version ?? 0) > (message.version ?? 0)) continue;
      if (held !== message) {
        byId.set(id, message);
        changed = true;
      }
    }
    if (changed) {
      next = {
        ...next,
        messages: [...byId.values()].sort(compareMessages).slice(-ROOM_VIEW_MESSAGE_LIMIT),
      };
    }
  }
  if (entry.turns.size > 0) {
    const byAgent = new Map(next.latestAgentTurns.map((turn) => [turn.agentPubkey, turn]));
    let changed = false;
    for (const [pubkey, { value: turn, stamp }] of entry.turns) {
      if (viewStamp > 0 && stamp <= viewStamp) continue;
      const held = byAgent.get(pubkey);
      if (held?.version !== undefined && turn.version !== undefined && held.version > turn.version) continue;
      if (held !== turn) {
        byAgent.set(pubkey, turn);
        changed = true;
      }
    }
    if (changed) {
      const turns = [...byAgent.values()]
        .sort((a, b) => b.createdAt - a.createdAt || a.agentPubkey.localeCompare(b.agentPubkey))
        .slice(0, ROOM_VIEW_AGENT_LIMIT);
      next = {
        ...next,
        latestAgentTurns: turns,
        ...(next.pendingAgentCommands
          ? {
              pendingAgentCommands: next.pendingAgentCommands.filter(
                (command) =>
                  !turns.some(
                    (turn) =>
                      turn.status !== 'working' &&
                      turn.requestId === command.requestId &&
                      turn.agentPubkey === command.agentPubkey,
                  ),
              ),
            }
          : {}),
      };
    }
  }
  return next;
}

/** Pure read-only fold of any uncompacted RAM deltas onto a RoomView (safe inside or outside render). */
export function projectRoomDeltaJournal(
  scope: string | null,
  roomId: string,
  view: RoomView,
  viewStamp = 0,
): RoomView {
  if (!scope) return view;
  const key = journalKey(scope, roomId);
  const entry = deltaJournal.get(key) ?? retryableEvicted.get(key);
  if (!entry || entry.retired || entry.generation !== clientResetGeneration()) return view;
  return applyJournalEntryToView(view, entry, viewStamp);
}

/** Fold uncompacted RAM deltas into room-message-records and return the merged RoomView (call outside render). */
export function foldRoomDeltaJournal(
  scope: string | null,
  roomId: string,
  view: RoomView,
  viewStamp = 0,
): RoomView {
  if (!scope) return view;
  const key = journalKey(scope, roomId);
  const entry = deltaJournal.get(key) ?? retryableEvicted.get(key);
  if (!entry || entry.retired || entry.generation !== clientResetGeneration()) return view;
  for (const { value: message } of entry.messages.values()) {
    writeRoomMessage(scope, roomId, message, true);
  }
  if (entry.turns.size > 0) {
    offerRoomTurns(scope, roomId, [...entry.turns.values()].map((item) => item.value), nextSurfaceStamp());
  }
  const withMetadata = applyJournalMetadata(view, entry, viewStamp);
  return selectRoomViewRecords(scope, withMetadata);
}

/** Retire journal entries already covered by an authoritative Room read while preserving newer concurrent deltas. */
export function noteAuthoritativeRoomRead(scope: string | null, roomId: string, readStamp: number): void {
  if (!scope || readStamp <= 0) return;
  const key = journalKey(scope, roomId);
  purgedKeys.delete(key);
  retireEntry(retryableEvicted.get(key));
  retryableEvicted.delete(key);
  const entry = deltaJournal.get(key);
  if (!entry) {
    advanceRoomLifecycleEpoch(key);
    return;
  }
  if (entry.readCursor && entry.readCursor.stamp <= readStamp) entry.readCursor = undefined;
  if (entry.pendingAgentCommands && entry.pendingAgentCommands.stamp <= readStamp) {
    entry.pendingAgentCommands = undefined;
  }
  for (const [id, row] of entry.messages) {
    if (row.stamp <= readStamp) entry.messages.delete(id);
  }
  for (const [pubkey, row] of entry.turns) {
    if (row.stamp <= readStamp) entry.turns.delete(pubkey);
  }
  if (!entry.readCursor && !entry.pendingAgentCommands && entry.messages.size === 0 && entry.turns.size === 0) {
    retireEntry(entry);
    deltaJournal.delete(key);
    advanceRoomLifecycleEpoch(key);
  }
}

/** Remove a room from the RAM delta journal and watermark table immediately (e.g. terminal 401/403/404). */
export function purgeRoomDeltaJournal(scope: string | null, roomId: string): void {
  if (!scope) return;
  const key = journalKey(scope, roomId);
  purgedKeys.add(key);
  coverageWatermarks.delete(key);
  advanceRoomLifecycleEpoch(key);
  retireEntry(deltaJournal.get(key));
  retireEntry(retryableEvicted.get(key));
  deltaJournal.delete(key);
  retryableEvicted.delete(key);
}

/** Extract member presences from a RoomView and merge any fresher live heartbeats for the viewer scope. */
export function memberPresencesFromRoomView(view: RoomView | null): Record<string, RoomAgentPresence> {
  if (!view) return {};
  return Object.fromEntries(
    view.members.flatMap((member) =>
      member.presence
        ? [
            [
              member.identity.pubkey,
              {
                agentPubkey: member.identity.pubkey,
                status: member.presence.status,
                observedAt: member.presence.observedAt,
                ...(member.presence.held ? { held: true } : {}),
              },
            ],
          ]
        : [],
    ),
  ) as Record<string, RoomAgentPresence>;
}

/** Pure read-only merge of cached room member presences with live socket heartbeats. */
export function seedOpeningPresences(
  scope: string | null,
  view: RoomView | null,
): Record<string, RoomAgentPresence> {
  const fromView = memberPresencesFromRoomView(view);
  if (!scope) return fromView;
  const live = livePresencesByScope.get(scope);
  if (!live) return fromView;
  const relevant = view
    ? Object.values(live).filter((presence) =>
        view.members.some((member) => member.identity.pubkey === presence.agentPubkey),
      )
    : Object.values(live);
  return relevant.length ? mergeAgentPresenceBatch(fromView, relevant) : fromView;
}

function compactEvictedEntry(
  cache: Cache,
  entry: RoomDeltaJournalEntry,
  generation: number,
): Promise<void> {
  if (!isEntryLive(entry, cache, generation) || typeof cache.readDurable !== 'function') {
    return Promise.resolve();
  }
  const previous = inFlightCompactions.get(entry.key) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      if (!isEntryLive(entry, cache, generation)) {
        dropRetryableEntry(entry);
        return;
      }
      const versionAtStart = entry.version;
      let base: RoomView | null;
      try {
        base = await cache.readDurable!(entry.address, isRoomView);
      } catch {
        // Only preserve dirty/retryable state if this exact entry is still live.
        if (isEntryLive(entry, cache, generation)) {
          entry.dirty = true;
          rememberRetryableEvicted(entry);
        } else {
          dropRetryableEntry(entry);
        }
        return;
      }
      if (!isEntryLive(entry, cache, generation)) {
        dropRetryableEntry(entry);
        return;
      }
      const hot = cache.peek(entry.address, isRoomView);
      const persistable = hot
        ? selectRoomViewRecords(entry.scope, applyJournalMetadata(hot, entry, 0), { includeDeckPreview: false })
        : base
          ? applyJournalEntryToView(base, entry, 0)
          : null;
      if (!persistable) {
        if (isEntryLive(entry, cache, generation) && entry.version === versionAtStart) {
          entry.dirty = false;
          dropRetryableEntry(entry);
        }
        return;
      }
      try {
        await cache.persist(entry.address, persistable, isRoomView);
      } catch {
        // Persist failed: only keep dirty/retryable if this entry has not been retired/purged.
        if (isEntryLive(entry, cache, generation)) {
          entry.dirty = true;
          rememberRetryableEvicted(entry);
        } else {
          dropRetryableEntry(entry);
        }
        return;
      }
      if (!isEntryLive(entry, cache, generation)) {
        dropRetryableEntry(entry);
        return;
      }
      if (entry.version === versionAtStart) {
        entry.dirty = false;
        dropRetryableEntry(entry);
      } else {
        entry.dirty = true;
        scheduleDeltaJournalFlush(cache);
      }
    });
  inFlightCompactions.set(entry.key, run);
  void run.finally(() => {
    if (inFlightCompactions.get(entry.key) === run) inFlightCompactions.delete(entry.key);
  });
  return run;
}

/** Flush dirty rooms (both warm in RAM and evicted from RAM) off the tap path,
 * fenced against client resets and terminal room revocations. */
export function flushRoomDeltaJournal(cache: Cache | null = activeFlushCache): Promise<void> {
  flushScheduled = false;
  if (!cache) return Promise.resolve();
  const generation = clientResetGeneration();
  const pending: Array<Promise<void>> = [...inFlightCompactions.values()];
  const entries = new Map<string, RoomDeltaJournalEntry>([
    ...retryableEvicted.entries(),
    ...deltaJournal.entries(),
  ]);
  for (const [key, entry] of entries) {
    if (!isEntryLive(entry, cache, generation)) {
      if (deltaJournal.get(key) === entry) deltaJournal.delete(key);
      dropRetryableEntry(entry);
      continue;
    }
    if (!entry.dirty) continue;
    const room = cache.peek(entry.address, isRoomView);
    if (!room) {
      pending.push(compactEvictedEntry(cache, entry, generation));
      continue;
    }
    const versionAtStart = entry.version;
    const folded = applyJournalMetadata(room, entry, 0);
    const persistable = selectRoomViewRecords(entry.scope, folded, { includeDeckPreview: false });
    pending.push(
      cache.persist(entry.address, persistable, isRoomView).then(
        () => {
          if (!isEntryLive(entry, cache, generation)) {
            dropRetryableEntry(entry);
            return;
          }
          if (entry.version === versionAtStart) {
            entry.dirty = false;
            dropRetryableEntry(entry);
          }
        },
        () => {
          if (isEntryLive(entry, cache, generation)) {
            entry.dirty = true;
            rememberRetryableEvicted(entry);
          } else {
            dropRetryableEntry(entry);
          }
        },
      ),
    );
  }
  return Promise.all(pending).then(() => undefined);
}

function scheduleDeltaJournalFlush(cache: Cache): void {
  activeFlushCache = cache;
  if (flushScheduled) return;
  flushScheduled = true;
  const generation = clientResetGeneration();
  void Promise.resolve().then(() => {
    if (!flushScheduled || generation !== clientResetGeneration()) {
      flushScheduled = false;
      return;
    }
    void flushRoomDeltaJournal(cache);
  });
}

/** One committed-frame owner, before deck/Room observers. It survives route
 * changes and backgrounding; neither screen maintains a second transcript. */
export function observeRoomLiveState(
  cache: Cache,
  viewer: () => Viewer | null,
  options?: { readonly onBackground?: (flush: () => void) => () => void },
): () => void {
  activeFlushCache = cache;
  activeViewerReader = viewer;
  const stopBackground = options?.onBackground?.(() => flushRoomDeltaJournal(cache));
  const stopEvents = subscribePhoneLiveEvents((event) => {
    const current = viewer();
    if (!current) return;
    const scope = identityScope(current.relayUrl, current.viewerPubkey);
    const generation = clientResetGeneration();

    if (event.type === 'presence') {
      const existing = livePresencesByScope.get(scope) ?? {};
      const next = mergeAgentPresence(existing, {
        agentPubkey: event.agentId,
        status: event.status,
        observedAt: event.observedAt,
        ...(event.held === true ? { held: true } : {}),
      });
      if (next !== existing) livePresencesByScope.set(scope, next);
      return;
    }

    if (!('roomId' in event) || !event.roomId) return;
    const address: SurfaceCacheAddress = {
      relayOrigin: current.relayUrl,
      viewerPubkey: current.viewerPubkey,
      endpoint: `/room/${event.roomId}`,
    };

    if (event.type === 'subscribed') {
      if (event.coverageWatermark) recordRoomCoverageWatermark(scope, event.roomId, event.coverageWatermark);
      return;
    }

    if (event.type === 'invalidate') {
      if (event.reason === 'watermark-gap') clearRoomCoverageWatermark(scope, event.roomId);
      return;
    }

    if (event.type === 'turn-delta') {
      const stamp = nextSurfaceStamp();
      writeRoomTurn(scope, event.roomId, event.turn);
      const entry = touchJournalEntry(scope, event.roomId, address, generation);
      recordJournalTurn(entry, event.turn, stamp);
      entry.version += 1;
      entry.dirty = true;
      scheduleDeltaJournalFlush(cache);
      return;
    }

    if (event.type === 'sidebar-preview') {
      // Dedicated deck preview slot: never overwrite cached tailIds or plant gapBefore.
      writeDeckPreview(scope, event.roomId, event.preview, false, nextSurfaceStamp());
      return;
    }

    if (event.type === 'message-delta') {
      const stamp = nextSurfaceStamp();
      if (event.chatLinks) {
        sharedChatLinkStore().seed(event.roomId, event.chatLinks, stamp);
      }
      const message =
        event.version === undefined ? event.message : { ...event.message, version: event.version };
      writeRoomMessage(scope, event.roomId, message, true);
      if (event.deckPreview) {
        writeDeckPreview(
          scope,
          event.roomId,
          { ...event.deckPreview, presentation: event.deckPreview.presentation ?? 'message' },
          event.deckPreview.presentation !== undefined,
          stamp,
        );
      }
      const entry = touchJournalEntry(scope, event.roomId, address, generation);
      recordJournalMessage(entry, message, stamp);
      entry.version += 1;
      entry.dirty = true;
      scheduleDeltaJournalFlush(cache);
      return;
    }

    if (event.type !== 'read-state' && event.type !== 'room-commands') return;
    const stamp = nextSurfaceStamp();
    const entry = touchJournalEntry(scope, event.roomId, address, generation);
    if (event.type === 'read-state') {
      entry.readCursor = { value: event.readCursor, stamp };
    } else {
      entry.pendingAgentCommands = { value: event.commands, stamp };
    }
    entry.version += 1;
    entry.dirty = true;

    // Update hot rooms via metadata-only publish so tailNeedsCoverage is never falsely cleared.
    const room = cache.peek(address, isRoomView);
    if (room) {
      const next: RoomView =
        event.type === 'read-state'
          ? { ...room, viewer: { ...room.viewer, readCursor: event.readCursor } }
          : { ...room, pendingAgentCommands: event.commands };
      cache.publish(address, next, isRoomView, stamp, { metadataOnly: true });
    }
    scheduleDeltaJournalFlush(cache);
  });
  return () => {
    if (activeViewerReader === viewer) activeViewerReader = null;
    stopEvents();
    stopBackground?.();
  };
}
