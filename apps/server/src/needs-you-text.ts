import { plainAsk, shortenAsk } from '@beeline/api-contract/phone';
import { mentionTokens } from './message-mentions.js';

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

/**
 * A person tag's row: the first sentence after the reader's first live tag
 * (`mentionTokens`: exact case, outside code, quotes and forward captions, as
 * for the mark), else the tag's own sentence. A forward's closing attribution,
 * plain or linked, is never the row. The reader's tag is removed; 140 max.
 */
export function needsYouTagText(text: string, readerHandle: string | null): string {
  text = text.replace(/\n\n\[?FORWARDED FROM #[^\n]+$/, '');
  const tag = [...mentionTokens(text)].find((token) => token.handle === readerHandle?.replace(/^@/, ''));
  if (!tag) return needsYouRowText(text, readerHandle);
  const after = text.slice(tag.end);
  return shortenAsk(withoutReaderTags(sentences(after).find((sentence) => /[\p{L}\p{N}]/u.test(sentence))
    ?? sentences(text.slice(0, tag.end) + after.split(/(?<=[.!?])\s|\n/)[0]).at(-1)!, readerHandle));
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
