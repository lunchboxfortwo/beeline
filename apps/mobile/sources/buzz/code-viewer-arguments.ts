import { stripRecognizedDisplayPrefix } from './tool-display-paths';
import { humanizeFieldKey } from './tool-output-parsers';

type CodeArgumentRow = {
  key: string;
  value: string;
  stacked?: boolean;
};

export function buildCodeArgumentsRows(inputObj?: Record<string, unknown>): CodeArgumentRow[] {
  const rows: CodeArgumentRow[] = [];
  const skipKeys = new Set([
    'Path', 'path', 'file_path', 'filePath', 'file', 'target_file', 'TargetFile',
    'StartLine', 'startLine', 'start_line', 'EndLine', 'endLine', 'end_line',
    'offset', 'limit',
  ]);
  if (inputObj) {
    for (const [key, val] of Object.entries(inputObj)) {
      if (skipKeys.has(key) || val === undefined || val === null || val === '') continue;
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        const text = stripRecognizedDisplayPrefix(String(val));
        rows.push({
          key: humanizeFieldKey(key),
          value: text,
          stacked: text.length > 28,
        });
      }
    }
  }
  return rows;
}
