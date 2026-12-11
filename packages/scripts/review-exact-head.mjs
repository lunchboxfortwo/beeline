#!/usr/bin/env node
/**
 * Deterministic exact-head review bootstrap.
 *
 * Checks one exact commit out into a temporary detached worktree, reuses a
 * matching prepared dependency install, builds the workspace exports the
 * server and body tests consume, then runs the requested
 * non-interactive typechecks and targeted tests and prints a per-step
 * PASS/FAIL summary. A successful preparation with no checks keeps the
 * worktree for manual proof. Runs with checks clean up unless `--keep` is used.
 *
 * Usage:
 *   node packages/scripts/review-exact-head.mjs <sha>
 *       Prepare the worktree and print commands for manual proof and cleanup.
 *   node packages/scripts/review-exact-head.mjs <sha> -- <pkg>:<glob> [<pkg>:<glob> ...]
 *       Also run `npm test -w <pkg> -- --run <glob>` for each target.
 *   node packages/scripts/review-exact-head.mjs <sha> --typecheck <pkg> [--typecheck <pkg> ...]
 *       Also run each package's `npm run typecheck`.
 *   node packages/scripts/review-exact-head.mjs <sha> --prompt-audit
 *       Run the prompt audit after dependencies and exports are ready.
 *
 * `@beeline/mobile` is not a root workspace (it is deliberately installed and
 * run on its own), so a mobile target or typecheck runs `npm` with
 * `--prefix apps/mobile` and installs the mobile tree before it. Every other
 * package uses `-w <pkg>` as before.
 *
 * <sha> must be a full 40-hex commit id: an exact-head review is pinned to one
 * commit, never a branch that could move. Targets are package-qualified vitest
 * files/globs, e.g. `@beeline/server:src/integration.test.ts`.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, readdirSync, lstatSync, readlinkSync, symlinkSync, copyFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, delimiter, join, resolve, relative, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesNpmVersion, offlineReviewEnvironment, pinnedNpm } from './review-package-manager.mjs';

const script = fileURLToPath(import.meta.url);

const USAGE = `Usage:
  node packages/scripts/review-exact-head.mjs <sha> [--typecheck <pkg> ...] [--prompt-audit] [--keep] [--] [<pkg>:<glob> ...]
  node packages/scripts/review-exact-head.mjs --run <review-dir> -- <command> [args ...]
  node packages/scripts/review-exact-head.mjs --cleanup <review-dir>
`;

/** Packages whose dist/ exports the server and body tests import. */
export const REVIEW_BUILD_PACKAGES = [
  '@beeline/nostr',
  '@beeline/api-contract',
  '@beeline/body',
];

export const MOBILE_PACKAGE_NAMES = ['@beeline/mobile', 'mobile', 'apps/mobile'];

/** `apps/mobile` is outside the root workspaces, so it needs `--prefix`, never `-w`. */
export function isMobilePackage(pkg) {
  return MOBILE_PACKAGE_NAMES.includes(pkg);
}

export function parseReviewArgs(argv) {
  const positional = [];
  const typechecks = [];
  let keep = false;
  let promptAudit = false;
  let afterDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (afterDash) {
      positional.push(arg);
      continue;
    }
    if (arg === '--') {
      afterDash = true;
      continue;
    }
    if (arg === '--keep') {
      keep = true;
      continue;
    }
    if (arg === '--prompt-audit') {
      promptAudit = true;
      continue;
    }
    if (arg === '--typecheck') {
      const pkg = argv[i + 1];
      if (!pkg) {
        throw new Error(`${USAGE}\n--typecheck needs a package name`);
      }
      typechecks.push(pkg);
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`${USAGE}\nunknown option: ${arg}`);
    }
    positional.push(arg);
  }
  const sha = positional.shift();
  if (!sha) {
    throw new Error(`${USAGE}\nmissing <sha>`);
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`<sha> must be a full 40-hex commit id, got: ${sha}`);
  }
  for (const target of positional) {
    if (!target.includes(':')) {
      throw new Error(`${USAGE}\ntarget must be <pkg>:<glob>, got: ${target}`);
    }
  }
  return { sha, typechecks, targets: positional, keep, promptAudit };
}

function defaultRun(command, args, opts) {
  const result = spawnSync(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.error?.message ?? result.stderr ?? '',
  };
}

