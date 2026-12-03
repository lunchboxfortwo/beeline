import type { KnownMessageReference } from '@beeline/api-contract/phone';
import { resolveComposerMentions } from './room-participants';
import type { ChatDisplayMessage } from './room-view-presentation';

/** Whether the text still carries a live tag for this exact agent. */
export function textTagsAgent(text: string, handle: string, pubkey: string): boolean {
  return resolveComposerMentions(
    text,
    [],
    new Map([[handle.replace(/^@/, ''), pubkey]]),
  ).pubkeys.includes(pubkey);
}

/**
 * The `@handle ` a reply to an agent writes into the composer. It stays
 * "untouched" while the composer text equals exactly what was written; only an
 * untouched prefill may be replaced, so typed text is never overwritten.
 */
export type ReplyPrefill = {
  readonly text: string;
  readonly handle: string;
  readonly sourceMessageId: string;
};

export type ReplyPrefillPlan =
  | { readonly kind: 'keep' }
  | { readonly kind: 'fill'; readonly text: string; readonly prefill: ReplyPrefill | null };

/**
 * Start a reply to an agent with its handle. An empty composer or an untouched
 * prefill becomes `@handle `; a started draft keeps every word and gains the
 * handle in front, unless it already tags that agent.
 */
export function planReplyPrefill(input: {
  readonly draft: string;
  readonly prefill: ReplyPrefill | null;
  readonly handle: string;
  readonly pubkey: string;
  readonly sourceMessageId: string;
}): ReplyPrefillPlan {
  const handle = input.handle.replace(/^@/, '');
  const text = `@${handle} `;
  const untouched = input.prefill !== null && input.draft === input.prefill.text;
  if (!input.draft.trim() || untouched) {
    return { kind: 'fill', text, prefill: { text, handle, sourceMessageId: input.sourceMessageId } };
  }
  if (textTagsAgent(input.draft, handle, input.pubkey)) return { kind: 'keep' };
  return { kind: 'fill', text: `${text}${input.draft}`, prefill: null };
}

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

/** Keep the snapshot parent and address the agent only when the draft tags it. */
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
