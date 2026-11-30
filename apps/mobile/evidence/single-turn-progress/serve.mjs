// Runs only the isolated single-turn-progress proof entry and restores apps/mobile/index.ts
// (and metro.config.js in native Expo Go mode) on exit.
// Refuses to run if either file has uncommitted changes so local edits are never overwritten.
// Set PROOF_NATIVE=1 to start Expo Go Metro for Android emulator capture; default starts Expo Web.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mobile = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  cwd: mobile,
  encoding: 'utf8',
}).trim();
const native = process.env.PROOF_NATIVE === '1';
const entry = `${mobile}index.ts`;
const metro = `${mobile}metro.config.js`;

const targets = [
  { rel: 'apps/mobile/index.ts', abs: entry },
  ...(native ? [{ rel: 'apps/mobile/metro.config.js', abs: metro }] : []),
];

const originals = new Map();
const dirty = [];
for (const { rel, abs } of targets) {
  const status = execFileSync('git', ['status', '--porcelain', '--', rel], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const headContent = execFileSync('git', ['show', `HEAD:${rel}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const diskContent = readFileSync(abs, 'utf8');
  if (status.length > 0 || diskContent !== headContent) {
    dirty.push(rel);
  }
  originals.set(abs, diskContent);
}

if (dirty.length > 0) {
  console.error(
    `Refusing to overwrite dirty file(s): ${dirty.join(', ')}. Commit or stash changes first.`,
  );
  process.exit(1);
}

const originalEntry = originals.get(entry);
const originalMetro = originals.get(metro);

let wroteEntry = false;
let wroteMetro = false;
let restored = false;
const restore = () => {
  if (restored) return;
  restored = true;
  if (wroteEntry) writeFileSync(entry, originalEntry);
  if (wroteMetro) writeFileSync(metro, originalMetro);
};

writeFileSync(entry, "import './evidence/single-turn-progress/proof';\n");
wroteEntry = true;

if (native) {
  const svgDir = process.env.PROOF_SVG_DIR ? JSON.stringify(process.env.PROOF_SVG_DIR) : 'null';
  let patched = originalMetro.replace(
    'config.watchFolders = [',
    `const proofSvgDir = ${svgDir};
config.watchFolders = [
  ...(proofSvgDir ? [proofSvgDir] : []),`,
  );
  patched = patched.replace(
    'config.resolver.resolveRequest = (context, moduleName, platform) => {',
    `config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (proofSvgDir && (moduleName === 'react-native-svg' || moduleName.startsWith('react-native-svg/'))) {
    const sub = moduleName === 'react-native-svg' ? '' : moduleName.slice('react-native-svg'.length);
    return context.resolveRequest(context, path.join(proofSvgDir, 'node_modules/react-native-svg' + sub), platform);
  }
  if (moduleName === 'react-native-reanimated') {
    return { filePath: path.resolve(__dirname, 'evidence/single-turn-progress/reanimated-shim.js'), type: 'sourceFile' };
  }
  if (moduleName === 'react-native-device-info') {
    return { filePath: path.resolve(__dirname, 'evidence/single-turn-progress/device-info-shim.js'), type: 'sourceFile' };
  }
  if (moduleName === 'react-native-mmkv') {
    return { filePath: path.resolve(__dirname, 'evidence/single-turn-progress/mmkv-shim.js'), type: 'sourceFile' };
  }
  if (moduleName === 'react-native-keyboard-controller') {
    return { filePath: path.resolve(__dirname, 'evidence/single-turn-progress/keyboard-controller-shim.js'), type: 'sourceFile' };
  }`,
  );
  writeFileSync(metro, patched);
  wroteMetro = true;
}

const args = native
  ? ['expo', 'start', '--go', '--localhost', '--clear', '--port', process.env.PROOF_PORT ?? '8135']
  : ['expo', 'start', '--web', '--clear', '--port', process.env.PROOF_PORT ?? '8133'];
const child = spawn('npx', args, {
  cwd: mobile,
  stdio: 'inherit',
  env: {
    ...process.env,
    EXPO_OFFLINE: '1',
    CI: '1',
    EXPO_PUBLIC_BUZZY_MONOLITH_URL: 'http://127.0.0.1:8134',
  },
});
process.once('SIGINT', () => child.kill('SIGINT'));
process.once('SIGTERM', () => child.kill('SIGTERM'));
child.once('exit', (code) => {
  restore();
  process.exitCode = code ?? 0;
});
process.once('exit', restore);
