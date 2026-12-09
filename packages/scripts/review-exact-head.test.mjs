import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { reviewExactHead, reuseReviewDependencies } from './review-exact-head.mjs';

test('RUBY-15: exact-head bootstrap accepts workspace source entries and builds shared packages before consumers', () => {
  const base = new URL('../../.beeline-proof/', import.meta.url);
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base.pathname, 'review-bootstrap-'));
  const sha = 'a'.repeat(40);
  const mobile = JSON.parse(readFileSync(new URL('../../apps/mobile/package-lock.json', import.meta.url)));
  assert(Object.keys(mobile.packages).some(path => path.startsWith('../../packages/')));
  const commands = [];
  try {
    mkdirSync(join(directory, 'apps/mobile'), { recursive: true });
    writeFileSync(join(directory, 'package-lock.json'), JSON.stringify({ packages: {} }));
    writeFileSync(join(directory, 'apps/mobile/package-lock.json'), JSON.stringify(mobile));
    const result = reviewExactHead([sha, '--typecheck', '@beeline/mobile'], {
      makeTemp: () => directory,
      git: args => ({ status: 0, stdout: args[0] === 'rev-parse' ? sha : '', stderr: '' }),
      reuse: () => false,
      run: (command, args) => { commands.push({ command, args }); return { status: 0 }; },
      log: () => {},
    });
    assert.equal(result.ok, true, JSON.stringify(result.failed));
    const build = commands.find(step => step.args[0] === 'run' && step.args[1] === 'build');
    assert(build.args.indexOf('@beeline/api-contract') < build.args.indexOf('@beeline/body'));
    assert(build.args.includes('@beeline/api-contract'));
    const sourceRoot = join(directory, 'source'), targetRoot = join(directory, 'target');
    const sourceMobile = join(sourceRoot, 'apps/mobile'), targetMobile = join(targetRoot, 'apps/mobile');
    const sourcePackage = join(sourceRoot, 'packages/api-contract'), targetPackage = join(targetRoot, 'packages/api-contract');
    const scope = join(sourceMobile, 'node_modules/@beeline');
    for (const path of [scope, sourcePackage, targetPackage, targetMobile]) mkdirSync(path, { recursive: true });
    const lock = JSON.stringify({ packages: { 'node_modules/@beeline/api-contract': { link: true, resolved: '../../packages/api-contract' } } });
    for (const path of [sourceMobile, targetMobile]) writeFileSync(join(path, 'package-lock.json'), lock);
    const key = createHash('sha256').update(`v2\0${process.platform}\0${process.arch}\0${process.versions.modules}\0`)
      .update(lock).digest('hex').slice(0, 32);
    writeFileSync(join(sourceMobile, 'node_modules/.beeline-generation'), JSON.stringify({ key }));
    symlinkSync(relative(scope, sourcePackage), join(scope, 'api-contract'));
    assert.equal(reuseReviewDependencies(sourceMobile, targetMobile, sourceRoot, targetRoot), true);
    assert.equal(realpathSync(join(targetMobile, 'node_modules/@beeline/api-contract')), targetPackage);
    // An actual dependency tree escaping the checkout remains unsafe.
    writeFileSync(join(directory, 'package-lock.json'), JSON.stringify({ packages: { '../node_modules/escape': {} } }));
    const unsafe = reviewExactHead([sha], {
      makeTemp: () => directory, reuse: () => false,
      git: () => ({ status: 0, stdout: sha, stderr: '' }),
      run: () => { throw new Error('must reject before npm'); }, log: () => {},
    });
    assert.equal(unsafe.ok, false);
    assert.match(unsafe.failed.detail, /Unsafe dependency lockfile/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function reviewFixture(args, buildStatus = 0) {
  const base = new URL('../../.beeline-proof/', import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, 'review-setup-'));
  const sha = 'b'.repeat(40);
  const commands = [];
  try {
    writeFileSync(join(directory, 'package-lock.json'), JSON.stringify({ packages: {
      'node_modules/@beeline/server': { link: true, resolved: 'apps/server' },
      'node_modules/@beeline/body': { link: true, resolved: 'apps/body' },
    } }));
    const result = reviewExactHead([sha, ...args], {
      makeTemp: () => directory,
      git: () => ({ status: 0, stdout: sha, stderr: '' }),
      reuse: () => false,
      run: (command, args) => {
        assert.equal(command, 'npm');
        commands.push(args.map(arg => arg === directory ? '<worktree>' : arg));
        return { status: args[1] === 'build' ? buildStatus : 0 };
      },
      log: () => {},
    });
    return { commands, result };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('RS-1: exact-head checks resolve short workspace names from the review checkout', () => {
  const { commands, result } = reviewFixture([
    '--typecheck', 'server', '--typecheck', 'apps/body', '--', 'body:src/example.test.ts',
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(commands.slice(2), [
    ['run', 'typecheck', '-w', '@beeline/server'],
    ['run', 'typecheck', '-w', '@beeline/body'],
    ['test', '-w', '@beeline/body', '--', '--run', 'src/example.test.ts'],
  ]);
});

test('RS-1: a requested prompt audit runs only after install and a successful export build', () => {
  const ready = reviewFixture(['--prompt-audit']);
  assert.equal(ready.result.ok, true);
  assert.deepEqual(ready.commands.map(args => args.slice(0, 2)), [
    ['ci', '--prefix'], ['run', 'build'], ['run', 'prompt-audit'],
  ]);

  const failed = reviewFixture(['--prompt-audit'], 1);
  assert.equal(failed.result.ok, false);
  assert.deepEqual(failed.commands.map(args => args.slice(0, 2)), [
    ['ci', '--prefix'], ['run', 'build'],
  ]);
});

test('RS-1: review resolves dependencies from a sealed generation with the install identity', () => {
  const base = new URL('../../.beeline-proof/', import.meta.url).pathname;
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base, 'review-dependencies-'));
  try {
    const source = join(directory, 'source');
    const target = join(directory, 'target');
    const modules = join(directory, 'sealed', 'node_modules');
    const example = join(modules, 'example');
    mkdirSync(example, { recursive: true });
    mkdirSync(source);
    mkdirSync(target);
    symlinkSync(modules, join(source, 'node_modules'));
    const lock = JSON.stringify({ packages: { 'node_modules/example': { version: '1.0.0' } } });
    const manifest = JSON.stringify({ name: 'review-dependency-fixture' });
    for (const root of [source, target]) {
      writeFileSync(join(root, 'package-lock.json'), lock);
      writeFileSync(join(root, 'package.json'), manifest);
    }
    const identity = createHash('sha256').update(JSON.stringify([
      ['package.json', Buffer.from(manifest).toString('base64')], ['.npmrc', null],
    ])).digest('hex');
    const key = createHash('sha256').update(`v2\0${process.platform}\0${process.arch}\0${process.versions.modules}\0`)
      .update(lock).update(`\0${identity}`).digest('hex').slice(0, 32);
    writeFileSync(join(modules, '.beeline-generation'), JSON.stringify({ key }));
    writeFileSync(join(example, 'index.js'), 'module.exports = 42;');

    assert.equal(reuseReviewDependencies(source, target), true);
    const loaded = createRequire(join(target, 'package.json'))('example');
    assert.equal(loaded, 42);

    const changed = join(directory, 'changed');
    mkdirSync(changed);
    writeFileSync(join(changed, 'package-lock.json'), lock);
    writeFileSync(join(changed, 'package.json'), JSON.stringify({ name: 'changed' }));
    assert.equal(reuseReviewDependencies(source, changed), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
