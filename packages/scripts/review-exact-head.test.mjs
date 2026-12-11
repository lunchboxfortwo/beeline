import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewExactHead, reuseReviewDependencies } from './review-exact-head.mjs';

const helper = fileURLToPath(new URL('./review-exact-head.mjs', import.meta.url));

test('RUBY-15: exact-head bootstrap accepts workspace source entries and builds shared packages before consumers', () => {
  const base = new URL('../../.beeline-proof/', import.meta.url);
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(join(base.pathname, 'review-bootstrap-'));
  const checkout = join(directory, 'tree');
  const sha = 'a'.repeat(40);
  const mobile = JSON.parse(readFileSync(new URL('../../apps/mobile/package-lock.json', import.meta.url)));
  assert(Object.keys(mobile.packages).some(path => path.startsWith('../../packages/')));
  const commands = [];
  try {
    mkdirSync(join(checkout, 'apps/mobile'), { recursive: true });
    writeFileSync(join(checkout, 'package.json'), '{}');
    writeFileSync(join(checkout, 'package-lock.json'), JSON.stringify({ packages: {} }));
    writeFileSync(join(checkout, 'apps/mobile/package-lock.json'), JSON.stringify(mobile));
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
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, 'package.json'), '{}');
    writeFileSync(join(checkout, 'package-lock.json'), JSON.stringify({ packages: { '../node_modules/escape': {} } }));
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
  const checkout = join(directory, 'tree');
  const sha = 'b'.repeat(40);
  const commands = [];
  let auditOutput;
  try {
    mkdirSync(checkout);
    writeFileSync(join(checkout, 'package.json'), '{}');
    writeFileSync(join(checkout, 'package-lock.json'), JSON.stringify({ packages: {
      'node_modules/@beeline/server': { link: true, resolved: 'apps/server' },
      'node_modules/@beeline/body': { link: true, resolved: 'apps/body' },
    } }));
    const result = reviewExactHead([sha, ...args], {
      makeTemp: () => directory,
      git: () => ({ status: 0, stdout: sha, stderr: '' }),
      reuse: () => false,
      run: (command, args, { cwd, env }) => {
        assert.equal(command, 'npm');
        commands.push(args.map(arg => arg === checkout ? '<worktree>' : arg));
        if (args[1] === 'prompt-audit') {
          auditOutput = args[args.indexOf('--out') + 1];
          assert.match(relative(cwd, env.TMPDIR), /^\.\.\//);
          assert.match(relative(cwd, auditOutput), /^\.\.\//);
        }
        return { status: args[1] === 'build' ? buildStatus : 0 };
      },
      log: () => {},
    });
    if (auditOutput) assert(existsSync(auditOutput), 'audit report is readable after checkout cleanup');
    return { commands, result };
  } finally {
    if (auditOutput) rmSync(auditOutput, { recursive: true, force: true });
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

test('REVIEW-SETUP-1: review reuses a prepared npm install with no generation marker', () => {
  const directory = mkdtempSync('/tmp/review-dependencies-test-');
  try {
    const source = join(directory, 'source');
    const target = join(directory, 'target');
    const example = { version: '1.0.0' };
    const lock = { packages: {
      '': { dependencies: { example: '1.0.0' } },
      'node_modules/example': example,
      'node_modules/retired-package': { version: '2.0.0' },
    } };
    mkdirSync(join(source, 'node_modules/example'), { recursive: true });
    mkdirSync(target);
    for (const root of [source, target]) {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture' }));
      writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
    }
    writeFileSync(join(source, 'node_modules/.package-lock.json'), JSON.stringify({
      packages: { 'node_modules/example': example },
    }));
    writeFileSync(join(source, 'node_modules/example/package.json'), JSON.stringify(example));
    writeFileSync(join(source, 'node_modules/example/index.js'), 'module.exports = 42;');

    assert.equal(reuseReviewDependencies(source, target), true);
    assert.equal(createRequire(join(target, 'package.json'))('example'), 42);
    rmSync(join(source, 'node_modules/example'), { recursive: true });
    assert.equal(reuseReviewDependencies(source, target), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function withReviewRepository(callback) {
  const source = mkdtempSync('/tmp/review-repo-test-');
  const git = args => {
    const result = spawnSync('git', args, { cwd: source, encoding: 'utf8' });
    return { ...result, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  };
  const gitOk = args => {
    const result = git(args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const worktrees = [];
  try {
    gitOk(['init', '--quiet']);
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'fixture', packageManager: 'npm@10.8.0' }));
    writeFileSync(join(source, 'package-lock.json'), JSON.stringify({ packages: {} }));
    gitOk(['add', '.']);
    gitOk(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--quiet', '-m', 'Fixture']);
    const sha = gitOk(['rev-parse', 'HEAD']);
    callback({
      sha, git, gitOk, sourceRoot: source,
      log(line) {
        if (line.startsWith('[review] worktree /')) worktrees.push(line.slice('[review] worktree '.length));
      },
      getWorktree: () => worktrees.at(-1),
    });
  } finally {
    for (const path of worktrees) {
      git(['worktree', 'remove', '--force', '--force', path]);
      if (basename(path) === 'tree') rmSync(dirname(path), { recursive: true, force: true });
    }
    rmSync(source, { recursive: true, force: true });
  }
}

const runWithPinnedNpm = (command, args) => ({ status: 0, stdout: '10.8.0\n' });

test('REVIEW-SETUP-1: a setup-only run hands off the exact head, pinned offline npm, and repeatable cleanup', () => {
  withReviewRepository(({ sha, getWorktree, ...deps }) => {
    const lines = [];
    const result = reviewExactHead([sha], {
      ...deps, run: runWithPinnedNpm,
      log(line) { deps.log(line); lines.push(line); },
    });
    assert.equal(result.ok, true, result.failed?.detail);
    assert(existsSync(join(getWorktree(), 'package.json')));
    assert.equal(deps.gitOk(['-C', getWorktree(), 'rev-parse', 'HEAD']), sha);
    const bin = join(deps.sourceRoot, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho 11.13.0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'corepack'), String.raw`#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
assert.equal(process.env.COREPACK_ENABLE_NETWORK, '0');
const shim = '#!${process.execPath}\n' +
  'if (process.argv[2] !== "--version") console.log(JSON.stringify({cwd: process.cwd(), temp: process.env.TMPDIR, offline: process.env.npm_config_offline}));\n' +
  'else console.log("10.8.0");\n';
fs.writeFileSync(path.join(process.argv[4], 'npm'), shim, { mode: 0o755 });
`, { mode: 0o755 });
    const env = { ...process.env, PATH: bin + delimiter + process.env.PATH };
    const reviewDir = dirname(getWorktree());
    const cli = (...args) => spawnSync(process.execPath, [helper, ...args], { env, encoding: 'utf8' });
    const version = cli('--run', reviewDir, '--', 'npm', '--version');
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), '10.8.0');
    const manual = cli('--run', reviewDir, '--', 'npm', 'test');
    assert.equal(manual.status, 0, manual.stderr);
    assert.deepEqual(JSON.parse(manual.stdout), {
      cwd: getWorktree(), temp: join(reviewDir, 'tmp'), offline: 'true',
    });
    assert(lines.some(line => line.includes(`--run ${reviewDir} -- npm --version`)));
    assert(lines.some(line => line.endsWith(`--cleanup ${reviewDir}`)));
    for (let attempt = 0; attempt < 2; attempt++) {
      const cleanup = cli('--cleanup', reviewDir);
      assert.equal(cleanup.status, 0, cleanup.stderr);
    }
    assert(!existsSync(reviewDir));
    assert(!deps.gitOk(['worktree', 'list', '--porcelain']).includes(getWorktree()));
  });
});

test('REVIEW-SETUP-1: cleanup recovers from ENOTEMPTY and retires only its own registration', () => {
  withReviewRepository(({ sha, git, gitOk, getWorktree, ...deps }) => {
    const commands = [];
    const result = reviewExactHead([sha, '--typecheck', 'body'], {
      ...deps,
      git(args) {
        commands.push(args);
        if (args[0] === 'worktree' && args[1] === 'remove' &&
            commands.filter(command => command[1] === 'remove').length === 1) {
          return { status: 1, stderr: 'ENOTEMPTY' };
        }
        return git(args);
      },
      run(command, args, opts) {
        if (args[1] === 'typecheck') {
          assert.equal(gitOk(['-C', opts.cwd, 'rev-parse', 'HEAD']), sha);
          assert.match(gitOk(['worktree', 'list', '--porcelain']), /\nlocked/);
        }
        return runWithPinnedNpm(command, args);
      },
    });
    assert.equal(result.ok, true, result.failed?.detail);
    assert.equal(existsSync(getWorktree()), false);
    assert(!gitOk(['worktree', 'list', '--porcelain']).includes(getWorktree()));
    assert(!commands.some(args => args[1] === 'prune'));
  });
});

test('REVIEW-SETUP-1: review uses the pinned npm in offline Corepack mode', () => {
  withReviewRepository(({ sha, ...deps }) => {
    const commands = [];
    const result = reviewExactHead([sha, '--typecheck', 'body'], {
      ...deps,
      run(command, args, { env }) {
        assert.equal(env?.COREPACK_ENABLE_NETWORK, '0');
        assert.equal(env.npm_config_manage_package_manager_versions, 'false');
        commands.push([command, ...args]);
        if (args[0] === '--version' && !commands.some(cmd => cmd[0] === 'corepack')) {
          return { status: 0, stdout: '11.0.0\n' };
        }
        return runWithPinnedNpm(command, args);
      },
    });
    assert.equal(result.ok, true, result.failed?.detail);
    assert(commands.some(cmd => cmd[0] === 'corepack' && cmd[1] === 'enable'));
    assert(commands.some(cmd => cmd[2] === 'typecheck'));
  });
});

test('REVIEW-SETUP-1: proof subprocesses can bind a Unix socket under a short temp path', () => {
  withReviewRepository(({ sha, ...deps }) => {
    const previousTmp = process.env.TMPDIR;
    process.env.TMPDIR = join(deps.sourceRoot, 'long'.repeat(55));
    mkdirSync(process.env.TMPDIR);
    try {
      const result = reviewExactHead([sha, '--typecheck', 'body'], {
        ...deps,
        run(command, args, { cwd, env }) {
          if (args[1] === 'typecheck') {
            const probe = spawnSync(process.execPath, ['-e', `
              const path = require('node:path').join(require('node:os').tmpdir(), 'proof.sock');
              const server = require('node:net').createServer();
              server.listen(path, () => {
                require('node:assert/strict')(require('node:fs').existsSync(path));
                server.close();
              });
            `], { cwd, env, encoding: 'utf8', timeout: 5000 });
            assert.equal(probe.status, 0, probe.stderr);
          }
          return runWithPinnedNpm(command, args);
        },
      });
      assert.equal(result.ok, true, result.failed?.detail);
    } finally {
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
    }
  });
});
