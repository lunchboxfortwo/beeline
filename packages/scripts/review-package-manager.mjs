import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export function pinnedNpm(cwd) {
  const { packageManager } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (!packageManager) return undefined;
  const version = /^npm@(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/.exec(packageManager)?.[1];
  if (!version) throw new Error(`Unsupported review package manager: ${packageManager}`);
  return { packageManager, version };
}

const offlineSettings = {
  COREPACK_ENABLE_NETWORK: '0',
  COREPACK_DEFAULT_TO_LATEST: '0',
  COREPACK_ENABLE_AUTO_PIN: '0',
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  npm_config_manage_package_manager_versions: 'false',
};

const cachePath = cwd => join(cwd, '.beeline-tools', 'corepack');

export function offlineReviewEnvironment(sourceRoot) {
  const cache = cachePath(sourceRoot);
  return {
    ...process.env,
    ...offlineSettings,
    ...(existsSync(cache) ? { COREPACK_HOME: cache } : {}),
  };
}

export function matchesNpmVersion({ status, stdout }, version) {
  return status === 0 && stdout?.trim() === version;
}

export function prepareReviewPackageManager(cwd) {
  const pin = pinnedNpm(cwd);
  if (!pin) return;

  // Workspace preparation can run with a temporary HOME. Keep the pin in the
  // checkout, where the subsequent review session can reuse it offline.
  const env = { ...offlineReviewEnvironment(cwd), COREPACK_HOME: cachePath(cwd) };
  const probe = (command, args) => spawnSync(command, args, { cwd, env, encoding: 'utf8' });
  if (matchesNpmVersion(probe('npm', ['--version']), pin.version) ||
      matchesNpmVersion(probe('corepack', ['npm', '--version']), pin.version)) return;

  const install = spawnSync('corepack', ['install'], {
    cwd,
    env: { ...env, COREPACK_ENABLE_NETWORK: process.env.COREPACK_ENABLE_NETWORK ?? '1' },
    stdio: 'inherit',
  });
  if (install.status !== 0 || !matchesNpmVersion(probe('corepack', ['npm', '--version']), pin.version)) {
    const detail = install.error ? ` (${install.error.message})` : '';
    throw new Error(`Workspace preparation could not cache ${pin.packageManager} with Corepack${detail}`);
  }
}
