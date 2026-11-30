// Runs only the isolated single-turn-progress proof entry and restores apps/mobile/index.ts
// (and metro.config.js in native Expo Go mode) on exit.
// Set PROOF_NATIVE=1 to start Expo Go Metro for Android emulator capture; default starts Expo Web.
import { writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mobile = fileURLToPath(new URL('../../', import.meta.url));
const entry = `${mobile}index.ts`;
const metro = `${mobile}metro.config.js`;
const originalEntry = execFileSync('git', ['show', 'HEAD:apps/mobile/index.ts'], {
  cwd: mobile,
  encoding: 'utf8',
});
const originalMetro = execFileSync('git', ['show', 'HEAD:apps/mobile/metro.config.js'], {
  cwd: mobile,
  encoding: 'utf8',
});

writeFileSync(entry, "import './evidence/single-turn-progress/proof';\n");
const native = process.env.PROOF_NATIVE === '1';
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
const restore = () => {
  writeFileSync(entry, originalEntry);
  if (native) writeFileSync(metro, originalMetro);
};
process.once('SIGINT', () => child.kill('SIGINT'));
process.once('SIGTERM', () => child.kill('SIGTERM'));
child.once('exit', (code) => {
  restore();
  process.exitCode = code ?? 0;
});
process.once('exit', restore);
