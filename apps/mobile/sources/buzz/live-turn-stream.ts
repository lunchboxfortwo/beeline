import { visibleLiveOverlays, type LiveOverlay } from '@beeline/api-contract/helper-overlay';
import type { RoomViewAgentTurn, RoomViewMessage } from '@beeline/api-contract/phone';
import { joinedTurnRowId, liveDraftRowId } from './draft-settle';
import { liveDraftDrainKey } from './live-draft-drain';
import type { ChatDisplayMessage } from './room-view-presentation';

/**
 * The transcript rows the ephemeral draft lanes paint.
 *
 * ONE row per streaming agent, named by author AND request (`liveDraftRowId`),
 * standing at the stamp its turn started at (`applyLiveOverlay` anchors it).
 * Two agents streaming at once therefore hold two adjacent slots in turn-start
 * order and each is edited in place; neither can take the other's row.
 *
 * The live row holds public prose and the current tool label. Presence drives
 * its own indicator, and private thought text never enters message rows.
 *
 * The turn receipts are passed so a draft cannot outlive its turn: a turn that
 * completed without a durable reply has no final for its retracted draft to
 * dissolve into, and `visibleLiveOverlays` ends the row there.
 */
export function liveDraftMessages(
  overlays: readonly LiveOverlay[],
  durable: readonly RoomViewMessage[],
  turns: readonly RoomViewAgentTurn[] = [],
): ChatDisplayMessage[] {
  return visibleLiveOverlays(overlays, durable, turns).flatMap((overlay) => {
    if (overlay.kind !== 'draft') return [];
    return [
      {
        id: liveDraftRowId(overlay.agentPubkey, overlay.requestId),
        // A draft's prose lives in `agentMessageDraft` and NOWHERE else. Held
        // in `text` as well it was read twice: `OrdinaryRow` builds an
        // `output` activity item out of `text` for any activity row that has
        // no items of its own, and `buildTurnActivity` renders an `output` as
        // NARRATION — the settled, upright tier. One unsettled half-sentence
        // was therefore painted as the agent's answer with the same
        // half-sentence in the provisional face directly beneath it.
        text: '',
        isUser: false,
        timestamp: overlay.createdAt,
        orderAtMs: overlay.createdAt * 1_000,
        pubkey: overlay.agentPubkey,
        isAgentAuthor: true,
        isAgentActivity: true,
        // A settled draft (retracted, final not yet arrived) keeps its text
        // but stops pulsing as the live turn.
        isAgentLiveTurn: !overlay.closed,
        isAgentDraft: true,
        ...(overlay.hasDraftText !== false
          ? { agentMessageDraftKey: liveDraftDrainKey(overlay.agentPubkey, overlay.requestId) }
          : {}),
        ...(overlay.activeTool ? { activeTool: overlay.activeTool } : {}),
      },
    ];
  });
}

/** Only rows which can close a live draft participate in overlay selection. */
export function indexDraftReceipts(pages: readonly (readonly RoomViewMessage[])[]) {
  const receipts = new Map<string, RoomViewMessage>();
  for (const page of pages) for (const row of page) {
    if (row.presentation === 'message' && row.requestId) receipts.set(liveDraftRowId(row.author.pubkey, row.requestId), row);
  }
  return receipts;
}

export function draftReceiptsFor(overlays: readonly LiveOverlay[], index: ReadonlyMap<string, RoomViewMessage>) {
  return overlays.flatMap(overlay => {
    const row = overlay.kind === 'draft' && index.get(liveDraftRowId(overlay.agentPubkey, overlay.requestId));
    return row ? [row] : [];
  });
}

export function sameDraftSlots(previous: ChatDisplayMessage[], next: ChatDisplayMessage[]) {
  return previous.length === next.length && previous.every((row, i) => {
    const other = next[i]!;
    return row.id === other.id && row.timestamp === other.timestamp && row.isAgentLiveTurn === other.isAgentLiveTurn &&
      row.agentMessageDraftKey === other.agentMessageDraftKey && Boolean(row.agentMessageDraftKey || row.activeTool) ===
      Boolean(other.agentMessageDraftKey || other.activeTool);
  });
}

