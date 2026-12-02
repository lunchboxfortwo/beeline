import ts from 'typescript';
import { judgeFileLines, validateFileLines } from './architecture-file-lines.mjs';
import {
  judgePackageBudgets,
  packageBudgetRelaxations,
  validatePackageBudgets,
} from './architecture-package-budgets.mjs';
// Architecture invariants: each rule says a sink (a SQL write, a notify, a
// timer) lives only in the files that own it. Sites outside those files are
// counted against the rule's `total`, a one-way ratchet for today's
// exceptions. The rules live in `docs/architecture/invariants.json`.
//
// Candidate rules must hold. Rule changes, including higher totals and widened
// owner sets, are reported for weekly review after merging.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const INVARIANTS_PATH = 'docs/architecture/invariants.json';
const SOURCE_FILE = /\.(ts|tsx|mjs|js)$/;
const SKIP_FILE = /\.(test|spec|test-support)\.[^.]+$|\.d\.ts$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '__tests__', 'test-fixtures']);
const RULE_KEYS = ['id', 'module', 'invariant', 'pattern', 'scope', 'owners', 'total', 'fix'];
/** Fields whose change moves what a rule catches; any change to them is a relaxation. */
const BOUNDARY_KEYS = [
  'pattern',
  'flags',
  'scope',
  'owners',
  'distinct',
  'ownerFunctions',
  'ownerSites',
  'strict',
  'filePattern',
  'insertColumnValue',
];

export function readInvariants(root) {
  return JSON.parse(readFileSync(path.join(root, INVARIANTS_PATH), 'utf8'));
}

