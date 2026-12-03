import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkModuleSimplicity,
  MODULE_SIMPLICITY_BASELINE_PATH,
  MODULE_SIMPLICITY_DEFAULTS,
} from './architecture-module-simplicity.mjs';
import { measureModuleSimplicity } from './architecture-module-simplicity-metrics.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CHECK_ARCH_BIN = path.join(REPO_ROOT, 'packages/scripts/check-architecture.mjs');

function makeLinesFile(totalLines, statementLines = totalLines, commentLines = 0) {
  const lines = [];
  for (let i = 0; i < commentLines; i++) lines.push(`// padding comment ${i}`);
  const remaining = totalLines - commentLines;
  for (let i = 0; i < remaining; i++) {
    lines.push(i < statementLines ? `export const v${i} = ${i};` : '');
  }
  return `${lines.join('\n')}\n`;
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function git(root, ...args) {
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function runCheckArch(root, base) {
  const args = [CHECK_ARCH_BIN, '--root', root];
  if (base) args.push('--base', base);
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

function createFixtureRepo({ files, baselineFiles }) {
  const root = mkdtempSync(path.join(tmpdir(), 'module-simplicity-'));
  writeRel(root, 'docs/architecture/invariants.json', JSON.stringify({ rules: [] }));
  writeRel(root, 'docs/architecture/machine-connection-sinks.json', '{}');
  writeRel(
    root,
    MODULE_SIMPLICITY_BASELINE_PATH,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        defaults: { ...MODULE_SIMPLICITY_DEFAULTS },
        files: baselineFiles,
      },
      null,
      2,
    )}\n`,
  );
  for (const [relPath, content] of Object.entries(files)) {
    writeRel(root, relPath, content);
  }
  git(root, 'init', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'base');
  return root;
}

describe('architecture-module-simplicity', () => {
  it('verifies the real repository baseline exists and passes with zero errors', () => {
    const baselineFile = path.join(REPO_ROOT, MODULE_SIMPLICITY_BASELINE_PATH);
    assert.equal(existsSync(baselineFile), true, 'baseline file must exist in repository');
    assert.deepEqual(checkModuleSimplicity(REPO_ROOT), []);
  });

  it('skips synthetic --root fixtures that have no baseline at root or base', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'module-simplicity-synthetic-'));
    try {
      writeRel(root, 'docs/architecture/invariants.json', JSON.stringify({ rules: [] }));
      writeRel(root, 'docs/architecture/machine-connection-sinks.json', '{}');
      writeRel(root, 'apps/server/src/big.ts', makeLinesFile(650));
      const res = runCheckArch(root);
      assert.equal(res.status, 0, res.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects new >600-line files, expanded <=600-line files, and legacy line/statement growth', () => {
    const legacySource = makeLinesFile(750, 200, 550);
    const legacyMetrics = measureModuleSimplicity('apps/server/src/legacy.ts', legacySource);
    assert.equal(legacyMetrics.lines, 750);
    assert.equal(legacyMetrics.statements, 200);

    const root = createFixtureRepo({
      files: {
        'apps/server/src/small.ts': makeLinesFile(590),
        'apps/server/src/legacy.ts': legacySource,
      },
      baselineFiles: {
        'apps/server/src/legacy.ts': {
          maxLines: 750,
          maxStatements: 200,
        },
      },
    });

    try {
      // Clean baseline passes
      const clean = runCheckArch(root, 'HEAD');
      assert.equal(clean.status, 0, clean.stderr);

      // (a) New 601-line file fails
      writeRel(root, 'apps/server/src/brand-new.ts', makeLinesFile(601));
      const newFile = runCheckArch(root, 'HEAD');
      assert.equal(newFile.status, 1);
      assert.match(newFile.stderr, /brand-new\.ts: 601 lines exceeds ceiling 600/);
      unlinkSync(path.join(root, 'apps/server/src/brand-new.ts'));

      // (b) Existing <= 600-line file expanded to 601 lines fails
      writeRel(root, 'apps/server/src/small.ts', makeLinesFile(601));
      const expandedSmall = runCheckArch(root, 'HEAD');
      assert.equal(expandedSmall.status, 1);
      assert.match(expandedSmall.stderr, /small\.ts: 601 lines exceeds ceiling 600/);
      writeRel(root, 'apps/server/src/small.ts', makeLinesFile(590));

      // (c) Baselined 750-line file expanded to 751 lines fails
      writeRel(root, 'apps/server/src/legacy.ts', makeLinesFile(751, 200, 551));
      const expandedLegacy = runCheckArch(root, 'HEAD');
      assert.equal(expandedLegacy.status, 1);
      assert.match(expandedLegacy.stderr, /legacy\.ts: 751 lines exceeds ceiling 750/);

      // (d) Baselined 750-line file shaving comments to add statements past maxStatements fails
      writeRel(root, 'apps/server/src/legacy.ts', makeLinesFile(750, 205, 545));
      const shavedComments = runCheckArch(root, 'HEAD');
      assert.equal(shavedComments.status, 1);
      assert.match(shavedComments.stderr, /legacy\.ts: 205 statements exceeds ceiling 200/);

      // Shrinking a baselined legacy file passes without editing the baseline
      writeRel(root, 'apps/server/src/legacy.ts', makeLinesFile(720, 190, 530));
      const shrunk = runCheckArch(root, 'HEAD');
      assert.equal(shrunk.status, 0, shrunk.stderr);

      // (e) Commit the shrink to HEAD (720 lines) without editing baseline; growing to 725 fails live --base ratchet
      git(root, 'add', 'apps/server/src/legacy.ts');
      git(root, 'commit', '-m', 'shrink legacy without touching baseline');
      writeRel(root, 'apps/server/src/legacy.ts', makeLinesFile(725, 190, 535));
      const regrown = runCheckArch(root, 'HEAD');
      assert.equal(regrown.status, 1);
      assert.match(regrown.stderr, /legacy\.ts: 725 lines exceeds ceiling 720/);

      // Deleting a baselined legacy file passes without editing the baseline
      unlinkSync(path.join(root, 'apps/server/src/legacy.ts'));
      const deleted = runCheckArch(root, 'HEAD');
      assert.equal(deleted.status, 0, deleted.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects crammed sibling statements while permitting single-line if guards', () => {
    const root = createFixtureRepo({
      files: {
        'apps/server/src/guard.ts': [
          'export function check(ready: boolean, value: number) {',
          '  if (ready) return value;',
          '  return 0;',
          '}',
          '',
        ].join('\n'),
      },
      baselineFiles: {},
    });

    try {
      assert.equal(runCheckArch(root, 'HEAD').status, 0);

      writeRel(
        root,
        'apps/server/src/guard.ts',
        ['export function check() {', '  const a = 1; const b = 2;', '  return a + b;', '}', ''].join(
          '\n',
        ),
      );
      const crammed = runCheckArch(root, 'HEAD');
      assert.equal(crammed.status, 1);
      assert.match(crammed.stderr, /guard\.ts: 1 line\(s\) with multiple sibling statements/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects >12 React hook state/effect calls per module while allowing 12', () => {
    const makeHooks = (count) => {
      const hooks = ['useState', 'useReducer', 'useEffect', 'useLayoutEffect'];
      const calls = Array.from({ length: count }, (_, i) => `  ${hooks[i % 4]}(() => {});`);
      return `export function Screen() {\n${calls.join('\n')}\n  return null;\n}\n`;
    };

    const root = createFixtureRepo({
      files: {
        'apps/mobile/sources/screen.tsx': makeHooks(12),
      },
      baselineFiles: {},
    });

    try {
      assert.equal(runCheckArch(root, 'HEAD').status, 0);

      writeRel(root, 'apps/mobile/sources/screen.tsx', makeHooks(13));
      const tooManyHooks = runCheckArch(root, 'HEAD');
      assert.equal(tooManyHooks.status, 1);
      assert.match(tooManyHooks.stderr, /screen\.tsx: 13 React hook state\/effect calls.*exceeds ceiling 12/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects >16 input props via positional, destructuring, inline type, local interface/type/intersection, and imported-type body access', () => {
    const names = (n) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
    const root = createFixtureRepo({
      files: {
        'apps/server/src/inputs.ts': `export function ok({ ${names(16).join(', ')} }: Record<string, number>) {\n  return p1;\n}\n`,
      },
      baselineFiles: {},
    });

    const cases = [
      {
        label: 'positional parameters',
        code: `export function widePos(${names(17).join(', ')}) {\n  return p1;\n}\n`,
      },
      {
        label: 'destructured parameter',
        code: `export function wideDestruct({ ${names(17).join(', ')} }: any) {\n  return p1;\n}\n`,
      },
      {
        label: 'inline TypeLiteralNode',
        code: `export function wideInline(opts: { ${names(17).map((n) => `${n}: number`).join('; ')} }) {\n  return opts.p1;\n}\n`,
      },
      {
        label: 'same-file interface & intersection bag',
        code: [
          `interface BaseBag { ${names(9).map((n) => `${n}: number`).join('; ')} }`,
          `type ExtraBag = { ${names(17).slice(9).map((n) => `${n}: number`).join('; ')} };`,
          'type GodContext = BaseBag & ExtraBag;',
          'export function wideInterface(ctx: GodContext) {',
          '  return ctx.p1;',
          '}',
          '',
        ].join('\n'),
      },
      {
        label: 'imported-type body accesses plus destructuring',
        code: [
          "import type { ExternalBag } from './external';",
          'export function wideImported(ctx: ExternalBag) {',
          `  const { ${names(6).join(', ')} } = ctx;`,
          ...names(17)
            .slice(6)
            .map((n) => `  void ctx.${n};`),
          '  return p1;',
          '}',
          '',
        ].join('\n'),
      },
    ];

    try {
      assert.equal(runCheckArch(root, 'HEAD').status, 0);

      for (const testCase of cases) {
        writeRel(root, 'apps/server/src/inputs.ts', testCase.code);
        const res = runCheckArch(root, 'HEAD');
        assert.equal(res.status, 1, `expected failure for ${testCase.label}`);
        assert.match(
          res.stderr,
          /inputs\.ts: 17 input properties.*exceeds ceiling 16/,
          testCase.label,
        );
      }

      // Shadowed inner parameter with same name must not count toward outer param accesses
      const shadowed = [
        "import type { ExternalBag } from './external';",
        'export function okShadow(ctx: ExternalBag) {',
        ...names(10).map((n) => `  void ctx.${n};`),
        '  const inner = (ctx: Record<string, number>) => {',
        ...names(17)
          .slice(10)
          .map((n) => `    void ctx.${n};`),
        '  };',
        '  return inner;',
        '}',
        '',
      ].join('\n');
      writeRel(root, 'apps/server/src/inputs.ts', shadowed);
      assert.equal(runCheckArch(root, 'HEAD').status, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('resolves type aliases and interfaces in lexical scope without cross-scope shadowing or merging', () => {
    const props = (prefix, count) =>
      Array.from({ length: count }, (_, i) => `${prefix}${i}: number`).join('; ');
    const root = createFixtureRepo({
      files: {
        'apps/server/src/scoped.ts': 'export const ok = 1;\n',
      },
      baselineFiles: {},
    });

    try {
      // Unrelated function with a local `type Context = { small: number }` must not hide top-level 17-prop `Context`
      writeRel(
        root,
        'apps/server/src/scoped.ts',
        [
          `type Context = { ${props('p', 17)} };`,
          'export function run(ctx: Context) {',
          '  return ctx.p0;',
          '}',
          'export function unrelated() {',
          '  type Context = { small: number };',
          '  const useLocal = (ctx: Context) => ctx.small;',
          '  return useLocal({ small: 1 });',
          '}',
          '',
        ].join('\n'),
      );
      const shadowedAlias = runCheckArch(root, 'HEAD');
      assert.equal(shadowedAlias.status, 1);
      assert.match(shadowedAlias.stderr, /scoped\.ts: 17 input properties \(run at line 2\)/);

      // Same-named interfaces in unrelated local scopes must not merge together
      writeRel(
        root,
        'apps/server/src/scoped.ts',
        [
          'export function first() {',
          `  interface Props { ${props('a', 10)} }`,
          '  return (p: Props) => p.a0;',
          '}',
          'export function second() {',
          `  interface Props { ${props('b', 10)} }`,
          '  return (p: Props) => p.b0;',
          '}',
          '',
        ].join('\n'),
      );
      const separateInterfaces = runCheckArch(root, 'HEAD');
      assert.equal(separateInterfaces.status, 0, separateInterfaces.stderr);

      // Same-scope declaration merging still combines interface members
      writeRel(
        root,
        'apps/server/src/scoped.ts',
        [
          `interface Merged { ${props('a', 9)} }`,
          `interface Merged { ${props('b', 8)} }`,
          'export function useMerged(m: Merged) {',
          '  return m.a0;',
          '}',
          '',
        ].join('\n'),
      );
      const mergedInterfaces = runCheckArch(root, 'HEAD');
      assert.equal(mergedInterfaces.status, 1);
      assert.match(mergedInterfaces.stderr, /scoped\.ts: 17 input properties \(useMerged at line 3\)/);

      // Unbraced switch clauses share one CaseBlock scope in TypeScript
      writeRel(
        root,
        'apps/server/src/scoped.ts',
        [
          'export function pick(kind: number) {',
          '  switch (kind) {',
          '    case 0:',
          `      type Context = { ${props('p', 17)} };`,
          '      return null;',
          '    default:',
          '      return (ctx: Context) => ctx.p0;',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      const crossClause = runCheckArch(root, 'HEAD');
      assert.equal(crossClause.status, 1);
      assert.match(crossClause.stderr, /scoped\.ts: 17 input properties \(function at line 7\)/);

      // Explicit braced blocks inside a switch clause remain isolated from sibling clauses
      writeRel(
        root,
        'apps/server/src/scoped.ts',
        [
          'type Context = { small: number };',
          'export function pickBraced(kind: number) {',
          '  switch (kind) {',
          '    case 0: {',
          `      type Context = { ${props('p', 17)} };`,
          '      const unused: Context | null = null;',
          '      return unused;',
          '    }',
          '    default:',
          '      return (ctx: Context) => ctx.small;',
          '  }',
          '}',
          '',
        ].join('\n'),
      );
      const bracedClause = runCheckArch(root, 'HEAD');
      assert.equal(bracedClause.status, 0, bracedClause.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('hard-fails CI if the baseline is deleted, adds a new file, or raises any ceiling above --base', () => {
    const legacySource = makeLinesFile(700, 150, 550);
    const root = createFixtureRepo({
      files: {
        'apps/server/src/legacy.ts': legacySource,
        'apps/server/src/clean.ts': 'export const ok = 1;\n',
      },
      baselineFiles: {
        'apps/server/src/legacy.ts': {
          maxLines: 700,
          maxStatements: 150,
          maxCrammedLines: 1,
          maxHookStateCalls: 14,
          maxInputProps: 20,
        },
      },
    });

    const baselineFull = path.join(root, MODULE_SIMPLICITY_BASELINE_PATH);
    const writeBaseline = (filesObj) =>
      writeFileSync(
        baselineFull,
        `${JSON.stringify(
          { schemaVersion: 1, defaults: { ...MODULE_SIMPLICITY_DEFAULTS }, files: filesObj },
          null,
          2,
        )}\n`,
      );

    try {
      // 1. Deleting the baseline fails closed
      unlinkSync(baselineFull);
      const deleted = runCheckArch(root, 'HEAD');
      assert.equal(deleted.status, 1);
      assert.match(deleted.stderr, /module-simplicity-baseline\.json was deleted/);

      // 2. Adding a new file to the baseline fails
      writeBaseline({
        'apps/server/src/legacy.ts': {
          maxLines: 700,
          maxStatements: 150,
          maxCrammedLines: 1,
          maxHookStateCalls: 14,
          maxInputProps: 20,
        },
        'apps/server/src/clean.ts': { maxLines: 650, maxStatements: 50 },
      });
      const addedFile = runCheckArch(root, 'HEAD');
      assert.equal(addedFile.status, 1);
      assert.match(addedFile.stderr, /adding new file "apps\/server\/src\/clean\.ts"/);

      // 3. Raising any ceiling on an existing baseline entry fails
      for (const [key, raised] of [
        ['maxLines', 701],
        ['maxStatements', 151],
        ['maxCrammedLines', 2],
        ['maxHookStateCalls', 15],
        ['maxInputProps', 21],
      ]) {
        writeBaseline({
          'apps/server/src/legacy.ts': {
            maxLines: 700,
            maxStatements: 150,
            maxCrammedLines: 1,
            maxHookStateCalls: 14,
            maxInputProps: 20,
            [key]: raised,
          },
        });
        const raisedRes = runCheckArch(root, 'HEAD');
        assert.equal(raisedRes.status, 1, `raising ${key} should fail`);
        assert.match(raisedRes.stderr, new RegExp(`raised ${key}`), key);
      }

      // 4. Lowering a ceiling passes (when file satisfies the lower ceiling)
      writeRel(root, 'apps/server/src/legacy.ts', makeLinesFile(650, 140, 510));
      writeBaseline({
        'apps/server/src/legacy.ts': {
          maxLines: 650,
          maxStatements: 140,
        },
      });
      const tightened = runCheckArch(root, 'HEAD');
      assert.equal(tightened.status, 0, tightened.stderr);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('fails the CI architecture command for competing chat layout and scroll owners', () => {
  const root = createFixtureRepo({ files: {}, baselineFiles: {} });
  try {
    writeRel(root, 'apps/mobile/sources/buzz/room-example.ts', [
      'useLayoutEffect(update)',
      'for (const row of rowNodesRef.current.values()) row.getBoundingClientRect()',
      'node.scrollTop = 0',
    ].join('\n'));
    const result = runCheckArch(root, 'HEAD');
    assert.equal(result.status, 1);
    for (const rule of ['layout effect without dependencies', 'row measurement loop', 'imperative scroll'])
      assert.ok(result.stderr.includes(rule), result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
