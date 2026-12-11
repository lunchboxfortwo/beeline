import { checkCornerMachine } from './corner-machine-boundary.mjs';
// Checks `docs/architecture/invariants.json` against the tree. With `--base <ref>`
// it reports relaxed rules and guard changes for weekly owner review.
// The candidate must still satisfy its declared invariants.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  INVARIANTS_PATH, invariantsAtRef, judgeTree, readInvariants, relaxations, strictRelaxations, validateRules,
} from './architecture-invariants.mjs';
import { fileLineRelaxations } from './architecture-file-lines.mjs';
import { judgeStorage, storageRelaxations } from './architecture-storage.mjs';
import { checkSystemTranscript } from './system-transcript-boundary.mjs';
import { checkMachineConnections } from './machine-connection-boundaries.mjs';
import { checkModuleSimplicity } from './architecture-module-simplicity.mjs';

/** CI executes the candidate guard; changes remain visible in the weekly review. */
const RUNNER_FILES = ['packages/scripts/check-architecture.mjs', 'packages/scripts/system-transcript-boundary.mjs', 'packages/scripts/corner-machine-boundary.mjs', 'packages/scripts/architecture-invariants.mjs', 'packages/scripts/architecture-helper-wait-owners.mjs', 'packages/scripts/architecture-storage.mjs', 'packages/scripts/architecture-file-lines.mjs', 'packages/scripts/architecture-package-budgets.mjs', 'packages/scripts/architecture-module-simplicity.mjs', 'packages/scripts/architecture-module-simplicity-metrics.mjs', 'packages/scripts/architecture-source-files.mjs', 'docs/architecture/module-simplicity-baseline.json', 'packages/scripts/machine-connection-boundaries.mjs', 'docs/architecture/machine-connection-sinks.json'];

function changedRunnerFiles(root, base) {
  return RUNNER_FILES.filter((file) => {
    let before;
    try {
      before = execFileSync('git', ['show', `${base}:${file}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return false; // not at base: this is the change that adds the guard
    }
    let after = '';
    try {
      after = readFileSync(path.join(root, file), 'utf8');
    } catch {}
    return before !== after;
  });
}

async function main() {
  const args = process.argv.slice(2);
  const baseFlag = args.indexOf('--base');
  const base = baseFlag === -1 ? undefined : args[baseFlag + 1];
  if (baseFlag !== -1 && (!base || base.startsWith('-'))) throw new Error('--base requires a git ref');
  const rootFlag = args.indexOf('--root');
  const root = rootFlag === -1 ? path.resolve(fileURLToPath(new URL('../..', import.meta.url))) : path.resolve(args[rootFlag + 1]);
  const head = readInvariants(root);
  const errors = validateRules(head);
  if (base) errors.push(...strictRelaxations(root, invariantsAtRef(root, base), head, base).map(item => `Strict architecture boundary: ${item}`));
  if (base) errors.push(...fileLineRelaxations(root, invariantsAtRef(root, base), head, base));
  if (!errors.length) errors.push(...judgeTree(root, head), ...judgeStorage(root, head.storage), ...checkMachineConnections(root,base), ...checkCornerMachine(root), ...checkSystemTranscript(root), ...checkModuleSimplicity(root, base));
  const relaxed = base ? [
    ...relaxations(root, invariantsAtRef(root, base), head),
    ...storageRelaxations(invariantsAtRef(root, base), head),
    ...changedRunnerFiles(root, base).map((file) => `guard ${file} changed`),
  ] : [];
  for (const item of relaxed)
    console.warn(`Weekly architecture review: ${item}.`);
  for (const error of errors) console.error(error);
  if (errors.length) {
    console.error(`Architecture check failed: ${errors.length} problem(s). See ${INVARIANTS_PATH} and docs/architecture/README.md.`);
    process.exitCode = 1;
  } else console.log(`Architecture check passed (${head.rules.length} rules).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(String(error));
    process.exitCode = 1;
  });