function reviewCommandOptions(cwd, scratch, sourceRoot, run) {
  // Keep socket paths short and allow tools that require output outside the checkout.
  const env = {
    ...offlineReviewEnvironment(sourceRoot),
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
  };
  const opts = { cwd, env };
  const pin = pinnedNpm(cwd);
  if (!pin) return opts;
  const probe = { ...opts, capture: true };
  const matches = () => matchesNpmVersion(run('npm', ['--version'], probe), pin.version);
  if (matches()) return opts;

  // Use a private shim for the cached pin so nested npm scripts use it too.
  const bin = join(scratch, 'bin');
  mkdirSync(bin, { recursive: true });
  const shim = run('corepack', ['enable', '--install-directory', bin, 'npm'], probe);
  if (shim.status === 0) {
    env.PATH = [bin, env.PATH].filter(Boolean).join(delimiter);
    if (matches()) return opts;
  }
  throw new Error(`Pinned package manager ${pin.packageManager} is unavailable. Run workspace preparation before starting the review.`);
}

function defaultGit(args, cwd) {
  const result = spawnSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').toString().trim(),
    stderr: (result.stderr ?? '').toString().trim(),
  };
}

const removeTree = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });

function cleanupReview(reviewDir, git, remove = removeTree) {
  const worktree = join(reviewDir, 'tree');
  const args = ['worktree', 'remove', '--force', '--force', worktree];
  if (git(args).status !== 0) {
    remove(worktree);
    const retry = git(args);
    if (retry.status !== 0) {
      const list = git(['worktree', 'list', '--porcelain', '-z']);
      if (list.status !== 0 || list.stdout.split('\0').includes(`worktree ${worktree}`)) {
        throw new Error(retry.stderr || `Unable to remove worktree ${worktree}`);
      }
    }
  }
  remove(reviewDir);
}

function manualReview([operation, reviewDir, separator, command, ...args]) {
  const clean = operation === '--cleanup';
  if (!/^\/tmp\/br-[a-zA-Z0-9]{6}$/.test(reviewDir ?? '') ||
      (clean ? separator !== undefined : separator !== '--' || !command)) throw new Error(USAGE);

  const directory = lstatSync(reviewDir, { throwIfNoEntry: false });
  if (!directory && clean) {
    console.log('[review] worktree already removed');
    return 0;
  }
  if (!directory?.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) {
    throw new Error(`Expected a private review directory owned by the current user: ${reviewDir}`);
  }
  const { sourceRoot } = JSON.parse(readFileSync(join(reviewDir, 'source.json'), 'utf8'));
  if (clean) {
    cleanupReview(reviewDir, args => defaultGit(args, sourceRoot));
    console.log('[review] worktree removed');
    return 0;
  }
  const opts = reviewCommandOptions(join(reviewDir, 'tree'), join(reviewDir, 'tmp'), sourceRoot, defaultRun);
  opts.env.npm_config_offline = 'true';
  const result = defaultRun(command, args, opts);
  if (result.stderr) console.error(result.stderr);
  return result.status;
}

function workspaceName(pkg, lockfile) {
  const prefix = 'node_modules/';
  const roots = Object.entries(lockfile.packages ?? {})
    .filter(([path, entry]) => path.startsWith(prefix) && entry.link && entry.resolved)
    .map(([path, entry]) => ({ name: path.slice(prefix.length), folder: entry.resolved }));
  const exact = roots.find(({ name, folder }) => pkg === name || pkg === folder);
  if (exact) return exact.name;
  const matches = roots.filter(({ name, folder }) => pkg === basename(name) || pkg === basename(folder));
  if (matches.length > 1) throw new Error(`Ambiguous workspace ${pkg}. Use its full package name.`);
  return matches[0]?.name ?? pkg;
}

function reviewInstallIdentity(root, mobile) {
  // Match the install inputs used by Body's npmInstallIdentity.
  const files = ['package.json', '.npmrc'];
  if (mobile) {
    files.push('scripts/patch-livekit-abort.cjs', 'scripts/patch-livekit-owned.cjs');
    const patches = join(root, 'patches');
    if (existsSync(patches)) {
      for (const file of readdirSync(patches).sort()) files.push(`patches/${file}`);
    }
  }
  const contents = files.map(file => {
    const path = join(root, file);
    return [file, existsSync(path) ? readFileSync(path, 'base64') : null];
  });
  return createHash('sha256').update(JSON.stringify(contents)).digest('hex');
}

function dependencyTrees(packages) {
  const trees = new Set(['node_modules']);
  for (const path of Object.keys(packages)) {
    const parts = path.split('/');
    const index = parts.indexOf('node_modules');
    if (index < 0) continue;
    if (isAbsolute(path) || parts.includes('..')) throw new Error('Unsafe dependency lockfile');
    trees.add(parts.slice(0, index + 1).join('/'));
  }
  return trees;
}

