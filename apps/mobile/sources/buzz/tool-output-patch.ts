import { DIFF_OMISSION_LINE, HUNK_HEADER, parseUnifiedDiffFile, type SheetDiffFile } from './code-viewer-model';
import type { ToolSheetBody } from './tool-output-format';

const OLD_FILE_HEADER = /^--- (.+?)(?:\t.*)?$/m;
const NEW_FILE_HEADER = /^\+\+\+ (.+?)(?:\t.*)?$/m;

function splitUnifiedFiles(diff: string): string[] {
  const lines = diff.split('\n');
  const files: string[] = [];
  let fileStart: number | undefined;
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const [index, line] of lines.entries()) {
    const hunk = line.match(HUNK_HEADER);
    if (DIFF_OMISSION_LINE.test(line)) {
      oldRemaining = 0;
      newRemaining = 0;
    } else if (hunk) {
      oldRemaining = Number(hunk[2] ?? 1);
      newRemaining = Number(hunk[4] ?? 1);
    } else if (oldRemaining > 0 || newRemaining > 0) {
      // Deleted and added source lines can also start with "--- " and "+++ ".
      if (line.startsWith('-') || line.startsWith(' ')) oldRemaining -= 1;
      if (line.startsWith('+') || line.startsWith(' ')) newRemaining -= 1;
    } else if (OLD_FILE_HEADER.test(line) && NEW_FILE_HEADER.test(lines[index + 1] ?? '')) {
      if (fileStart !== undefined) files.push(lines.slice(fileStart, index).join('\n'));
      fileStart = index;
    }
  }
  if (fileStart !== undefined) files.push(lines.slice(fileStart).join('\n'));
  return files.length ? files : [diff];
}

function parsePatchFiles(diff: string, fallbackPath: string, truncated: boolean): SheetDiffFile[] {
  const patchFile = /^\*\*\* (Add|Delete|Update) File: (.+)$/m;
  const gitHeader = /^diff --git /m;
  const split = patchFile.test(diff)
    ? diff.split(/(?=^\*\*\* (?:Add|Delete|Update) File: )/m).filter((part) => patchFile.test(part))
    : gitHeader.test(diff)
      ? diff.split(/(?=^diff --git )/m).filter((part) => gitHeader.test(part))
      : splitUnifiedFiles(diff);
  return split.map((part) => {
    const patch = part.match(patchFile);
    const header = part.split(/^@@/m, 1)[0]!;
    const nextPath = header.match(NEW_FILE_HEADER)?.[1];
    const prevPath = header.match(OLD_FILE_HEADER)?.[1];
    const headerPath = part.match(/^diff --git .+? ("b\/.+"|b\/.+)$/m)?.[1];
    const gitPath = nextPath === '/dev/null' ? prevPath : nextPath ?? headerPath;
    const movedPath = part.match(/^\*\*\* Move to: (.+)$/m)?.[1];
    const path = movedPath ?? patch?.[2] ?? gitPath?.replace(/^"|"$/g, '').replace(/^[ab]\//, '') ?? fallbackPath;
    const status = patch?.[1] === 'Add' || prevPath === '/dev/null' ? 'added'
      : patch?.[1] === 'Delete' || nextPath === '/dev/null' ? 'deleted' : undefined;
    return parseUnifiedDiffFile({ path, diff: part, status, truncated });
  });
}

export function parsePatchBlock(
  text: string,
  fallbackPath: string,
  outputTruncated?: boolean,
): Extract<ToolSheetBody, { kind: 'diff' }> | undefined {
  if (!/^(?:diff --git |@@\s+-\d+|--- .+\n\+\+\+ .+|\*\*\*\s+Begin Patch)/m.test(text)) return undefined;
  const truncated = Boolean(outputTruncated || DIFF_OMISSION_LINE.test(text));
  return {
    kind: 'diff',
    files: parsePatchFiles(text, fallbackPath, truncated),
    ...(truncated ? { truncated: true } : {}),
  };
}
