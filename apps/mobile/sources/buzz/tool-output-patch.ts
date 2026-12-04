import { parseUnifiedDiffFile, type SheetDiffFile } from './code-viewer-model';

export function parsePatchFiles(diff: string, fallbackPath: string, truncated: boolean): SheetDiffFile[] {
  const patchFile = /^\*\*\* (Add|Delete|Update) File: (.+)$/m;
  const gitHeader = /^diff --git /m;
  const split = patchFile.test(diff)
    ? diff.split(/(?=^\*\*\* (?:Add|Delete|Update) File: )/m).filter((part) => patchFile.test(part))
    : gitHeader.test(diff)
      ? diff.split(/(?=^diff --git )/m).filter((part) => gitHeader.test(part))
      : [diff];
  return split.map((part) => {
    const patch = part.match(patchFile);
    const nextPath = part.match(/^\+\+\+ (.+?)(?:\t.*)?$/m)?.[1];
    const prevPath = part.match(/^--- (.+?)(?:\t.*)?$/m)?.[1];
    const headerPath = part.match(/^diff --git .+? ("b\/.+"|b\/.+)$/m)?.[1];
    const gitPath = nextPath === '/dev/null' ? prevPath : nextPath ?? headerPath;
    const movedPath = part.match(/^\*\*\* Move to: (.+)$/m)?.[1];
    const path = movedPath ?? patch?.[2] ?? gitPath?.replace(/^"|"$/g, '').replace(/^[ab]\//, '') ?? fallbackPath;
    const status = patch?.[1] === 'Add' || prevPath === '/dev/null' ? 'added'
      : patch?.[1] === 'Delete' || nextPath === '/dev/null' ? 'deleted' : undefined;
    return parseUnifiedDiffFile({ path, diff: part, status, truncated });
  });
}
