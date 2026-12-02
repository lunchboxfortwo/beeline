// Scans server test files to find tests that read source code as text.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testPattern = /\.test\.[cm]?[jt]sx?$/;

const readCalls = new Set([
  'readFileSync',
  'readFile',
  'readdirSync',
  'readdir',
  'globSync',
  'glob',
  'opendirSync',
  'opendir',
]);

const codePathText = /(?:^|[^\w])(?:[\w.-]*\/)*[\w.-]*\.(?:[cm]?[jt]sx?)$/;
const codeExtensionText = /^\.(?:[cm]?[jt]sx?)$/;
const codeExtensionRegExp = /\\\.(?:\[cm\]\?)?(?:\[jt\]|j|t)(?:sx\?|s|sx)?\b/;

function calleeName(ts, expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function moduleSpecifier(ts, node) {
  const parent = node.parent;
  if (!parent) return false;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) {
    return true;
  }
  if (ts.isExternalModuleReference(parent)) return true;
  if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return true;
  if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
    const callee = parent.expression.getText();
    return parent.expression.kind === ts.SyntaxKind.ImportKeyword
      || /^(?:require|vi\.(?:do)?(?:un)?mock|vi\.importActual|vi\.importMock)$/.test(callee);
  }
  return false;
}

function stringText(ts, node) {
  if (
    ts.isStringLiteralLike(node)
    || ts.isTemplateHead(node)
    || ts.isTemplateMiddle(node)
    || ts.isTemplateTail(node)
  ) {
    return node.text;
  }
  return undefined;
}

function collectCallNames(ts, root) {
  const calls = new Set();
  const walk = (node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(ts, node.expression);
      if (name) calls.add(name);
    }
    ts.forEachChild(node, walk);
  };
  walk(root);
  return calls;
}

function collectReadHelpers(ts, source) {
  const helpers = [];
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body && node.parameters.length > 0) {
      helpers.push({ name: node.name.text, calls: collectCallNames(ts, node.body) });
    } else if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      && node.initializer.body
      && node.initializer.parameters.length > 0
    ) {
      helpers.push({ name: node.name.text, calls: collectCallNames(ts, node.initializer.body) });
    } else if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.body && node.parameters.length > 0) {
      helpers.push({ name: node.name.text, calls: collectCallNames(ts, node.body) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  const readers = new Set(readCalls);
  let changed = true;
  while (changed) {
    changed = false;
    for (const helper of helpers) {
      if (readers.has(helper.name)) continue;
      for (const call of helper.calls) {
        if (readers.has(call)) {
          readers.add(helper.name);
          changed = true;
          break;
        }
      }
    }
  }
  return readers;
}

function insideReadCall(ts, node, readers) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isCallExpression(parent)) {
      const name = calleeName(ts, parent.expression);
      if (name && readers.has(name)) return true;
    }
    if (ts.isStatement(parent)) return false;
  }
  return false;
}

// True when a test reads files and either names a code file inside a read call
// or local read wrapper, filters a directory by code extension, or parses what
// it read with the TypeScript compiler.
export function readsSourceText(ts, fileName, text) {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const readers = collectReadHelpers(ts, source);
  let reads = false;
  let scansCode = false;
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(ts, node.expression);
      if (name && readCalls.has(name)) reads = true;
    }
    const value = stringText(ts, node);
    if (value !== undefined && !moduleSpecifier(ts, node)) {
      if (codeExtensionText.test(value) || (codePathText.test(value) && insideReadCall(ts, node, readers))) {
        scansCode = true;
      }
    }
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral && codeExtensionRegExp.test(node.text)) {
      scansCode = true;
    }
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === 'typescript'
      && !node.importClause?.isTypeOnly
    ) {
      scansCode = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return reads && scansCode;
}

export function serverTestFiles(root = repo) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(path);
      } else if (testPattern.test(entry.name)) {
        found.push(path);
      }
    }
  };
  walk('apps/server/src');
  return found.sort();
}

export function sourceTextTests(ts, root = repo) {
  return serverTestFiles(root).filter((file) => readsSourceText(ts, file, readFileSync(join(root, file), 'utf8')));
}
