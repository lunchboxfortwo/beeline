import assert from 'node:assert/strict';
import { mkdtemp, lstat, mkdir, symlink, writeFile, access, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, delimiter, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const npm = resolve(dirname(process.execPath), 'npm');
const environment = cwd => ({ ...process.env, BEELINE_READONLY_DEPENDENCIES: '0', PATH: join(cwd, 'bin') + delimiter + process.env.PATH });
const prepare = resolve('packages/scripts/prepare-corner.mjs');
async function fixture(fn) {
  const cwd = await mkdtemp(join(tmpdir(), 'prepare-corner-'));
  try {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'preparation-proof', version: '1.0.0',
      scripts: {
        'mobile:install': 'node -e "require(\'fs\').writeFileSync(\'mobile-ran\',\'yes\');require(\'fs\').mkdirSync(\'apps/mobile/node_modules\',{recursive:true})"',
        build: 'node -e "require(\'fs\').writeFileSync(\'build-ran\',\'yes\')"',
      },
    }));
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({
      name: 'preparation-proof', version: '1.0.0', lockfileVersion: 3,
      packages: { '': { name: 'preparation-proof', version: '1.0.0' } },
    }));
    await mkdir(join(cwd, 'bin'));
    await writeFile(join(cwd, 'bin/npm'), `#!${process.execPath}
const fs=require('node:fs'),{spawnSync}=require('node:child_process');
const args=process.argv.slice(2);
if(args[0]==='--version' && process.env.PREPARE_TEST_NPM_VERSION) {
 process.stdout.write(process.env.PREPARE_TEST_NPM_VERSION+'\\n');
} else if(args.includes('vitest')) {
 fs.appendFileSync(require('node:path').join(__dirname,'..','tests-ran'),require('node:path').relative(require('node:path').join(__dirname,'..'),process.cwd())+': '+args.join(' ')+'\\n');
} else if(args.includes('turbo')) {
 fs.mkdirSync('node_modules/shared/dist',{recursive:true});
 fs.writeFileSync('node_modules/shared/package.json',JSON.stringify({name:'shared',exports:'./dist/index.js'}));
 fs.writeFileSync('node_modules/shared/dist/index.js','module.exports="ready";');
} else {
 const result=spawnSync(${JSON.stringify(npm)},args,{stdio:'inherit'});
 if(result.error) throw result.error;
 process.exit(result.status??1);
}
`, {mode:0o755});
    await fn(cwd);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}
