import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE = /\.(?:test|spec|test-support|typecheck)\.[^.]+$|\.d\.ts$/;
const SKIP_SEGMENT =
  /(?:^|\/)(?:node_modules|dist|build|__tests__|test-fixtures|fixtures|evidence|\.expo|ios|android|src-tauri)\//;

function scriptKindFor(file) {
  if (/\.tsx$/i.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(file)) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/i.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Count comment-free TypeScript/JavaScript parser-context tokens using the TS AST. */
export function countCodeTokens(file, source) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    scriptKindFor(file),
  );
  let count = 0;
  function visit(node) {
    if (node.kind === ts.SyntaxKind.EndOfFileToken || ts.isJSDoc(node)) return;
    if (ts.isJsxExpression(node) && !node.expression) return;
    if (node.kind === ts.SyntaxKind.JsxText && node.containsOnlyTriviaWhiteSpaces) return;
    const children = node.getChildren(sourceFile);
    if (children.length === 0) {
      if (node.kind !== ts.SyntaxKind.SyntaxList) count++;
      return;
    }
    for (const child of children) visit(child);
  }
  visit(sourceFile);
  return count;
}

/** Measure tracked non-test source file count and comment-free AST token count for one package. */
export function measurePackageBudget(root, pkg) {
  const tracked = execFileSync('git', ['ls-files', '-z', '--', pkg], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => file && SOURCE_FILE.test(file) && !SKIP_FILE.test(file) && !SKIP_SEGMENT.test(file));

  let files = 0;
  let tokens = 0;
  for (const file of tracked) {
    let source;
    try {
      source = readFileSync(path.join(root, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    files++;
    tokens += countCodeTokens(file, source);
  }
  return { files, tokens };
}

export function validatePackageBudgets(rule) {
  const errors = [];
  const name = rule.id ?? '(no id)';
  for (const key of ['id', 'module', 'invariant', 'fix'])
    if (!rule[key]) errors.push(`${name}: needs "${key}"`);
  if (!rule.packages || typeof rule.packages !== 'object' || Array.isArray(rule.packages)) {
    errors.push(`${name}: needs a "packages" map`);
    return errors;
  }
  const entries = Object.entries(rule.packages);
  if (entries.length === 0) errors.push(`${name}: "packages" must list at least one package`);
  for (const [pkg, budget] of entries) {
    if (!budget || typeof budget !== 'object') {
      errors.push(`${name}: package ${pkg} budget must be an object`);
      continue;
    }
    if (!Number.isInteger(budget.maxFiles) || budget.maxFiles < 1)
      errors.push(`${name}: package ${pkg} maxFiles must be a positive integer`);
    if (!Number.isInteger(budget.maxTokens) || budget.maxTokens < 1)
      errors.push(`${name}: package ${pkg} maxTokens must be a positive integer`);
  }
  return errors;
}

export function judgePackageBudgets(root, rule) {
  const errors = [];
  for (const [pkg, budget] of Object.entries(rule.packages)) {
    const { files, tokens } = measurePackageBudget(root, pkg);
    if (files > budget.maxFiles)
      errors.push(
        `[${rule.id}] ${pkg}: ${files} non-test source files exceeds ceiling ${budget.maxFiles}. ${rule.fix}`,
      );
    if (tokens > budget.maxTokens)
      errors.push(
        `[${rule.id}] ${pkg}: ${tokens} comment-free AST tokens exceeds ceiling ${budget.maxTokens}. ${rule.fix}`,
      );
  }
  return errors;
}

export function packageBudgetRelaxations(base, head) {
  const was = base?.rules.find((rule) => rule.kind === 'package-budgets');
  if (!was) return [];
  const rule = head.rules.find((item) => item.id === was.id);
  if (!rule) return [`rule ${was.id} removed`];
  const found = [];
  for (const [pkg, before] of Object.entries(was.packages ?? {})) {
    const after = rule.packages?.[pkg];
    if (!after) {
      found.push(`rule ${was.id} package ${pkg} removed`);
      continue;
    }
    if (after.maxFiles > before.maxFiles)
      found.push(`rule ${was.id} ${pkg} maxFiles raised from ${before.maxFiles} to ${after.maxFiles}`);
    if (after.maxTokens > before.maxTokens)
      found.push(`rule ${was.id} ${pkg} maxTokens raised from ${before.maxTokens} to ${after.maxTokens}`);
  }
  return found;
}
