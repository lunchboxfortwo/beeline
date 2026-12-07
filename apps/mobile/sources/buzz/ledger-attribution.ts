import { isPillMessage, isSystemLine } from './transcript-pills';
import type { ChatDisplayMessage } from './room-view-presentation';
/**
 * A voice announces itself once per run, not once per paragraph.
 *
 * A Room names each agent inline because several agents can write there, but
 * one agent very often lands consecutive entries — streamed narrative
 * segments, a reply followed by its collapsed tool line. Repeating the mark and
 * the name on each of those turns the ledger back into the chat feed it
 * replaced, so only the first entry of a run carries attribution.
 *
 * Anything that is not that voice — a person steering, a corner card, a merge
 * summary — ends the run, so the agent re-announces itself on the far side of
 * the interruption. That is the whole rule; `speaker` is opaque here, and the
 * caller decides what counts as one voice.
 *
 * CORNERS attribute exactly like Rooms: several people can sit in one corner,
 * so bare turns are indistinguishable there too. One voice = one key, on both
 * surfaces.
 */
export type LedgerSpeakerEntry = {
  id: string;
  /** A stable key for the voice, or `null` for anything that is not one. */
  speaker: string | null;
  /** A collapsed tool-call/thought run — mechanism, not prose. It may fold
   *  into the voice above it (no repeated compact header), but it cannot lend
   *  its own continuation to the PROSE below it: prose always re-announces
   *  across machine noise, so an agent's text turn is never left without its
   *  mark and name just because a tool block opened the run.
   */
  isMachine?: boolean;
  /** This entry carries a reply-reference (quotes an earlier message). A
   *  reply reaches back out of the run it visually sits in, so it must always
   *  re-announce its own speaker — folding it into the run above let a quoted
   *  message read as if whoever it quoted were the one now speaking. Any
   *  ambiguity here resolves toward showing the byline, never suppressing it.
   */
  hasReplyReference?: boolean;
  /** A hidden terminal workflow handoff sat directly before this row, so its
   *  speaker re-announces instead of folding into the run above. */
  breaksSpeakerRun?: boolean;
};

/** Ids of entries whose speaker already announced itself on the entry above. */
export function continuedSpeakerIds(entries: readonly LedgerSpeakerEntry[]): Set<string> {
  const continued = new Set<string>();
  let previous: LedgerSpeakerEntry | null = null;
  for (const entry of entries) {
    // Same voice continues the run — except across machine noise: a collapsed
    // tool/thought block between two prose turns visually separates them, so
    // the later prose re-announces instead of riding the earlier prose's
    // byline past the block. Machine rows following each other (or following
    // their own prose) still fold: the compact header stays once per run.
    // A reply reference never folds, regardless of same-speaker continuation.
    const foldsIntoRun =
      entry.speaker !== null &&
      previous !== null &&
      entry.speaker === previous.speaker &&
      !(previous.isMachine === true && !entry.isMachine) &&
      !entry.hasReplyReference &&
      !entry.breaksSpeakerRun;
    if (foldsIntoRun) continued.add(entry.id);
    previous = entry;
  }
  return continued;
}

/** The projected transcript shape attribution reads — a structural subset of
 * `ChatDisplayMessage` so this module stays testable with no React Native
 * mocks. */
export type LedgerAttributionMessage = {
  sourceClient?: { id: string };
  id: string;
  pubkey?: string;
  isUser?: boolean;
  isAgentAuthor?: boolean;
  isAgentActivity?: boolean;
  /** A corner lifecycle card — mechanism, never a voice. */
  corner?: unknown;
  roomUpdate?: unknown;
  isArchivedNotice?: boolean;
  isSystemNotice?: boolean;
  githubEvent?: unknown;
  daemonFact?: unknown;
  durableFact?: unknown;
  grantRequest?: unknown;
  squireApproval?: unknown;
  computerSession?: unknown;
  connectorOffer?: unknown;
  choice?: unknown;
  writePermission?: unknown;
  targetBranchProposal?: unknown;
  /** A folded run of pills (`buzz/transcript-pills.ts`). */
  pillRun?: unknown;
};

/**
 * The one speaker key per transcript entry, shared by Rooms AND corners.
 *
 * The agent test runs before the person test on purpose, so this agrees with
 * the renderer's own `isAgent ? LedgerEntry : LedgerSteer` choice for the one
 * case where a message is both: an agent viewing its own messages, where
 * `isUser` and `isAgentAuthor` are true together. Deriving the two differently
 * would fold a run the renderer draws as two voices.
 *
 * `knownAgentPubkeys` is the caller's roster union (registered agents plus any
 * daemon-published body keys), so an agent whose narration arrives without the
 * `agent-message` tag still keys as an agent.
 */
