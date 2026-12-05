import { plainAsk, shortenAsk } from '@beeline/api-contract/phone';

/** The Needs you row text: which sentence of a message the reader sees. */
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
 * A person tag's row: the words after the reader's tag up to the end of that
 * sentence. When the tag ends its sentence ("Can you look @ada?") the row is
 * that sentence; when the tag stands alone ("@ada. Please look.") it is the
 * next sentence. The reader's tag is removed and the row capped at 140.
 */
export function needsYouTagText(text: string, readerHandle: string | null): string {
  const handle = readerHandle?.trim().replace(/^@/, '');
  if (!handle) return needsYouRowText(text, readerHandle);
  const tag = new RegExp(
    `(?:^|[^\\p{L}\\p{N}_.-])@${escapeRegExp(handle)}(?=[.-]*(?:$|[^\\p{L}\\p{N}_.-]))`,
    'iu',
  );
  const all = sentences(text);
  const index = all.findIndex((sentence) => tag.test(sentence));
  const sentence = all[index];
  const match = sentence === undefined ? null : tag.exec(sentence);
  if (sentence === undefined || !match) return needsYouRowText(text, readerHandle);
  const after = sentence.slice(match.index + match[0].length);
  const before = sentence.slice(0, match.index);
  const chosen = hasWords(after.replace(/^[.-]+/, ''))
    ? after
    : hasWords(before)
      ? sentence
      : all.slice(index + 1).find(hasWords);
  return chosen ? shortenAsk(withoutReaderTags(chosen, readerHandle)) : needsYouRowText(text, readerHandle);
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
