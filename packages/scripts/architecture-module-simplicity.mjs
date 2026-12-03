import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureModuleSimplicity } from './architecture-module-simplicity-metrics.mjs';
import { checkChatScroll } from "./architecture-chat-scroll.mjs";

export const MODULE_SIMPLICITY_BASELINE_PATH = 'docs/architecture/module-simplicity-baseline.json';

export const MODULE_SIMPLICITY_DEFAULTS = Object.freeze({
  maxLines: 600,
  maxCrammedLines: 0,
  maxHookStateCalls: 12,
  maxInputProps: 16,
});

const SCOPE = ['apps', 'packages', 'apps/mobile/tools'];
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_FILE = /\.(?:test|spec|test-support|typecheck)\.[^.]+$|\.d\.ts$/;
const SKIP_SEGMENT =
  /(?:^|\/)(?:node_modules|dist|build|__tests__|test-fixtures|fixtures|evidence|\.expo|ios|android|src-tauri)\//;
const SKIP_DIR_NAMES = new Set([
  'node_modules', 'dist', 'build', '__tests__', 'test-fixtures',
  'fixtures', 'evidence', '.expo', 'ios', 'android', 'src-tauri', '.git',
]);
const DEFAULT_METRIC_KEYS = ['maxLines', 'maxCrammedLines', 'maxHookStateCalls', 'maxInputProps'];
const ALLOWED_METRIC_KEYS = new Set([...DEFAULT_METRIC_KEYS, 'maxStatements']);

function readGeneratedExclusions(root) {
  try {
    const parsed = JSON.parse(readFileSync(path.join(root, 'docs/architecture/invariants.json'), 'utf8'));
    const rule = parsed?.rules?.find((item) => item.id === 'code.file-lines' || item.kind === 'file-lines');
    return new Set(Array.isArray(rule?.generated) ? rule.generated : []);
  } catch {
    return new Set();
  }
}

function walkDirectory(root, dirRel, found) {
  const abs = path.join(root, dirRel);
  if (!existsSync(abs)) return;
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIR_NAMES.has(entry.name)) walkDirectory(root, `${dirRel}/${entry.name}`, found);
    } else if (entry.isFile()) {
      found.add(`${dirRel}/${entry.name}`);
    }
  }
}

