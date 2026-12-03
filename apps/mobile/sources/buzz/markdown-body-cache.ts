import { useMemo } from 'react';
import { localizeReportTimes } from '@beeline/api-contract/report-time';
import { useReaderZone } from '@/buzz/report-time';
import { subscribeClientReset } from '@/sync/client-reset';
import { LRUMap } from 'lru_map';
import { fencePreview } from '@/buzz/code-fence';
import { parseMarkdown } from '@/components/markdown/parseMarkdown';

function parseBody(text: string, document: boolean) {
  const blocks = parseMarkdown(text, document);
  let index = 0;
  const fences = blocks.map(block => block.type === 'code-block' || block.type === 'mermaid'
    ? { index: index++, preview: fencePreview(block.content) } : undefined);
  return { blocks, fences };
}

const transcriptBodies = new LRUMap<string, ReturnType<typeof parseBody>>(64);
const documentBodies = new LRUMap<string, ReturnType<typeof parseBody>>(8);

subscribeClientReset(() => {
  transcriptBodies.clear();
  documentBodies.clear();
});

function cachedBody(text: string, document: boolean) {
  const cache = document ? documentBodies : transcriptBodies;
  const held = cache.get(text);
  if (held) return held;
  const body = parseBody(text, document);
  cache.set(text, body);
  return body;
}

export function useMarkdownBody(markdown: string, document: boolean) {
  const zone = useReaderZone();
  return useMemo(() => cachedBody(document ? markdown : localizeReportTimes(markdown, zone), document), [markdown, document, zone]);
}