export function sameStreamTurns(previous: readonly RoomViewAgentTurn[], next: readonly RoomViewAgentTurn[]) {
  return previous.length === next.length && previous.every((turn, i) => {
    const other = next[i]!;
    return turn.agentPubkey === other.agentPubkey && turn.requestId === other.requestId &&
      (turn.startedAt ?? turn.createdAt) === (other.startedAt ?? other.createdAt);
  });
}

function belongsToActiveTurn(message: ChatDisplayMessage, turn: RoomViewAgentTurn): boolean {
  if (message.pubkey !== turn.agentPubkey) return false;

  // Drafts carry the request identity directly in their stable presentation
  // id, so no clock has to vouch for them — and none may: the row is anchored
  // to its turn start while `turn.createdAt` is refreshed by every heartbeat
  // receipt, so a time guard would disown the draft mid-turn. Thoughts are
  // session-scoped on the wire, so the signed turn's author and start time are
  // their narrowest client-side join; they are consumed by this projection
  // only so they can never become transcript rows. Indexed activity is subject
  // to the same author/time boundary and never enters the live overlay decoder.
  if (message.id === liveDraftRowId(turn.agentPubkey, turn.requestId)) return true;
  if (message.isAgentActivity && !message.isAgentLiveTurn && message.requestId)
    return message.requestId === turn.requestId;
  if (message.timestamp < (turn.startedAt ?? turn.createdAt)) return false;
  if (message.isAgentLiveTurn && message.agentThought) return true;
  return Boolean(message.isAgentActivity && !message.isAgentLiveTurn);
}

const EMPTY_SPEAKER_BREAK_IDS: ReadonlySet<string> = new Set();

type OrderKey = { orderAtMs: number; id: string };

function messageOrderKey(
  message: Pick<ChatDisplayMessage, 'orderAtMs' | 'timestamp' | 'id'>,
): OrderKey {
  return { orderAtMs: message.orderAtMs ?? message.timestamp * 1_000, id: message.id };
}

function compareOrderKey(left: OrderKey, right: OrderKey): number {
  return left.orderAtMs - right.orderAtMs || left.id.localeCompare(right.id);
}

/**
 * Join each active turn's verified content lanes for presentation only.
 *
 * Every working turn in the Room gets its own lane — two agents answering at
 * once are two speakers, not one — and a row is claimed by exactly one of
 * them. The Room response remains the authority for tool activity and the turn
 * receipt remains the authority for whether the join exists. When the receipt
 * settles this returns the original rows untouched: consequential activity
 * resumes its existing durable rendering and all other telemetry stays hidden.
 */
