import equal from 'fast-deep-equal';
import type { RoomView, RoomViewIdentity, RoomViewMessage } from '@beeline/api-contract/phone';

/** Rows kept from an earlier read take each author's identity from the fresh
 * read, so a rename (or a name the cache lacked) shows on them too. */
export function currentAuthors(fresh: RoomView): (row: RoomViewMessage) => RoomViewMessage {
  const identities = new Map<string, RoomViewIdentity>();
  for (const member of fresh.members) identities.set(member.identity.pubkey, member.identity);
  for (const row of fresh.messages) identities.set(row.author.pubkey, row.author);
  return (row) => {
    const identity = identities.get(row.author.pubkey);
    return identity && !equal(identity, row.author) ? { ...row, author: identity } : row;
  };
}