/** Reuse a matching managed generation or a completed private npm install. */
export function reuseReviewDependencies(source, target, sourceRoot = source, targetRoot = target) {
  try {
    const lock = readFileSync(join(target, 'package-lock.json'));
    if (!lock.equals(readFileSync(join(source, 'package-lock.json')))) return false;
    const mobile = relative(targetRoot, target) === join('apps', 'mobile');
    const identity = reviewInstallIdentity(target, mobile);
    if (identity !== reviewInstallIdentity(source, mobile)) return false;
    const modules = join(source, 'node_modules');
    const marker = join(modules, '.beeline-generation');
    const installedLock = join(modules, '.package-lock.json');
    const managed = existsSync(marker);
    if (managed) {
      const { key } = JSON.parse(readFileSync(marker, 'utf8'));
      const hash = createHash('sha256')
        .update(`v2\0${process.platform}\0${process.arch}\0${process.versions.modules}\0`)
        .update(lock);
      const expected = hash.copy().update(`\0${identity}`).digest('hex').slice(0, 32);
      if (key !== expected && key !== hash.digest('hex').slice(0, 32)) return false;
    } else if (!existsSync(installedLock)) {
      return false;
    }
    const packages = JSON.parse(lock).packages;
    const trees = dependencyTrees(packages);
    // npm can leave orphan entries in the committed lock. Its hidden lockfile
    // records what it actually installed, including workspace and nested links.
    const hasInstalledLock = existsSync(installedLock);
    const installed = hasInstalledLock
      ? JSON.parse(readFileSync(installedLock, 'utf8')).packages
      : packages;
    if (!managed && Object.keys(installed).length === 0) return false;
    for (const [path, pkg] of Object.entries(installed)) {
      if (!path.split('/').includes('node_modules')) continue;
      const locked = packages[path];
      if (!locked || ['version', 'resolved', 'integrity', 'link'].some(key => pkg[key] !== locked[key])) return false;
      const required = hasInstalledLock || (!locked.optional && !locked.os && !locked.cpu);
      if (required && !existsSync(join(source, path))) return false;
    }
    // Keep package directories on their sealed mounts; recreate workspace links
    // and executable links against the review tree rather than the source head.
    const place = (from, to, topLevel = true) => {
      mkdirSync(to, { recursive: true });
      for (const name of readdirSync(from)) {
        if (topLevel && name.startsWith('.') && name !== '.bin' && name !== '.package-lock.json') continue;
        const src = join(from, name), dst = join(to, name);
        const info = lstatSync(src);
        const entry = packages[relative(source, src)];
        if (entry?.link) {
          const dest = resolve(target, entry.resolved);
          const rel = relative(targetRoot, dest);
          if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new Error('Workspace link leaves the review checkout');
          symlinkSync(relative(dirname(dst), dest), dst);
        } else if (info.isSymbolicLink()) {
          const dest = resolve(dirname(src), readlinkSync(src));
          const rel = relative(sourceRoot, dest);
          symlinkSync(rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
            ? relative(dirname(dst), join(targetRoot, rel)) : dest, dst);
        } else if (info.isDirectory() && topLevel && (name.startsWith('@') || name === '.bin')) {
          place(src, dst, false);
        } else if (info.isDirectory()) symlinkSync(src, dst, 'dir');
        else copyFileSync(src, dst);
      }
    };
    for (const tree of trees) {
      const from = join(source, tree);
      if (existsSync(from)) place(from, join(target, tree));
    }
    return true;
  } catch {
    return false;
  }
}

