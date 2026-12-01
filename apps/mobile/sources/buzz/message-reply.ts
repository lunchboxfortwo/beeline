import type { KnownMessageReference } from '@beeline/api-contract/phone';
import { textTagsAgent } from './composer-prefill';
import type { ChatDisplayMessage } from './room-view-presentation';

export type MessageReplyDisplayTarget = {
  messageId: string;
  authorName: string;
  authorHandle?: string;
  authorPubkey?: string;
  isAgent: boolean;
  preview: string;
};

/**
 * The quote for a reply whose original is not loaded on screen, from the
 * server's preview. A loaded original is preferred so its edits show.
 */
export function replyPreviewTarget(message: ChatDisplayMessage): MessageReplyDisplayTarget | undefined {
  const preview = message.replyPreview;
  if (!message.replyToId || !preview) return undefined;
  return {
    messageId: message.replyToId,
    authorName: preview.author.name,
    ...(preview.author.handle ? { authorHandle: preview.author.handle } : {}),
    authorPubkey: preview.author.pubkey,
    isAgent: preview.author.kind === 'agent',
    preview: preview.sourceLine ?? preview.text,
  };
}

/** A message reply carries proof; live activity may borrow its turn's message. */
export type MessageReplyTarget = MessageReplyDisplayTarget & {
  reference?: KnownMessageReference;
};

type PreparedMessageReply = {
  text: string;
  reference?: KnownMessageReference;
  /** A reply to an agent is an address even before the roster has hydrated. */
  agentPubkey?: string;
};

/**
 * Preserve the snapshot's parent proof. The composer already shows the agent's
 * handle as typed text; the reply addresses the agent only while that tag is
 * still there, so a person who deletes it sends an untagged reply.
 */
export function prepareMessageReply(
  text: string,
  target: MessageReplyTarget,
): PreparedMessageReply {
  const body = text.trim();
  const addressesAgent = Boolean(
    target.isAgent &&
      target.authorHandle &&
      target.authorPubkey &&
      textTagsAgent(body, target.authorHandle, target.authorPubkey),
  );
  return {
    text: body,
    ...(target.reference ? { reference: target.reference } : {}),
    ...(addressesAgent ? { agentPubkey: target.authorPubkey } : {}),
  };
}

export function agentActivityReplyExcerpt(message: ChatDisplayMessage): string {
  const ownText = message.text.trim();
  if (ownText) return ownText;
  const items = message.activity ?? [];
  const output = [...items]
    .reverse()
    .find((item) => item.kind === 'output' && Boolean(item.text?.trim()));
  if (output?.text?.trim()) return output.text.trim();
  const tool = [...items].reverse().find((item) => item.kind === 'tool');
  if (tool) return [tool.title, tool.command ?? tool.input].filter(Boolean).join(' · ');
  return items.at(-1)?.title?.trim() || 'Agent activity';
}

/** Activity borrows a real parent without pretending that the activity row is one. */
function activityReplyParent(
  activity: ChatDisplayMessage,
  messages: readonly ChatDisplayMessage[],
): ChatDisplayMessage | undefined {
  const candidates = messages.filter(
    (message) =>
      !message.isAgentActivity &&
      message.isAgentAuthor &&
      message.pubkey === activity.pubkey &&
      message.reference,
  );
  return (
    [...candidates]
      .reverse()
      .find((message) => Boolean(activity.requestId && message.requestId === activity.requestId)) ??
    candidates.at(-1)
  );
}

/** Reply affordances and target installation share the same parent eligibility. */
export function canBeginReply(message: ChatDisplayMessage, roomId: string): boolean {
  return !message.isAgentDraft && Boolean(
    message.isAgentActivity || message.agentCommand || message.choice ||
      message.presentation === 'card' || message.reference?.channelId === roomId,
  );
}

/**
 * The reply target for a transcript row, or null when the row cannot be a
 * parent in this Room. Activity rows borrow their turn's real parent. A
 * card carries its server-projected reference as the parent proof. Legacy
 * cached cards and agent-command records may lack that reference; they still
 * address their sender without inventing proof.
 */
export function beginReplyTarget(
  message: ChatDisplayMessage,
  messages: readonly ChatDisplayMessage[],
  display: MessageReplyDisplayTarget,
  roomId: string,
): MessageReplyTarget | null {
  if (!canBeginReply(message, roomId)) return null;
  if (message.isAgentActivity) return activityMessageReplyTarget(message, messages, display);
  return {
    ...display,
    ...(message.reference ? { reference: message.reference } : {}),
  };
}

function activityMessageReplyTarget(
  activity: ChatDisplayMessage,
  messages: readonly ChatDisplayMessage[],
  display: MessageReplyDisplayTarget,
): MessageReplyTarget {
  const excerpt = agentActivityReplyExcerpt(activity);
  const parent = activityReplyParent(activity, messages);
  return {
    ...display,
    preview: parent?.text.trim() || excerpt,
    ...(parent?.reference ? { reference: parent.reference } : {}),
  };
}
