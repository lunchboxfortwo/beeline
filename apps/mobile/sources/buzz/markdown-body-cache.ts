import { useMemo } from 'react';
import { localizeReportTimes } from '@beeline/api-contract/report-time';
import { useReaderZone } from '@/buzz/report-time';
import { subscribeClientReset } from '@/sync/client-reset';
import { LRUMap } from 'lru_map';
import { fencePreview } from '@/buzz/code-fence';
import { markdownTokens, tokenFences } from '@/components/markdown/markdown-tokens';

/**
 * Lexed bodies outlive a row: a recycled or remounted transcript row reads its
 * tokens and fence previews (in fence order) here instead of lexing the message again.
 */
function lexBody(text: string, boldCodespans: boolean) {
  const tokens = markdownTokens(text, boldCodespans ? { boldCodespans: true } : undefined);
  const fences = tokenFences(tokens).map((fence) => fencePreview(fence.text));
  return { tokens, fences };
}

export type MarkdownBody = ReturnType<typeof lexBody>;

const transcriptBodies = new LRUMap<string, MarkdownBody>(64);
const documentBodies = new LRUMap<string, MarkdownBody>(8);

subscribeClientReset(() => {
  transcriptBodies.clear();
  documentBodies.clear();
});

function cachedBody(text: string, document: boolean, boldCodespans: boolean) {
  const cache = document ? documentBodies : transcriptBodies;
  const key = document ? text : `${boldCodespans ? '1' : '0'}:${text}`;
  const held = cache.get(key);
  if (held) return held;
  const body = lexBody(text, boldCodespans);
  cache.set(key, body);
  return body;
}

export function useMarkdownBody(markdown: string, document: boolean, boldCodespans = false): MarkdownBody {
  const zone = useReaderZone();
  return useMemo(
    () => cachedBody(document ? markdown : localizeReportTimes(markdown, zone), document, boldCodespans),
    [markdown, document, boldCodespans, zone],
  );
}