export function reviewExactHead(argv, deps = {}) {
  const {
    run = defaultRun,
    git = defaultGit,
    makeTemp = () => mkdtempSync('/tmp/br-'),
    remove = removeTree,
    reuse = reuseReviewDependencies,
    sourceRoot = process.cwd(),
    log = (line) => process.stdout.write(`${line}\n`),
  } = deps;

  const { sha, typechecks, targets, keep, promptAudit } = parseReviewArgs(argv);
  const verdicts = [];
  let reviewDir;
  let added = false;

  const note = (name, status, detail = '') => {
    verdicts.push({ name, status, detail });
    log(`[review] ${status ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  };

  try {
    const resolved = git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
    if (resolved.status !== 0 || !/^[0-9a-f]{40}$/.test(resolved.stdout)) {
      throw new Error(`head ${sha} does not resolve to a commit in this repository`);
    }
    const head = resolved.stdout;
    log(`[review] head ${head}`);

    reviewDir = makeTemp();
    const worktreeDir = join(reviewDir, 'tree');
    const scratch = join(reviewDir, 'tmp');
    mkdirSync(scratch, { mode: 0o700 });
    writeFileSync(join(reviewDir, 'source.json'), JSON.stringify({ sourceRoot }), { mode: 0o600 });
    const add = git(['worktree', 'add', '--detach', '--lock', '--reason', 'Beeline review proof', worktreeDir, head]);
    if (add.status !== 0) {
      throw new Error(`git worktree add failed: ${add.stderr || add.stdout}`);
    }
    added = true;
    log(`[review] worktree ${worktreeDir}`);
    const opts = reviewCommandOptions(worktreeDir, scratch, sourceRoot, run);
    const npm = args => run('npm', args, opts);

    const prepare = (part = '') => {
      const target = join(worktreeDir, part);
      if (reuse(join(sourceRoot, part), target, sourceRoot, worktreeDir)) {
        note(`dependencies${part ? ' ' + part : ''}`, true, 'reused matching prepared install');
        return;
      }
      // A failed reuse may have placed partial links. This is a new, private
      // worktree, so remove those aliases before installing into writable space.
      const lock = JSON.parse(readFileSync(join(target, 'package-lock.json'), 'utf8'));
      for (const tree of dependencyTrees(lock.packages ?? {})) remove(join(target, tree));
      const install = npm(['ci', '--prefix', target, '--no-audit', '--no-fund']);
      if (install.status !== 0) throw new Error(`Dependencies${part ? ' ' + part : ''}: matching prepared install unavailable; private npm ci failed (exit ${install.status})`);
      note(`npm ci${part ? ' ' + part : ''}`, true);
    };
    prepare();
    const needsMobile = typechecks.some(isMobilePackage) ||
      targets.some((target) => isMobilePackage(target.split(':')[0]));
    if (needsMobile) prepare('apps/mobile');

    const buildArgs = ['run', 'build'];
    for (const pkg of REVIEW_BUILD_PACKAGES) {
      buildArgs.push('-w', pkg);
    }
    const build = npm(buildArgs);
    note(
      'build workspace exports',
      build.status === 0,
      build.status === 0 ? '' : `exit ${build.status}`,
    );

    if (promptAudit && build.status === 0) {
      // Audit output is evidence the reviewer reads after the worktree is gone.
      const output = mkdtempSync('/tmp/beeline-prompt-audit-');
      const audit = npm(['run', 'prompt-audit', '--', '--out', output]);
      note('prompt audit', audit.status === 0, audit.status === 0 ? '' : `exit ${audit.status}`);
    }

    const lockfile = typechecks.length || targets.length
      ? JSON.parse(readFileSync(join(worktreeDir, 'package-lock.json'), 'utf8')) : undefined;

    for (const pkg of typechecks) {
      const step = isMobilePackage(pkg)
        ? npm(['run', 'typecheck', '--prefix', 'apps/mobile'])
        : npm(['run', 'typecheck', '-w', workspaceName(pkg, lockfile)]);
      note(`typecheck ${pkg}`, step.status === 0, step.status === 0 ? '' : `exit ${step.status}`);
    }

    for (const target of targets) {
      const [pkg, glob] = target.split(':');
      const step = isMobilePackage(pkg)
        ? npm(['test', '--prefix', 'apps/mobile', '--', '--run', glob])
        : npm(['test', '-w', workspaceName(pkg, lockfile), '--', '--run', glob]);
      note(`test ${pkg} ${glob}`, step.status === 0, step.status === 0 ? '' : `exit ${step.status}`);
    }
  } catch (err) {
    note('prepare', false, err.message);
  } finally {
    const setupOnly = !promptAudit && !typechecks.length && !targets.length;
    if (added && (keep || (setupOnly && verdicts.every(step => step.status)))) {
      const helper = `node '${script.replaceAll("'", "'\\''")}'`;
      log(`[review] run manual proof: ${helper} --run ${reviewDir} -- npm --version`);
      log(`[review] remove when finished: ${helper} --cleanup ${reviewDir}`);
    } else if (reviewDir) {
      try {
        cleanupReview(reviewDir, git, remove);
        log('[review] worktree removed');
      } catch (err) {
        note('cleanup', false, err.message);
      }
    }
  }

  const failed = verdicts.find((step) => !step.status);
  if (failed) {
    log(`[review] summary: FAIL at ${failed.name}`);
    return { ok: false, verdicts, failed };
  }
  log('[review] summary: PASS');
  return { ok: true, verdicts };
}

if (process.argv[1] && script === process.argv[1]) {
  try {
    const args = process.argv.slice(2);
    process.exitCode = ['--run', '--cleanup'].includes(args[0])
      ? manualReview(args)
      : reviewExactHead(args).ok ? 0 : 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
