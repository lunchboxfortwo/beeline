import type { CodeArgumentRow, SheetCodeBlock } from './code-viewer-model';
import { stripRecognizedDisplayPrefix } from './tool-display-paths';
import { humanizeFieldKey } from './tool-output-parsers';

export function buildCodeArgumentsRows(params: {
  block: SheetCodeBlock;
  inputObj?: Record<string, unknown>;
}): CodeArgumentRow[] {
  const rows: CodeArgumentRow[] = [];
  if (params.block.path) {
    rows.push({
      key: 'File',
      value: params.block.path,
      stacked: params.block.path.length > 28,
      mono: true,
    });
  }
  const firstLine = params.block.lines[0]?.line;
  const lastLine = params.block.lines.at(-1)?.line;
  if (firstLine !== undefined && lastLine !== undefined) {
    const count = params.block.lines.length;
    const rangeStr = count === 1
      ? `${firstLine} (1 line)`
      : `${firstLine}–${lastLine} (${count} lines)`;
    rows.push({
      key: 'Range',
      value: rangeStr,
      mono: true,
    });
  }

  const skipKeys = new Set([
    'Path', 'path', 'file_path', 'filePath', 'file', 'target_file', 'TargetFile',
    'StartLine', 'startLine', 'start_line', 'EndLine', 'endLine', 'end_line',
    'offset', 'limit',
  ]);
  if (params.inputObj) {
    for (const [key, val] of Object.entries(params.inputObj)) {
      if (skipKeys.has(key) || val === undefined || val === null || val === '') continue;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const text = stripRecognizedDisplayPrefix(String(val));
        rows.push({
          key: humanizeFieldKey(key),
          value: text,
          stacked: text.length > 28,
          mono: true,
        });
      }
    }
  }
  return rows;
}
