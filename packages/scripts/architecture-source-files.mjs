import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE = /\.(?:test|spec|test-support|typecheck)\.[^.]+$|\.d\.ts$/;
const SKIP_SEGMENT =
  /(?:^|\/)(?:node_modules|dist|build|__tests__|test-fixtures|fixtures|evidence|\.expo|ios|android|src-tauri)\//;
const SCOPED_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '__tests__', 'test-fixtures']);

/** Find sorted root-relative paths, retaining repeats from overlapping scopes. */
export function findScopedSourcePaths(root, scopes, includesBasename) {
  const files = [];
  function walk(relative) {
    let entries;
    try {
      entries = readdirSync(path.join(root, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (!SCOPED_SKIP_DIRS.has(entry.name)) walk(child);
      } else if (includesBasename(entry.name)) files.push(child);
    }
  }
  for (const scope of scopes) walk(scope);
  return files.sort();
}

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