export function projectActiveTurnStream(
  messages: readonly ChatDisplayMessage[],
  turns: readonly RoomViewAgentTurn[],
  archived: boolean,
  speakerBreakIds: ReadonlySet<string> = EMPTY_SPEAKER_BREAK_IDS,
): { rows: readonly ChatDisplayMessage[]; speakerBreakIds: ReadonlySet<string> } {
  if (archived) return { rows: messages, speakerBreakIds };

  const consumed = new Set<string>();
  const lanes: ChatDisplayMessage[] = [];
  const byAuthor = new Map<string, RoomViewAgentTurn[]>();
  const byRequest = new Map<string, RoomViewAgentTurn>();
  for (const turn of turns) {
    if (turn.status !== 'working') continue;
    const active = byAuthor.get(turn.agentPubkey);
    if (active) active.push(turn);
    else byAuthor.set(turn.agentPubkey, [turn]);
    const draftId = liveDraftRowId(turn.agentPubkey, turn.requestId);
    if (!byRequest.has(draftId)) byRequest.set(draftId, turn);
  }
  if (!byAuthor.size) return { rows: messages, speakerBreakIds };
  const groups = new Map<RoomViewAgentTurn, ChatDisplayMessage[]>();
  for (const message of messages) {
    if (!message.pubkey) continue;
    const turn = byRequest.get(message.id) ??
      (message.isAgentActivity && !message.isAgentLiveTurn && message.requestId
        ? byRequest.get(liveDraftRowId(message.pubkey, message.requestId))
        : byAuthor.get(message.pubkey)?.find(turn => belongsToActiveTurn(message, turn)));
    if (!turn || turn.agentPubkey !== message.pubkey) continue;
    consumed.add(message.id);
    const group = groups.get(turn);
    if (group) group.push(message);
    else groups.set(turn, [message]);
  }
  const laneOriginKeys = new Map<string, OrderKey>();
  for (const [turn, sources] of groups) {
    const overlay = sources.find((message) => message.id === liveDraftRowId(turn.agentPubkey, turn.requestId));
    const draftKey = overlay?.agentMessageDraftKey;
    const activeTool = overlay?.activeTool;
    const activity = sources.flatMap((message) => message.activity ?? []);
    if (!draftKey && !activity.length && !activeTool) continue;

    let originKey = messageOrderKey(sources[0]!);
    for (let i = 1; i < sources.length; i++) {
      const candidate = messageOrderKey(sources[i]!);
      if (compareOrderKey(candidate, originKey) < 0) originKey = candidate;
    }
    const laneId = joinedTurnRowId(turn.agentPubkey, turn.requestId);
    laneOriginKeys.set(laneId, originKey);
    lanes.push({
      id: laneId,
      text: '',
      isUser: false,
      // The lane holds the slot the turn started in — the earliest row it
      // absorbed. Never `turn.createdAt`: a heartbeat receipt refreshes that
      // stamp, which walked the lane to the tail on every beat and let a
      // second agent's lane leapfrog it.
      timestamp: Math.min(...sources.map((message) => message.timestamp)),
      orderAtMs: originKey.orderAtMs,
      pubkey: turn.agentPubkey,
      isAgentAuthor: true,
      isAgentActivity: true,
      isAgentLiveTurn: true,
      ...(activity.length ? { activity } : {}),
      ...(draftKey ? { agentMessageDraftKey: draftKey } : {}),
      ...(activeTool ? { activeTool } : {}),
    });
  }
  if (!consumed.size) return { rows: messages, speakerBreakIds };

  const rows = [...messages.filter((message) => !consumed.has(message.id)), ...lanes].sort(
    (left, right) =>
      (left.orderAtMs ?? left.timestamp * 1_000) - (right.orderAtMs ?? right.timestamp * 1_000) ||
      left.id.localeCompare(right.id),
  );
  if (!speakerBreakIds.size) return { rows, speakerBreakIds };

  // Keep every speaker break at its chronological position and apply it to the
  // first rendered row at or after that position — never moving a break onto a
  // projected live lane that renders earlier in the transcript.
  const breaks: OrderKey[] = [];
  for (const message of messages) {
    if (speakerBreakIds.has(message.id)) breaks.push(messageOrderKey(message));
  }
  if (!breaks.length) return { rows, speakerBreakIds };
  breaks.sort(compareOrderKey);

  const nextBreakIds = new Set<string>();
  let cursor = 0;
  for (const row of rows) {
    const key = laneOriginKeys.get(row.id) ?? messageOrderKey(row);
    let carriesBreak = false;
    while (cursor < breaks.length && compareOrderKey(breaks[cursor]!, key) <= 0) {
      carriesBreak = true;
      cursor++;
    }
    if (carriesBreak) nextBreakIds.add(row.id);
  }
  if (
    nextBreakIds.size === speakerBreakIds.size &&
    [...nextBreakIds].every((id) => speakerBreakIds.has(id))
  ) {
    return { rows, speakerBreakIds };
  }
  return { rows, speakerBreakIds: nextBreakIds };
}
