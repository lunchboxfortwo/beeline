// Runs only the isolated proof entry and restores the shipping entry on exit.
import { writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const mobile = fileURLToPath(new URL('../../', import.meta.url));
const entry = `${mobile}index.ts`;
const originalEntry = execFileSync('git', ['show', 'HEAD:apps/mobile/index.ts'], { cwd: mobile, encoding: 'utf8' });
writeFileSync(entry, "import './evidence/running-row-spinner/proof';\n");
const child = spawn('npx', ['expo', 'start', '--web', '--clear', '--port', process.env.PROOF_PORT ?? '8131'], {
  cwd: mobile, stdio: 'inherit', env: { ...process.env, EXPO_OFFLINE: '1', CI: '1' },
});
const restore = () => writeFileSync(entry, originalEntry);
process.once('SIGINT', () => child.kill('SIGINT'));
process.once('SIGTERM', () => child.kill('SIGTERM'));
child.once('exit', (code) => { restore(); process.exit(code ?? 0); });
