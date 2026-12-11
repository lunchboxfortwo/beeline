import { readFileSync } from 'node:fs';
import path from 'node:path';

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE = /\.(?:test|spec|test-support|typecheck)\.[^.]+$|\.d\.ts$/;
const SKIP_SEGMENT =
  /(?:^|\/)(?:node_modules|dist|build|__tests__|test-fixtures|fixtures|evidence|\.expo|ios|android|src-tauri)\//;

export function isExcludedSourceDirectory(name) {
  return SKIP_SEGMENT.test(`${name}/`);
}

/** Read eligible working-tree sources in the caller's root-relative path order. */
export function* readSourceFiles(root, paths) {
  for (const file of paths) {
    if (!SOURCE_FILE.test(file) || SKIP_FILE.test(file) || SKIP_SEGMENT.test(file)) continue;
    let source;
    try {
      source = readFileSync(path.join(root, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    yield [file, source];
  }
}