export function ledgerSpeakerKey(
  message: LedgerAttributionMessage,
  knownAgentPubkeys: ReadonlySet<string>,
): string | null {
  // A card with its author in the speaker gutter is that author's entry, so
  // it opens or continues their run like a message does.
  const cardAuthor = message.corner || message.pillRun
    ? undefined
    : transcriptCardAuthor(message as unknown as Parameters<typeof transcriptCardAuthor>[0]);
  if (cardAuthor !== undefined) {
    return cardAuthor ? `${cardAuthor.kind === 'agent' ? 'agent' : 'person'}:${cardAuthor.pubkey}` : null;
  }
  if (
    message.corner ||
    message.roomUpdate ||
    message.isArchivedNotice ||
    message.isSystemNotice ||
    message.githubEvent ||
    message.daemonFact ||
    message.durableFact ||
    message.grantRequest ||
    message.squireApproval ||
    message.computerSession ||
    message.connectorOffer ||
    message.choice
  )
    return null;
  if (message.writePermission || message.targetBranchProposal) return null;
  // A pill or system line is not a voice: the speaker after it opens a new
  // sender group. Callers pass full transcript rows.
  const row = message as Parameters<typeof isPillMessage>[0];
  if (message.pillRun || isPillMessage(row) || isSystemLine(row)) return null;
  const isAgent =
    message.isAgentAuthor ||
    message.isAgentActivity ||
    Boolean(message.pubkey && knownAgentPubkeys.has(message.pubkey));
  if (isAgent) return `agent:${message.pubkey ?? 'unknown-agent'}`;
  // An optimistic own message has no pubkey until it reconciles, so it keys on
  // the viewer rather than on a shared "unknown" bucket.
  return `person:${message.pubkey ?? (message.isUser ? 'self' : 'unknown-person')}${message.sourceClient ? `:via:${message.sourceClient.id}` : ''}`;
}

/** Who a transcript card speaks for: the face its speaker gutter shows. */
export type TranscriptCardAuthor = {
  pubkey: string;
  kind: 'agent' | 'human';
  name?: string;
  avatar?: string;
  face?: string;
};

type CardFields = Pick<
  ChatDisplayMessage,
  | 'deleted' | 'writePermission' | 'grantRequest' | 'squireApproval' | 'connectorOffer' | 'choice'
  | 'targetBranchProposal' | 'appSignIn' | 'agentSignIn' | 'onboarding' | 'vaultSave'
  | 'walletTx' | 'walletInsufficient' | 'walletDelegation' | 'authorIdentity' | 'awayWarning'
  | 'roomUpdate' | 'computerSession' | 'systemEvent'
>;

function agent(pubkey: string | undefined, identity?: { name?: string; avatar?: string; face?: string }): TranscriptCardAuthor | null {
  if (!pubkey) return null;
  return {
    pubkey,
    kind: 'agent',
    ...(identity?.name ? { name: identity.name } : {}),
    ...(identity?.avatar ? { avatar: identity.avatar } : {}),
    ...(identity?.face ? { face: identity.face } : {}),
  };
}

/**
 * A card that sits on the prose column with its author in the speaker gutter.
 * Returns `undefined` for anything that is not such a card, `null` for a card
 * with no author (an empty gutter), else the author. The order matches the
 * transcript renderer's card branches.
 */
export function transcriptCardAuthor(message: CardFields): TranscriptCardAuthor | null | undefined {
  if (message.deleted) return undefined;
  if (message.vaultSave) return agent(message.vaultSave.agentId);
  if (message.roomUpdate) return undefined;
  if (message.writePermission) return agent(message.writePermission.agentPubkey);
  if (message.grantRequest) return agent(message.grantRequest.agent?.pubkey, message.grantRequest.agent);
  if (message.squireApproval) return agent(message.squireApproval.agent?.pubkey, message.squireApproval.agent);
  if (message.computerSession) {
    if (message.authorIdentity?.kind === 'agent' && message.authorIdentity.pubkey) {
      return agent(message.authorIdentity.pubkey, message.authorIdentity);
    }
    if (message.systemEvent?.subject?.kind === 'agent') {
      return agent(message.systemEvent.subject.id, message.systemEvent.subject);
    }
    return null;
  }
  if (message.onboarding) return agent(message.onboarding.agentId);
  if (message.choice && (message.choice.mode === 'poll' || message.choice.runId)) {
    const who = message.choice.agent;
    if (!who) return null;
    return who.kind === 'agent' ? agent(who.pubkey, who)
      : { pubkey: who.pubkey, kind: 'human', name: who.name, ...(who.avatar ? { avatar: who.avatar } : {}), ...(who.face ? { face: who.face } : {}) };
  }
  if (message.appSignIn) return agent(message.appSignIn.agentId);
  if (message.agentSignIn) return agent(message.agentSignIn.agentId);
  if (message.connectorOffer) return agent(message.connectorOffer.agent?.pubkey, message.connectorOffer.agent);
  if (message.walletTx || message.walletInsufficient || message.walletDelegation) {
    const wallet = message.authorIdentity;
    return wallet
      ? { pubkey: wallet.pubkey, kind: 'human', name: wallet.name, ...(wallet.avatar ? { avatar: wallet.avatar } : {}), ...(wallet.face ? { face: wallet.face } : {}) }
      : null;
  }
  if (message.targetBranchProposal) return agent(message.targetBranchProposal.agentPubkey);
  if (message.awayWarning) return null;
  return undefined;
}
