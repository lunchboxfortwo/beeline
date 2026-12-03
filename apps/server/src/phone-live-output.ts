import type { WebSocket } from 'ws';

/** A slow reader loses replaceable updates, never replies or its connection. */
export function phoneLiveOutput(client: WebSocket, maximumBufferedBytes: number, dropped: () => void) {
  const rooms = new Set<string>();
  const streams = new Set<string>();
  let workspace = false;
  let missed = false;
  const drained = () => {
    if (!missed || client.readyState !== client.OPEN || client.bufferedAmount !== 0) return;
    const note = JSON.stringify({ type: 'missed-updates', roomIds: [...rooms], streams: [...streams], workspace });
    missed = false; rooms.clear(); streams.clear(); workspace = false;
    client.send(note, drained);
  };
  return (payload: string): boolean => {
    if (client.readyState !== client.OPEN) return false;
    const frame = JSON.parse(payload);
    const update = frame.t !== 'res' && (typeof frame.roomId === 'string' &&
      !['subscribed', 'cursor', 'reload', 'workspace-cursor'].includes(frame.type) ||
      frame.kind === 'push-part' || frame.kind === 'push-commit');
    if (update && (missed || client.bufferedAmount + Buffer.byteLength(payload) > maximumBufferedBytes)) {
      dropped(); missed = true;
      if (frame.roomId) rooms.add(frame.roomId);
      else if (frame.roomId === '') workspace = true;
      const stream = frame.to?.stream ?? frame.stream;
      if (typeof stream === 'string') streams.add(stream);
      drained();
      // The recovery note owns coverage; keep the projection source listening.
      return true;
    }
    client.send(payload, drained);
    return true;
  };
}

/** Rows one socket remembers for `admitRow`; rows with a read in flight stay. */
export const SENT_ROW_LIMIT = 256;


/** A message's version, or the live epoch and sequence a corner status was read for. */
export type RowOrder = { version: number };


export type SentRow = { order?: RowOrder; fingerprint?: string; reads: number };



/** Whether `next` is not newer than the frame already sent; unordered frames always are newer. */
export function rowOrderIsNotNewer(next: RowOrder | undefined, sent: RowOrder | undefined): boolean {
  if (!next || !sent) return false;
  return next.version <= sent.version;
}


export function liveRowDelivery() {
  // Keep in-flight rows while ordering and deduplicating delivered projections.
  const sentRows = new Map<string, SentRow>();
  const beginRowRead = (key: string) => {
    const row = sentRows.get(key) ?? { reads: 0 };
    row.reads += 1;
    sentRows.set(key, row);
  };
  const endRowRead = (key: string) => {
    const row = sentRows.get(key);
    if (!row) return;
    row.reads -= 1;
    if (!row.reads && row.fingerprint === undefined) sentRows.delete(key);
  };
  const admitRow = (key: string, order: RowOrder | undefined, fingerprint: string) => {
    const sent = sentRows.get(key) ?? { reads: 0 };
    if (rowOrderIsNotNewer(order, sent.order)) return false;
    // An unchanged projection is not sent, but its order still advances,
    // so an older frame with other content cannot follow it.
    sentRows.delete(key);
    sentRows.set(key, { order: order ?? sent.order, fingerprint, reads: sent.reads });
    for (const [candidate, row] of sentRows) {
      if (sentRows.size <= SENT_ROW_LIMIT) break;
      if (!row.reads) sentRows.delete(candidate);
    }
    return sent.fingerprint !== fingerprint;
  };
  return { sentRows, beginRowRead, endRowRead, admitRow };
}
