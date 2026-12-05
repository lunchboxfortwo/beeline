import { plainAsk, shortenAsk } from '@beeline/api-contract/phone';
import { mentionTokens } from './message-mentions.js';

/** A forward's closing attribution line, plain or linked to its source message. */
const FORWARD_CAPTION = /\n\n\[?FORWARDED FROM #[^\n]+$/;

// The Needs you row text: which sentence of a message the reader sees.

function sentences(text: string): string[] {
  return text
    .split(/\n+/)
    .flatMap((line) => plainAsk(line).split(/(?<=[.!?])\s+/))
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * Prefer a complete question, then the first sentence of an actionable report.
 */
export function needsYouSentence(text: string): string {
  const all = sentences(text).map(plainAsk).filter(Boolean);
  const question = all.find(sentence => sentence.endsWith('?'));
  if (question) return question;
  return all[0] ?? plainAsk(text);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

/**
 * A person tag's row: the first sentence that follows the reader's first live
 * tag (`mentionTokens`: exact handle, outside code, quotes and forward
 * captions, the same tag that raised the mark). "Thanks @ada. Check the notes."
 * reads "Check the notes."; when nothing follows, the tag's own sentence
 * ("Can you look @ada?"). The reader's tag is removed and the row capped at 140.
 */
export function needsYouTagText(text: string, readerHandle: string | null): string {
  // A forward's attribution line credits its author; it is never the request.
  text = text.replace(FORWARD_CAPTION, '');
  const handle = readerHandle?.trim().replace(/^@/, '');
  const tag = [...mentionTokens(text)].find((token) => token.handle === handle);
  if (!tag) return needsYouRowText(text, readerHandle);
  const following = sentences(text.slice(tag.end)).find(hasWords);
  const own = text.slice(0, tag.start).split(/(?<=[.!?])\s+|\n/).at(-1)!
    + text.slice(tag.start, tag.end) + /^[^\n]*?(?:[.!?](?=\s|$)|$)/m.exec(text.slice(tag.end))![0];
  return shortenAsk(withoutReaderTags(following ?? sentences(own).join(' '), readerHandle));
}

/**
 * Remove the tags that addressed the reader: every cell was addressed to them,
 * so repeating their own handle in each row says nothing. Other people's
 * handles stay — "ask @hoots to…" still needs them.
 */
export function withoutReaderTags(sentence: string, readerHandle: string | null): string {
  const handles = ['channel', ...(readerHandle ? [readerHandle.trim().replace(/^@/, '')] : [])]
    .filter(Boolean)
    .map(escapeRegExp);
  const tag = new RegExp(
    `(^|[^\\p{L}\\p{N}_.-])@(?:${handles.join('|')})(?=[.-]*(?:$|[^\\p{L}\\p{N}_.-]))`,
    'giu',
  );
  const stripped = sentence
    .replace(tag, '$1')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/^[\s,.;:—–-]+/u, '')
    .trim();
  return stripped || sentence.trim();
}

/** The whole row text for one tagged message, as the reader sees it. */
export function needsYouRowText(message: string, readerHandle: string | null, ask?: string): string {
  return shortenAsk(withoutReaderTags(ask || needsYouSentence(message), readerHandle));
}