function runGit(root, args) {
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function listProductionFiles(root) {
  const generated = readGeneratedExclusions(root);
  const rawFiles = new Set();
  if (existsSync(path.join(root, '.git'))) {
    const out = runGit(root, [
      'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SCOPE,
    ]);
    for (const file of (out ?? '').split('\0')) {
      if (file) rawFiles.add(file);
    }
  } else {
    for (const dir of SCOPE) walkDirectory(root, dir, rawFiles);
  }
  return [...rawFiles]
    .filter(
      (file) =>
        SOURCE_FILE.test(file) &&
        !SKIP_FILE.test(file) &&
        !SKIP_SEGMENT.test(file) &&
        !generated.has(file),
    )
    .sort();
}

function parseBaselineJson(raw) {
  try {
    return { exists: true, data: JSON.parse(raw) };
  } catch (error) {
    return { exists: true, error: error.message };
  }
}

function readBaselineFile(root) {
  try {
    return parseBaselineJson(readFileSync(path.join(root, MODULE_SIMPLICITY_BASELINE_PATH), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    return { exists: true, error: String(error) };
  }
}

function readBaselineAtRef(root, base) {
  if (!base || !existsSync(path.join(root, '.git'))) return { exists: false };
  const raw = runGit(root, ['show', `${base}:${MODULE_SIMPLICITY_BASELINE_PATH}`]);
  return raw === null ? { exists: false } : parseBaselineJson(raw);
}

function validateBaselineSchema(baseline) {
  const prefix = `[code.module-simplicity] ${MODULE_SIMPLICITY_BASELINE_PATH}`;
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return [`${prefix} must be a JSON object.`];
  }
  const errors = [];
  if (baseline.schemaVersion !== 1) errors.push(`${prefix} schemaVersion must be 1.`);
  if (!baseline.defaults || typeof baseline.defaults !== 'object' || Array.isArray(baseline.defaults)) {
    errors.push(`${prefix} must declare defaults.`);
  } else {
    for (const key of DEFAULT_METRIC_KEYS) {
      if (baseline.defaults[key] !== MODULE_SIMPLICITY_DEFAULTS[key]) {
        errors.push(`${prefix} defaults.${key} must remain ${MODULE_SIMPLICITY_DEFAULTS[key]}.`);
      }
    }
  }
  if (!baseline.files || typeof baseline.files !== 'object' || Array.isArray(baseline.files)) {
    errors.push(`${prefix} must declare a "files" map.`);
    return errors;
  }
  for (const [file, entry] of Object.entries(baseline.files)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push(`${prefix}: ${file} entry must be an object.`);
      continue;
    }
    for (const [key, value] of Object.entries(entry)) {
      if (!ALLOWED_METRIC_KEYS.has(key)) errors.push(`${prefix}: ${file} has unknown metric "${key}".`);
      else if (!Number.isInteger(value) || value < 0) {
        errors.push(`${prefix}: ${file}.${key} must be a non-negative integer.`);
      }
    }
    if (
      typeof entry.maxLines === 'number' &&
      entry.maxLines > MODULE_SIMPLICITY_DEFAULTS.maxLines &&
      entry.maxStatements === undefined
    ) {
      errors.push(`${prefix}: ${file} has maxLines > ${MODULE_SIMPLICITY_DEFAULTS.maxLines} without maxStatements.`);
    }
  }
  return errors;
}

function checkBaselineRelaxations(baseFiles, headFiles) {
  const prefix = `[code.module-simplicity] ${MODULE_SIMPLICITY_BASELINE_PATH}`;
  const errors = [];
  for (const [file, headEntry] of Object.entries(headFiles)) {
    const baseEntry = baseFiles[file];
    if (!baseEntry) {
      errors.push(
        `${prefix}: adding new file "${file}" to the legacy baseline is forbidden. Refactor the module within the default ceilings instead.`,
      );
      continue;
    }
    for (const key of DEFAULT_METRIC_KEYS) {
      const before = baseEntry[key] ?? MODULE_SIMPLICITY_DEFAULTS[key];
      const after = headEntry[key] ?? MODULE_SIMPLICITY_DEFAULTS[key];
      if (after > before) {
        errors.push(
          `${prefix}: ${file} raised ${key} from ${before} to ${after}. Baseline ceilings may only shrink or be removed.`,
        );
      }
    }
    if (headEntry.maxStatements !== undefined) {
      if (baseEntry.maxStatements === undefined) {
        errors.push(
          `${prefix}: ${file} added maxStatements (${headEntry.maxStatements}) without a prior over-${MODULE_SIMPLICITY_DEFAULTS.maxLines}-line baseline.`,
        );
      } else if (headEntry.maxStatements > baseEntry.maxStatements) {
        errors.push(
          `${prefix}: ${file} raised maxStatements from ${baseEntry.maxStatements} to ${headEntry.maxStatements}. Baseline ceilings may only shrink or be removed.`,
        );
      }
    }
  }
  return errors;
}

function readGitBaseContext(root, base) {
  if (!base || !existsSync(path.join(root, '.git'))) return null;
  const treeOut = runGit(root, ['ls-tree', '-r', '--name-only', '-z', base, '--', ...SCOPE]);
  const diffOut = runGit(root, ['diff', '--name-only', '-z', base, '--', ...SCOPE]);
  if (treeOut === null || diffOut === null) return null;
  return {
    treeFiles: new Set(treeOut.split('\0').filter(Boolean)),
    changedFiles: new Set(diffOut.split('\0').filter(Boolean)),
  };
}

function effectiveCap(defaultCap, baselineCap, baseActualValue, hasBase) {
  const fromBaseline = baselineCap ?? defaultCap;
  if (!hasBase) return fromBaseline;
  if (baseActualValue === undefined) return defaultCap;
  return Math.max(defaultCap, Math.min(fromBaseline, baseActualValue));
}

function judgeFileMetrics(file, current, entry, baseActual, hasBase) {
  const errors = [];
  const d = MODULE_SIMPLICITY_DEFAULTS;
  const lineLimit = effectiveCap(d.maxLines, entry?.maxLines, baseActual?.lines, hasBase);
  if (current.lines > lineLimit) {
    errors.push(
      `[code.module-simplicity] ${file}: ${current.lines} lines exceeds ceiling ${lineLimit} (default ${d.maxLines}). Split along domain boundaries and narrow responsibilities instead of compressing lines.`,
    );
  }
  if (current.lines > d.maxLines && entry?.maxStatements !== undefined) {
    const stmtLimit =
      hasBase && baseActual && baseActual.lines > d.maxLines
        ? Math.min(entry.maxStatements, baseActual.statements)
        : entry.maxStatements;
    if (current.statements > stmtLimit) {
      errors.push(
        `[code.module-simplicity] ${file}: ${current.statements} statements exceeds ceiling ${stmtLimit} on an over-${d.maxLines}-line legacy file. Do not shave blank lines or comments to add logic; extract a focused module instead.`,
      );
    }
  }
  const crammedLimit = effectiveCap(d.maxCrammedLines, entry?.maxCrammedLines, baseActual?.crammedLines, hasBase);
  if (current.crammedLines > crammedLimit) {
    const sample = current.crammedLineNumbers.slice(0, 5).join(', ');
    errors.push(
      `[code.module-simplicity] ${file}: ${current.crammedLines} line(s) with multiple sibling statements (lines ${sample}) exceeds ceiling ${crammedLimit}. Put each statement on its own line instead of cramming.`,
    );
  }
  const hookLimit = effectiveCap(d.maxHookStateCalls, entry?.maxHookStateCalls, baseActual?.hookStateCalls, hasBase);
  if (current.hookStateCalls > hookLimit) {
    errors.push(
      `[code.module-simplicity] ${file}: ${current.hookStateCalls} React hook state/effect calls (useState/useReducer/useEffect/useLayoutEffect) exceeds ceiling ${hookLimit} (default ${d.maxHookStateCalls}). Consolidate derived state or split independent state owners.`,
    );
  }
  const inputLimit = effectiveCap(d.maxInputProps, entry?.maxInputProps, baseActual?.inputProps, hasBase);
  if (current.inputProps > inputLimit) {
    errors.push(
      `[code.module-simplicity] ${file}: ${current.inputProps} input properties (${current.maxInputTarget}) exceeds ceiling ${inputLimit} (default ${d.maxInputProps}). Narrow what this module or function knows about instead of passing a wide input bag.`,
    );
  }
  return errors;
}

/** Check production modules against the 600-line, anti-cramming, hook-state, and input-coupling ceilings. */
export function checkModuleSimplicity(root, base) {
  const headBaseline = readBaselineFile(root);
  const baseBaseline = readBaselineAtRef(root, base);

  if (!headBaseline.exists && !baseBaseline.exists) return [];
  if (!headBaseline.exists && baseBaseline.exists) {
    return [
      `[code.module-simplicity] ${MODULE_SIMPLICITY_BASELINE_PATH} was deleted relative to ${base}; removing the module simplicity baseline is forbidden.`,
    ];
  }
  if (headBaseline.error) {
    return [`[code.module-simplicity] ${MODULE_SIMPLICITY_BASELINE_PATH} could not be parsed: ${headBaseline.error}.`];
  }

  const errors = validateBaselineSchema(headBaseline.data);
  if (errors.length > 0) return errors;

  const baseFiles = baseBaseline.exists && baseBaseline.data?.files ? baseBaseline.data.files : null;
  if (baseFiles) errors.push(...checkBaselineRelaxations(baseFiles, headBaseline.data.files));

  const baseGit = readGitBaseContext(root, base);
  const hasBase = baseGit !== null;
  const d = MODULE_SIMPLICITY_DEFAULTS;

  for (const file of listProductionFiles(root)) {
    let source;
    try {
      source = readFileSync(path.join(root, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    errors.push(...checkChatScroll(file, source));
    const current = measureModuleSimplicity(file, source);
    if (
      current.lines <= d.maxLines &&
      current.crammedLines <= d.maxCrammedLines &&
      current.hookStateCalls <= d.maxHookStateCalls &&
      current.inputProps <= d.maxInputProps
    ) {
      continue;
    }

    const headEntry = headBaseline.data.files[file];
    const entry = baseFiles && !(file in baseFiles) ? undefined : headEntry;
    let baseActual;
    if (hasBase && entry) {
      if (!baseGit.treeFiles.has(file)) baseActual = undefined;
      else if (baseGit.changedFiles.has(file)) {
        const baseSource = runGit(root, ['show', `${base}:${file}`]);
        baseActual = baseSource === null ? undefined : measureModuleSimplicity(file, baseSource);
      } else {
        baseActual = current;
      }
    }
    errors.push(...judgeFileMetrics(file, current, entry, baseActual, hasBase));
  }
  return errors;
}

function buildBaselineSnapshot(root) {
  const d = MODULE_SIMPLICITY_DEFAULTS;
  const files = {};
  for (const file of listProductionFiles(root)) {
    let source;
    try {
      source = readFileSync(path.join(root, file), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const metrics = measureModuleSimplicity(file, source);
    const entry = {};
    if (metrics.lines > d.maxLines) {
      entry.maxLines = metrics.lines;
      entry.maxStatements = metrics.statements;
    }
    if (metrics.crammedLines > d.maxCrammedLines) entry.maxCrammedLines = metrics.crammedLines;
    if (metrics.hookStateCalls > d.maxHookStateCalls) entry.maxHookStateCalls = metrics.hookStateCalls;
    if (metrics.inputProps > d.maxInputProps) entry.maxInputProps = metrics.inputProps;
    if (Object.keys(entry).length > 0) files[file] = entry;
  }
  return { schemaVersion: 1, defaults: { ...d }, files };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const rootFlag = args.indexOf('--root');
  const root =
    rootFlag === -1
      ? path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
      : path.resolve(args[rootFlag + 1]);
  if (args.includes('--write-baseline')) {
    const baseline = buildBaselineSnapshot(root);
    writeFileSync(path.join(root, MODULE_SIMPLICITY_BASELINE_PATH), `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`Wrote ${Object.keys(baseline.files).length} legacy entries to ${MODULE_SIMPLICITY_BASELINE_PATH}.`);
  } else {
    const baseFlag = args.indexOf('--base');
    const base = baseFlag === -1 ? undefined : args[baseFlag + 1];
    const errors = checkModuleSimplicity(root, base);
    for (const error of errors) console.error(error);
    if (errors.length > 0) process.exitCode = 1;
    else console.log('Module simplicity check passed.');
  }
}