const exists = (path) => access(path).then(() => true, () => false);
test('review-worktree-setup: workspace preparation provisions the npm pin in a checkout-local cache', async () => fixture(async (cwd) => {
  const manifest = join(cwd, 'package.json');
  const pkg = JSON.parse(await readFile(manifest, 'utf8'));
  await writeFile(manifest, JSON.stringify({ ...pkg, packageManager: 'npm@10.8.0' }));
  const cache = join(cwd, '.beeline-tools/corepack');
  await writeFile(join(cwd, 'bin/corepack'), `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
assert.equal(process.env.COREPACK_HOME, ${JSON.stringify(cache)});
const pin = path.join(process.env.COREPACK_HOME, 'pin');
if (process.argv[2] === 'install') {
  assert.equal(process.env.COREPACK_ENABLE_NETWORK, '1');
  fs.mkdirSync(path.dirname(pin), { recursive: true });
  fs.appendFileSync(pin, '10.8.0\\n');
} else {
  assert.equal(process.env.COREPACK_ENABLE_NETWORK, '0');
  if (!fs.existsSync(pin)) process.exit(1);
  process.stdout.write(fs.readFileSync(pin));
}
`, { mode: 0o755 });
  const env = { ...environment(cwd), PREPARE_TEST_NPM_VERSION: '11.13.0', COREPACK_ENABLE_NETWORK: '1' };
  for (const phase of ['online-prep', 'offline-prep']) {
    const checkoutHome = join(cwd, phase);
    await mkdir(checkoutHome);
    const result = spawnSync(process.execPath, [prepare], {
      cwd, encoding: 'utf8',
      env: { ...env, HOME: checkoutHome, COREPACK_ENABLE_NETWORK: phase === 'online-prep' ? '1' : '0' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(join(cache, 'pin'), 'utf8'), '10.8.0\n');
  }
}));
for (const options of [[], ['--mobile'], ['--build'], ['--mobile', '--build']]) {
  test(`Reproduction COLD-EXPORT: preparation builds shared exports and requested application stages: ${options.join(' ') || 'default'}`, async () => fixture(async (cwd) => {
    const result = spawnSync(process.execPath, [prepare, ...options], { cwd, encoding: 'utf8', env: environment(cwd) });
    assert.equal(result.status, 0, result.stderr);
    const imported = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("shared"))'], {cwd,encoding:'utf8'});
    assert.equal(imported.status,0,imported.stderr);
    assert.equal(imported.stdout,'ready');
    assert.equal(await exists(join(cwd, 'mobile-ran')), options.includes('--mobile'));
    assert.equal(await exists(join(cwd, 'build-ran')), options.includes('--build'));
  }));
}
for (const options of [[], ['--mobile']]) {
  test(`Reproduction READY-TEST: preparation runs one test file in each prepared workspace: ${options.join(' ') || 'default'}`, async () => fixture(async (cwd) => {
    const result = spawnSync(process.execPath, [prepare, ...options], { cwd, encoding: 'utf8', env: environment(cwd) });
    assert.equal(result.status, 0, result.stderr);
    const ran = await readFile(join(cwd, 'tests-ran'), 'utf8').catch(() => '');
    assert.match(ran, /^: exec --workspace=@beeline\/body -- vitest run \S+\.test\.ts$/m);
    assert.equal(/^apps\/mobile: exec -- vitest run \S+\.test\.ts$/m.test(ran), options.includes('--mobile'));
  }));
}
for (const [brief, mobile] of [['Fix the phone app in apps/mobile.', true], ['Fix the server read path.', false]]) {
  test(`Reproduction BRIEF-WORKSPACES: preparation installs the workspaces the brief touches: ${brief}`, async () => fixture(async (cwd) => {
    const result = spawnSync(process.execPath, [prepare], { cwd, encoding: 'utf8', env: { ...environment(cwd), BEELINE_BRIEF: brief } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await exists(join(cwd, 'mobile-ran')), mobile);
  }));
}
test('invalid options fail before installation', async () => fixture(async (cwd) => {
  await rm(join(cwd, 'package-lock.json'));
  const result = spawnSync(process.execPath, [prepare, '--moblie'], { cwd, encoding: 'utf8', env: environment(cwd) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown preparation option/);
}));

test('managed preparation requests mobile through the workspace tool', async () => fixture(async (cwd) => {
  await rm(join(cwd, 'package-lock.json'));
  const result = spawnSync(process.execPath, [prepare, '--mobile', '--build'], {
    cwd, encoding: 'utf8', env: { ...environment(cwd), BEELINE_READONLY_DEPENDENCIES: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await exists(join(cwd, 'mobile-ran')), false);
  assert.equal(await exists(join(cwd, '.beeline-dependency-request')), true);
  assert.equal(await exists(join(cwd, 'build-ran')), true);
  assert.match(result.stdout, /Call workspace to prepare them/);
  assert.doesNotMatch(await readFile(join(cwd, 'tests-ran'), 'utf8'), /apps\/mobile/);
}));

test('workspace preparation runs mobile tests with the ready generation', async () => fixture(async (cwd) => {
  await rm(join(cwd, 'package-lock.json'));
  await mkdir(join(cwd, 'apps/mobile'), { recursive: true });
  const result = spawnSync(process.execPath, [prepare, '--mobile'], {
    cwd, encoding: 'utf8', env: {
      ...environment(cwd), BEELINE_READONLY_DEPENDENCIES: '1', BEELINE_MOBILE_DEPENDENCIES_READY: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await exists(join(cwd, 'mobile-ran')), false);
  assert.match(await readFile(join(cwd, 'tests-ran'), 'utf8'), /^apps\/mobile: exec -- vitest run /m);
}));

test('a full mobile build gets writable dependencies while preserving the shared generation', async () => fixture(async (cwd) => {
  const shared = join(cwd, 'generation');
  const mobile = join(cwd, 'apps/mobile');
  await mkdir(shared);
  await mkdir(mobile, { recursive: true });
  await writeFile(join(shared, '.beeline-generation'), 'sealed');
  await symlink(shared, join(mobile, 'node_modules'));
  const result = spawnSync(process.execPath, [prepare, '--mobile', '--build'], {
    cwd, encoding: 'utf8', env: { ...environment(cwd), BEELINE_READONLY_DEPENDENCIES: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((await lstat(join(mobile, 'node_modules'))).isDirectory(), true);
  assert.equal(await readFile(join(cwd, 'mobile-ran'), 'utf8'), 'yes');
  assert.equal(await readFile(join(shared, '.beeline-generation'), 'utf8'), 'sealed');
}));
