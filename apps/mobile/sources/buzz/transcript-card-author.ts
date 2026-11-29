import type { ChatDisplayMessage } from './room-view-presentation';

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
  | 'roomUpdate' | 'computerSession'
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
  if (message.computerSession) return undefined;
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
