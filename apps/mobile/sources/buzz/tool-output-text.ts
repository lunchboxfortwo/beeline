import type { ActivityResultBlock } from '@beeline/api-contract/phone';
import { parseCodeReadBlock } from './code-viewer-model';
import type { ToolSheetBody } from './tool-output-format';
import { parsePatchBlock } from './tool-output-patch';
import { cleanToolOutputText, parseReadableProse, parseStrictSearchMatches } from './tool-output-parsers';

export function formatOrderedTextBlock(
  block: Extract<ActivityResultBlock, { kind: 'text' }>,
  options: Omit<Parameters<typeof parseCodeReadBlock>[0], 'cleanedSource' | 'truncated'> & {
    mixed: boolean;
    isCodeSearch: boolean;
    isWebSearch: boolean;
    allowProse: boolean;
    outputTruncated?: boolean;
    receipt?: string;
  },
): ToolSheetBody | undefined {
  const text = cleanToolOutputText(block.text).trim();
  if (!text) return undefined;
  const patch = parsePatchBlock(text, options.files?.[0]?.path ?? 'Patch', block.truncated || options.outputTruncated);
  if (patch) return patch;

  const truncated = block.truncated ? { truncated: true } : {};
  if (options.mixed && !options.isCodeSearch && !text.includes('\n') && text.length <= 220) {
    return { kind: 'caption', text, ...truncated };
  }
  const matches = parseStrictSearchMatches(text, options.isCodeSearch);
  if (matches) return { kind: 'matches', groups: matches, ...truncated };
  const code = options.isCodeSearch ? undefined : parseCodeReadBlock({
    ...options, cleanedSource: text, truncated: block.truncated,
  });
  if (code) return code;
  const prose = options.allowProse ? parseReadableProse(text, { isWebSearch: options.isWebSearch }) : undefined;
  if (prose) return { kind: 'prose', receipt: options.receipt, ...prose, ...truncated };
  return { kind: 'mono', text, ...truncated };
}