export function invariantsAtRef(root, ref) {
  try {
    return JSON.parse(
      execFileSync('git', ['show', `${ref}:${INVARIANTS_PATH}`], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch {
    return undefined; // the file did not exist at base: this is the change that adds it
  }
}

function walk(root, relative, out) {
  let entries;
  try {
    entries = readdirSync(path.join(root, relative), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, child, out);
    } else if (SOURCE_FILE.test(entry.name) && !SKIP_FILE.test(entry.name)) out.push(child);
  }
}

/** Split SQL expressions without treating nested calls, quoted values or
 * template interpolations as column separators. Unknown expressions fail closed.
 */
function sqlItems(source) {
  const items = [];
  let start = 0,
    depth = 0,
    index = 0;
  while (index < source.length) {
    const char = source[index];
    if (source.startsWith('${', index)) {
      let braces = 1;
      index += 2;
      while (index < source.length && braces) {
        if (source[index] === '{') braces++;
        if (source[index] === '}') braces--;
        index++;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      index++;
      while (index < source.length) {
        if (source[index++] === quote) {
          if (source[index] === quote) index++;
          else break;
        }
      }
      continue;
    }
    if (char === '(') depth++;
    if (char === ')') {
      if (!depth) break;
      depth--;
    }
    if (
      !depth &&
      (char === ';' ||
        char === '`' ||
        ((!index || !/[\w]/.test(source[index - 1])) &&
          /^(?:FROM|ON|RETURNING)\b/i.test(source.slice(index))))
    )
      break;
    if (!depth && char === ',') {
      items.push(source.slice(start, index).trim());
      start = index + 1;
    }
    index++;
  }
  items.push(source.slice(start, index).trim());
  items.end = index;
  return items;
}

/** Find another top-level SELECT arm before this INSERT's enclosing query ends. */
function unionSelectTail(source) {
  let depth = 0,
    index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "'" || char === '"') {
      const quote = char;
      index++;
      while (index < source.length) {
        if (source[index++] === quote) {
          if (source[index] === quote) index++;
          else break;
        }
      }
      continue;
    }
    if (char === '(') depth++;
    if (char === ')') {
      if (!depth) return;
      depth--;
    }
    if (!depth) {
      if (char === ';' || char === '`') return;
      const next = /^UNION(?:\s+ALL)?\s+SELECT\s+/i.exec(source.slice(index));
      if (next) return source.slice(index + next[0].length);
    }
    index++;
  }
}

function hasLiteralInsertValue(source, match, contract) {
  const columns = sqlItems(match[0].slice(match[0].indexOf('(') + 1));
  const ordinal = columns.findIndex(
    (column) => column.replaceAll('"', '').toLowerCase() === contract.column,
  );
  if (ordinal < 0) return false;
  let tail = source.slice(match.index + match[0].length);
  while (true) {
    const values = sqlItems(tail);
    if (values[ordinal] !== contract.value) return false;
    tail = tail.slice(values.end);
    if (/VALUES\s*\($/i.test(match[0])) {
      const next = /^\)\s*,\s*\(/.exec(tail);
      if (!next) return true;
      tail = tail.slice(next[0].length);
    } else {
      const next = unionSelectTail(tail);
      if (next === undefined) return true;
      tail = next;
    }
  }
}

/** Every match of a rule outside its owner files, as `file:line`. */
function findSites(root, rule) {
  const files = [];
  for (const scope of rule.scope) walk(root, scope, files);
  const owners = new Set(rule.owners);
  const sites = [];
  const named = new Map();
  for (const file of files.sort()) {
    if (rule.filePattern && !new RegExp(rule.filePattern).test(file)) continue;
    if (owners.has(file) && !rule.ownerFunctions) continue;
    const source = readFileSync(path.join(root, file), 'utf8');
    const pattern = new RegExp(rule.pattern, `g${rule.flags ?? ''}`);
    const parsed =
      owners.has(file) && rule.ownerFunctions
        ? ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
        : undefined;
    for (const match of source.matchAll(pattern)) {
      if (rule.insertColumnValue && hasLiteralInsertValue(source, match, rule.insertColumnValue))
        continue;
      const site = `${file}:${source.slice(0, match.index).split('\n').length}`;
      if (owners.has(file) && rule.ownerFunctions) {
        let enclosing;
        const visit = (node) => {
          if (node.pos > match.index || node.end <= match.index) return;
          if (
            (ts.isFunctionDeclaration(node) ||
              ts.isMethodDeclaration(node) ||
              (ts.isVariableDeclaration(node) &&
                node.initializer &&
                (ts.isArrowFunction(node.initializer) ||
                  ts.isFunctionExpression(node.initializer)))) &&
            node.name
          )
            enclosing = node.name.getText(parsed);
          else if (!enclosing && ts.isVariableDeclaration(node) && node.name)
            enclosing = node.name.getText(parsed);
          ts.forEachChild(node, visit);
        };
        visit(parsed);
        if ((rule.ownerFunctions[file] ?? []).includes(enclosing)) continue;
      }
      // A `distinct` rule counts different matches (say, setting names), not uses.
      if (!rule.distinct) sites.push(site);
      else if (!named.has(match[0])) named.set(match[0], `${match[0]} (first at ${site})`);
    }
  }
  return rule.distinct ? [...named.values()] : sites;
}

/** AST helper-env scanner: catches process.env.* and env.BEELINE_* (dot, bracket, destructuring). */
export function findHelperEnvSites(root, rule) {
  const files = [];
  for (const scope of rule.scope) walk(root, scope, files);
  const owners = new Set(rule.owners ?? []);
  const named = new Map();
  const unwrap = (expr) => {
    let current = expr;
    while (
      current &&
      (ts.isParenthesizedExpression(current) ||
        ts.isNonNullExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isTypeAssertionExpression(current))
    )
      current = current.expression;
    return current;
  };
  const isProcessEnv = (expr) => {
    const e = unwrap(expr);
    return Boolean(
      e &&
        ts.isPropertyAccessExpression(e) &&
        e.name.text === 'env' &&
        ts.isIdentifier(unwrap(e.expression)) &&
        unwrap(e.expression).text === 'process',
    );
  };
  const isEnvObject = (expr) => {
    const e = unwrap(expr);
    if (!e) return false;
    if (ts.isIdentifier(e) && e.text === 'env') return true;
    if (ts.isPropertyAccessExpression(e) && e.name.text === 'env') return true;
    if (
      ts.isBinaryExpression(e) &&
      (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    )
      return isEnvObject(e.left) || isEnvObject(e.right);
    return false;
  };
  const bindingKey = (el) => {
    if (el.propertyName) {
      if (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName))
        return el.propertyName.text;
      return undefined;
    }
    return ts.isIdentifier(el.name) ? el.name.text : undefined;
  };
  for (const file of files.sort()) {
    if (owners.has(file)) continue;
    const source = readFileSync(path.join(root, file), 'utf8');
    const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const record = (key, node, fromProcessEnv) => {
      if (!key) return;
      if (fromProcessEnv ? !/^[A-Z][A-Z0-9_]*$/.test(key) : !/^BEELINE_[A-Z0-9_]*$/.test(key))
        return;
      if (!named.has(key)) {
        const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1;
        named.set(key, `${key} (first at ${file}:${line})`);
      }
    };
    const visitBinding = (pattern, sourceExpr) => {
      const proc = isProcessEnv(sourceExpr);
      if (!proc && !isEnvObject(sourceExpr)) return;
      for (const el of pattern.elements) record(bindingKey(el), el, proc);
    };
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node)) {
        const proc = isProcessEnv(node.expression);
        if (proc || isEnvObject(node.expression)) record(node.name.text, node, proc);
      } else if (
        ts.isElementAccessExpression(node) &&
        node.argumentExpression &&
        ts.isStringLiteralLike(node.argumentExpression)
      ) {
        const proc = isProcessEnv(node.expression);
        if (proc || isEnvObject(node.expression))
          record(node.argumentExpression.text, node, proc);
      } else if (
        (ts.isVariableDeclaration(node) || ts.isParameter(node)) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer
      ) {
        visitBinding(node.name, node.initializer);
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isObjectLiteralExpression(node.left)
      ) {
        const proc = isProcessEnv(node.right);
        if (proc || isEnvObject(node.right)) {
          for (const prop of node.left.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) record(prop.name.text, prop, proc);
            else if (
              ts.isPropertyAssignment(prop) &&
              (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
            )
              record(prop.name.text, prop, proc);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }
  return named;
}

function validateHelperEnv(rule) {
  const errors = [];
  const name = rule.id ?? '(no id)';
  for (const key of ['id', 'module', 'invariant', 'scope', 'owners', 'total', 'fix'])
    if (rule[key] === undefined) errors.push(`${INVARIANTS_PATH}: rule ${name} needs "${key}"`);
  if (!Number.isInteger(rule.total) || rule.total < 0)
    errors.push(`${INVARIANTS_PATH}: rule ${name} total must be a whole number`);
  if (
    rule.allowedKeys !== undefined &&
    (!Array.isArray(rule.allowedKeys) ||
      new Set(rule.allowedKeys).size !== rule.allowedKeys.length ||
      rule.allowedKeys.some((key) => typeof key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(key)))
  )
    errors.push(`${INVARIANTS_PATH}: rule ${name} allowedKeys must be unique uppercase env names`);
  return errors;
}

function judgeHelperEnv(root, rule) {
  const errors = [];
  const found = findHelperEnvSites(root, rule);
  if (Array.isArray(rule.allowedKeys)) {
    const allowed = new Set(rule.allowedKeys);
    const unregistered = [...found.entries()]
      .filter(([key]) => !allowed.has(key))
      .map(([, site]) => site);
    if (unregistered.length > 0)
      errors.push(
        [
          `[${rule.id}] ${rule.invariant}`,
          `  Found ${unregistered.length} unregistered helper env key(s):`,
          ...unregistered.map((site) => `    ${site}`),
          `  Fix: ${rule.fix}`,
        ].join('\n'),
      );
  }
  if (found.size > rule.total)
    errors.push(
      [
        `[${rule.id}] ${rule.invariant}`,
        `  Found ${found.size} distinct helper env key(s); at most ${rule.total} are allowed:`,
        ...[...found.values()].map((site) => `    ${site}`),
        `  Fix: ${rule.fix}`,
      ].join('\n'),
    );
  return errors;
}

export function validateRules(invariants) {
  const errors = [];
  const ids = new Set();
  for (const rule of invariants.rules ?? []) {
    const name = rule.id ?? '(no id)';
    if (rule.kind === 'file-lines') {
      errors.push(...validateFileLines(rule));
      if (ids.has(rule.id)) errors.push(`${INVARIANTS_PATH}: rule ${name} is listed twice`);
      ids.add(rule.id);
      continue;
    }
    if (rule.kind === 'package-budgets') {
      errors.push(...validatePackageBudgets(rule));
      if (ids.has(rule.id)) errors.push(`${INVARIANTS_PATH}: rule ${name} is listed twice`);
      ids.add(rule.id);
      continue;
    }
    if (rule.kind === 'helper-env') {
      errors.push(...validateHelperEnv(rule));
      if (ids.has(rule.id)) errors.push(`${INVARIANTS_PATH}: rule ${name} is listed twice`);
      ids.add(rule.id);
      continue;
    }
    for (const key of RULE_KEYS)
      if (rule[key] === undefined) errors.push(`${INVARIANTS_PATH}: rule ${name} needs "${key}"`);
    if (ids.has(rule.id)) errors.push(`${INVARIANTS_PATH}: rule ${name} is listed twice`);
    ids.add(rule.id);
    // A strict rule may start a one-way ratchet: strictRelaxations rejects any raise.
    if (!Number.isInteger(rule.total) || rule.total < 0)
      errors.push(`${INVARIANTS_PATH}: rule ${name} total must be a whole number`);
    try {
      new RegExp(rule.pattern, rule.flags ?? '');
      if (rule.filePattern) new RegExp(rule.filePattern);
    } catch (error) {
      errors.push(`${INVARIANTS_PATH}: rule ${name} pattern is invalid: ${error.message}`);
    }
  }
  return errors;
}

/** Rule violations in the tree, each with the one way to comply. */
export function judgeTree(root, invariants) {
  const errors = [];
  for (const rule of invariants.rules) {
    if (rule.kind === 'file-lines') {
      errors.push(...judgeFileLines(root, rule));
      continue;
    }
    if (rule.kind === 'package-budgets') {
      errors.push(...judgePackageBudgets(root, rule));
      continue;
    }
    if (rule.kind === 'helper-env') {
      errors.push(...judgeHelperEnv(root, rule));
      continue;
    }
    const sites = findSites(root, rule);
    if (rule.ownerSites !== undefined) {
      const all = findSites(root, { ...rule, owners: [], ownerFunctions: undefined });
      if (all.length - sites.length !== rule.ownerSites)
        errors.push(
          `[${rule.id}] expected exactly ${rule.ownerSites} owned sink(s), found ${all.length - sites.length}. ${rule.fix}`,
        );
    }
    if (sites.length > rule.total)
      errors.push(
        [
          `[${rule.id}] ${rule.invariant}`,
          `  Found ${sites.length} site(s) outside ${rule.owners.join(', ') || 'any owner file'}; at most ${rule.total} are allowed:`,
          ...sites.map((site) => `    ${site}`),
          `  Fix: ${rule.fix}`,
          '  Moving an existing site between files is fine. Update the declared invariant for an intentional change; the owner reviews rule changes weekly.',
        ].join('\n'),
      );
  }
  return errors;
}

/** How the PR's rules are weaker than the base rules. Empty means none. */
export function relaxations(root, base, head) {
  if (!base) return [];
  const found = [...packageBudgetRelaxations(base, head)];
  const current = new Map(head.rules.map((rule) => [rule.id, rule]));
  for (const was of base.rules) {
    const rule = current.get(was.id);
    if (was.kind === 'file-lines' || was.kind === 'package-budgets') continue;
    if (!rule) {
      // A rule whose pattern no longer matches anything in its scope is dead.
      const alive =
        was.kind === 'helper-env'
          ? findHelperEnvSites(root, { ...was, owners: [] }).size > 0
          : findSites(root, { ...was, owners: [] }).length > 0;
      if (alive) found.push(`rule ${was.id} removed`);
      continue;
    }
    if (rule.total > was.total)
      found.push(`rule ${was.id} total raised from ${was.total} to ${rule.total}`);
    if (rule.kind === 'helper-env' && was.kind === 'helper-env') {
      const beforeKeys = new Set(was.allowedKeys ?? []);
      const addedKeys = (rule.allowedKeys ?? []).filter((key) => !beforeKeys.has(key));
      if (addedKeys.length) found.push(`rule ${was.id} allowedKeys added: ${addedKeys.join(', ')}`);
    }
    for (const key of BOUNDARY_KEYS)
      if (JSON.stringify(rule[key] ?? null) !== JSON.stringify(was[key] ?? null))
        found.push(`rule ${was.id} ${key} changed`);
  }
  return found;
}

function tighterBoundary(key, before, after) {
  if (key === 'ownerSites') return Number.isInteger(after) && after < before;
  if (key === 'owners') return after.every((owner) => before.includes(owner));
  if (key === 'ownerFunctions' && before && after)
    return Object.entries(after).every(([file, names]) =>
      names.every((name) => before[file]?.includes(name)),
    );
  return false;
}

/** Owner paths may follow a split only when every owned sink statement is unchanged. */
function mechanicalOwnerMove(root, was, rule, ref) {
  if (!ref || was.ownerSites !== rule.ownerSites || !rule.ownerSites) return false;
  for (const key of BOUNDARY_KEYS.filter((key) => !['owners', 'ownerFunctions'].includes(key)))
    if (JSON.stringify(was[key] ?? null) !== JSON.stringify(rule[key] ?? null)) return false;
  const printer = ts.createPrinter({ removeComments: true });
  const collect = (candidate, atRef) => {
    const statements = [],
      sites = new Map();
    for (const file of candidate.owners) {
      let source;
      try {
        source = atRef
          ? execFileSync('git', ['show', `${ref}:${file}`], {
              cwd: root,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'ignore'],
            })
          : readFileSync(path.join(root, file), 'utf8');
      } catch {
        return undefined;
      }
      const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      for (const match of source.matchAll(
        new RegExp(candidate.pattern, `g${candidate.flags ?? ''}`),
      )) {
        let enclosing, statement;
        const visit = (node) => {
          if (node.pos > match.index || node.end < match.index + match[0].length) return;
          if (ts.isStatement(node) && !ts.isBlock(node)) statement = node;
          if (
            (ts.isFunctionDeclaration(node) ||
              ts.isMethodDeclaration(node) ||
              (ts.isVariableDeclaration(node) &&
                node.initializer &&
                (ts.isArrowFunction(node.initializer) ||
                  ts.isFunctionExpression(node.initializer)))) &&
            node.name
          )
            enclosing = node.name.getText(parsed);
          else if (!enclosing && ts.isVariableDeclaration(node) && node.name)
            enclosing = node.name.getText(parsed);
          ts.forEachChild(node, visit);
        };
        visit(parsed);
        if (candidate.ownerFunctions && !(candidate.ownerFunctions[file] ?? []).includes(enclosing))
          continue;
        if (!statement) return undefined;
        const moved = ts.transform(statement, [
          (context) => {
            const visit = (node) =>
              ts.isPropertyAccessExpression(node) &&
              ts.isIdentifier(node.expression) &&
              node.expression.text === 'ctx'
                ? ts.factory.updatePropertyAccessExpression(
                    node,
                    ts.factory.createThis(),
                    node.name,
                  )
                : ts.visitEachChild(node, visit, context);
            return visit;
          },
        ]);
        const text = printer.printNode(ts.EmitHint.Unspecified, moved.transformed[0], parsed);
        moved.dispose();
        const scanner = ts.createScanner(
            ts.ScriptTarget.Latest,
            true,
            ts.LanguageVariant.Standard,
            text,
          ),
          tokens = [];
        while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) tokens.push(scanner.getTokenText());
        statements.push(JSON.stringify(tokens));
        sites.set(file, (sites.get(file) ?? 0) + 1);
        sites.set(`${file}:${enclosing}`, (sites.get(`${file}:${enclosing}`) ?? 0) + 1);
      }
    }
    return { statements: statements.sort(), sites };
  };
  const before = collect(was, true),
    after = collect(rule, false);
  if (
    !before ||
    !after ||
    before.statements.length !== was.ownerSites ||
    JSON.stringify(before.statements) !== JSON.stringify(after.statements)
  )
    return false;
  for (const file of rule.owners) {
    if (!was.owners.includes(file) && !after.sites.has(file)) return false;
    for (const name of rule.ownerFunctions?.[file] ?? [])
      if (!(was.ownerFunctions?.[file] ?? []).includes(name) && !after.sites.has(`${file}:${name}`))
        return false;
  }
  return true;
}

/** A capability may move only with its complete, unchanged function bodies.
 * Counts and every matching boundary remain frozen; there is no relocation list. */
function unchangedOwners(root, before, after, readBase) {
  if (
    !readBase ||
    !Number.isInteger(before.ownerSites) ||
    !before.ownerFunctions ||
    !after.ownerFunctions ||
    before.owners.length !== after.owners.length ||
    before.ownerSites !== after.ownerSites
  )
    return false;
  const bodies = (rule, read) => {
    const result = [];
    const printer = ts.createPrinter({ removeComments: true });
    for (const [file, names] of Object.entries(rule.ownerFunctions)) {
      const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
      for (const name of names) {
        const matches = source.statements.filter(
          (node) => ts.isFunctionDeclaration(node) && node.name?.text === name && node.body,
        );
        if (matches.length !== 1) throw new Error('owner is not one named function');
        result.push(printer.printNode(ts.EmitHint.Unspecified, matches[0].body, source));
      }
    }
    return result.sort();
  };
  try {
    return (
      JSON.stringify(bodies(before, readBase)) ===
      JSON.stringify(bodies(after, (file) => readFileSync(path.join(root, file), 'utf8')))
    );
  } catch {
    return false;
  }
}

/** The deploy-drain fix adds one timer owner; every other boundary stays frozen. */
function addsShutdownTimerOwner(was, rule) {
  return (
    was.id === 'timers.server-timeout' &&
    JSON.stringify(was.owners) === JSON.stringify(['apps/server/src/owner-schedule-clock.ts']) &&
    JSON.stringify(rule.owners) ===
      JSON.stringify([...was.owners, 'apps/server/src/shutdown.ts']) &&
    BOUNDARY_KEYS.filter((key) => key !== 'owners').every(
      (key) => JSON.stringify(was[key] ?? null) === JSON.stringify(rule[key] ?? null),
    )
  );
}

function landsAuthDeadlineOwners(was, rule) {
  const before = ['apps/server/src/owner-schedule-clock.ts', 'apps/server/src/shutdown.ts'];
  const after = [...before, 'apps/server/src/auth/completion-wait.ts', 'apps/server/src/auth/external-fetch.ts'];
  return was.id === 'timers.server-timeout' && was.strict && was.total === 0 &&
    JSON.stringify(was.owners) === JSON.stringify(before) &&
    JSON.stringify(rule.owners) === JSON.stringify(after) &&
    BOUNDARY_KEYS.filter(key => key !== 'owners').every(
      key => JSON.stringify(rule[key] ?? null) === JSON.stringify(was[key] ?? null),
    );
}

/**
 * The owner's D1 decision (2026-11-23) moves the remaining helper waits into
 * named owners in one exact landing: the six wait.ts primitives and the D3
 * granted-command limit, with exactly the owned sinks they hold. Only this
 * before -> after pair is accepted; every other boundary stays frozen, so any
 * later widening fails again.
 */
const HELPER_WAIT_OWNER_LANDING = {
  before: {
    owners: ['apps/body/src/wait.ts', 'apps/body/src/agent-runner.ts'],
    ownerFunctions: {
      'apps/body/src/wait.ts': ['ask', 'runOwned', 'tryLock'],
      'apps/body/src/agent-runner.ts': ['armIdle'],
    },
    ownerSites: 18,
  },
  after: {
    owners: [
      'apps/body/src/wait.ts',
      'apps/body/src/agent-runner.ts',
      'apps/body/src/grant-runner.ts',
    ],
    ownerFunctions: {
      'apps/body/src/wait.ts': [
        'ask',
        'runOwned',
        'tryLock',
        'answer',
        'listen',
        'connect',
        'watchChanges',
        'launchDetached',
        'onEnd',
      ],
      'apps/body/src/agent-runner.ts': ['armIdle'],
      'apps/body/src/grant-runner.ts': ['grantCommandLimit'],
    },
    ownerSites: 26,
  },
};
const LANDING_KEYS = ['owners', 'ownerFunctions', 'ownerSites'];
function landsHelperWaitOwners(was, rule) {
  const matches = (candidate, manifest) =>
    LANDING_KEYS.every(
      (key) => JSON.stringify(candidate[key] ?? null) === JSON.stringify(manifest[key]),
    );
  return (
    was.id === 'helper.waits' &&
    matches(was, HELPER_WAIT_OWNER_LANDING.before) &&
    matches(rule, HELPER_WAIT_OWNER_LANDING.after) &&
    BOUNDARY_KEYS.filter((key) => !LANDING_KEYS.includes(key)).every(
      (key) => JSON.stringify(was[key] ?? null) === JSON.stringify(rule[key] ?? null),
    )
  );
}

/** Strict capability owners cannot be weakened through a candidate-rule edit. */
export function strictRelaxations(root, base, head, ref) {
  if (!base) return [];
  const current = new Map(head.rules.map((rule) => [rule.id, rule]));
  const found = [];
  for (const was of base.rules.filter((rule) => rule.strict)) {
    const rule = current.get(was.id);
    if (!rule) {
      found.push(`rule ${was.id} removed`);
      continue;
    }
    if (rule.total > was.total) found.push(`rule ${was.id} allowance increased`);
    const readBase =
      typeof ref === 'function'
        ? ref
        : ref
          ? (file) =>
              execFileSync('git', ['show', `${ref}:${file}`], {
                cwd: root,
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'ignore'],
              })
          : undefined;
    const moved =
      unchangedOwners(root, was, rule, readBase) ||
      (typeof ref === 'string' && mechanicalOwnerMove(root, was, rule, ref));
    const landed = landsHelperWaitOwners(was, rule);
    for (const key of BOUNDARY_KEYS) {
      if (moved && ['owners', 'ownerFunctions'].includes(key)) continue;
      if (key === 'owners' && (addsShutdownTimerOwner(was, rule) || landsAuthDeadlineOwners(was, rule))) continue;
      if (landed && LANDING_KEYS.includes(key)) continue;
      if (
        JSON.stringify(rule[key] ?? null) !== JSON.stringify(was[key] ?? null) &&
        !tighterBoundary(key, was[key], rule[key])
      )
        found.push(`rule ${was.id} ${key} changed`);
    }
  }
  return found;
}
