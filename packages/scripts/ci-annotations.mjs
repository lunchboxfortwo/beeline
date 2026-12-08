import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// GitHub Actions retains at most 10 error annotations per step.
const MAX_STEP_ANNOTATIONS = 10;
const MAX_CAPTURED_BYTES = 512_000;
const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

function escapeAnnotationProperty(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C');
}

function escapeAnnotationData(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

export function sanitizeAnnotationText(value, max = 300) {
  const first = String(value ?? '')
    .replace(ANSI_ESCAPE, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) ?? '';
  const cleaned = first.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function toRepoRelativePath(filePath, root) {
  if (!filePath) return undefined;
  let normalized = String(filePath).trim().replace(/^file:\/\//, '').replaceAll('\\', '/');
  if (!normalized) return undefined;
  if (root && normalized.startsWith('/')) {
    const rel = relative(root, normalized).replaceAll('\\', '/');
    if (rel && !rel.startsWith('..') && !rel.startsWith('/')) normalized = rel;
  }
  return normalized.replace(/^\.\//, '');
}

export function formatGitHubAnnotation({ file, line, title, message }) {
  const cleanMessage = sanitizeAnnotationText(message, 300);
  if (!cleanMessage) return '';
  const props = [];
  if (file) props.push(`file=${escapeAnnotationProperty(file)}`);
  if (Number.isSafeInteger(line) && line > 0) props.push(`line=${line}`);
  const cleanTitle = title ? sanitizeAnnotationText(title, 160) : '';
  if (cleanTitle) props.push(`title=${escapeAnnotationProperty(cleanTitle)}`);
  const header = props.length ? `::error ${props.join(',')}::` : '::error::';
  return `${header}${escapeAnnotationData(cleanMessage)}`;
}

/**
 * Format deduplicated step annotations within GitHub Actions' 10-error-per-step cap.
 * When more than `max` annotations exist, reserve the last slot for `::error::and M more`.
 */
export function formatStepAnnotations(items, max = MAX_STEP_ANNOTATIONS) {
  if (max <= 0) return [];
  const formatted = [];
  const seen = new Set();
  for (const item of items) {
    const line = formatGitHubAnnotation(item);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    formatted.push(line);
  }
  if (formatted.length <= max) return formatted;
  if (max === 1) return [formatGitHubAnnotation({ message: `and ${formatted.length} more` })];
  const keep = max - 1;
  return [...formatted.slice(0, keep), formatGitHubAnnotation({ message: `and ${formatted.length - keep} more` })];
}

/** Discover workspace package names and repo-relative directories from root package.json. */
export function loadWorkspacePackageDirs(root = DEFAULT_ROOT) {
  const dirs = {};
  const manifestPath = join(root, 'package.json');
  if (!existsSync(manifestPath)) return dirs;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return dirs;
  }
  const workspaces = Array.isArray(manifest?.workspaces)
    ? manifest.workspaces
    : Array.isArray(manifest?.workspaces?.packages) ? manifest.workspaces.packages : [];
  for (const entry of workspaces) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    const candidates = entry.endsWith('/*')
      ? (() => {
          const parent = join(root, entry.slice(0, -2));
          if (!existsSync(parent)) return [];
          return readdirSync(parent, { withFileTypes: true })
            .filter(dirent => dirent.isDirectory())
            .map(dirent => `${entry.slice(0, -2)}/${dirent.name}`);
        })()
      : [entry.replace(/\/+$/, '')];
    for (const relDir of candidates) {
      const pkgPath = join(root, relDir, 'package.json');
      if (!existsSync(pkgPath)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (typeof pkg?.name === 'string' && pkg.name.trim()) {
          dirs[pkg.name.trim()] = relDir.replaceAll('\\', '/').replace(/^\.\//, '');
        }
      } catch {
        // Ignore unreadable workspace manifests.
      }
    }
  }
  return dirs;
}

function resolveTypeScriptFile(rawFile, pkg, packageDirs) {
  const file = rawFile.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (pkg && packageDirs[pkg] && !file.startsWith(`${packageDirs[pkg]}/`) && !/^(?:apps|packages)\//.test(file)) {
    return `${packageDirs[pkg]}/${file}`;
  }
  if (!pkg && file.startsWith('sources/')) return `apps/mobile/${file}`;
  return file;
}

function createAnnotationCollector(root) {
  const results = [];
  const seen = new Set();
  const push = item => {
    const message = sanitizeAnnotationText(item.message, 300);
    if (!message) return;
    const file = item.file ? toRepoRelativePath(item.file, root) : undefined;
    const line = Number.isSafeInteger(item.line) && item.line > 0 ? item.line : (file ? 1 : undefined);
    const title = item.title ? sanitizeAnnotationText(item.title, 160) : undefined;
    const key = `${file ?? ''}|${line ?? ''}|${title ?? ''}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ ...(file ? { file } : {}), ...(line ? { line } : {}), ...(title ? { title } : {}), message });
  };
  return { results, push };
}

/**
 * Extract TypeScript compiler diagnostics from compiler commands (`turbo run typecheck`, `tsc`).
 * Rejects turbo-style prefixes whose package name is not a workspace in `packageDirs`.
 */
export function extractCompilerAnnotations(output, options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const packageDirs = { ...loadWorkspacePackageDirs(root), ...(options.packageDirs ?? {}) };
  const { results, push } = createAnnotationCollector(root);

  const lines = String(output ?? '').replace(ANSI_ESCAPE, '').split(/\r?\n/);
  for (const entry of lines) {
    const raw = entry.trim();
    if (!raw || /^::(?:error|warning|notice)[ :]/i.test(raw)) continue;

    let pkg;
    let body = raw;
    const turboPrefix = /^(@?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?):[a-z0-9_-]+:\s+(.+)$/i.exec(raw);
    if (turboPrefix) {
      pkg = turboPrefix[1];
      if (!Object.hasOwn(packageDirs, pkg)) continue;
      body = turboPrefix[2].trim();
    }
    const tscParen = /^([^\s:(][^:(]*\.(?:[cm]?[jt]sx?|json))\((\d+),\d+\):\s*error\s+(TS\d+):\s*(.+)$/.exec(body);
    if (tscParen) {
      push({ file: resolveTypeScriptFile(tscParen[1], pkg, packageDirs), line: Number(tscParen[2]), title: tscParen[3], message: tscParen[4] });
      continue;
    }
    const tscColon = /^([^\s:][^:]*\.(?:[cm]?[jt]sx?|json)):(\d+):\d+\s*-\s*error\s+(TS\d+):\s*(.+)$/.exec(body);
    if (tscColon) {
      push({ file: resolveTypeScriptFile(tscColon[1], pkg, packageDirs), line: Number(tscColon[2]), title: tscColon[3], message: tscColon[4] });
    }
  }

  return results;
}

/**
 * Extract policy/guard diagnostics from TYPECHECK policy scripts.
 * Never parses TypeScript diagnostics or Node test output.
 */
export function extractPolicyAnnotations(output, options = {}) {
  const root = options.root ?? DEFAULT_ROOT;
  const { results, push } = createAnnotationCollector(root);

  const lines = String(output ?? '').replace(ANSI_ESCAPE, '').split(/\r?\n/);
  for (const entry of lines) {
    const raw = entry.trim();
    if (!raw || /^::(?:error|warning|notice)[ :]/i.test(raw)) continue;

    // 1. UI component & mobile design grammar policy: `path:line [rule] message`
    const uiRule = /^((?:apps|packages|docs|\.github)\/[^:\s]+):(\d+)\s+\[([^\]]+)\]\s+(.+)$/.exec(raw);
    if (uiRule) {
      push({ file: uiRule[1], line: Number(uiRule[2]), title: uiRule[3], message: uiRule[4] });
      continue;
    }

    // 2. Architecture invariants (dotted rule IDs): `[group.rule] path(:line)? message`
    const archRule = /^\[([a-z0-9_-]+\.[a-z0-9_.-]+)\]\s+(.+)$/i.exec(raw);
    if (archRule) {
      const rule = archRule[1];
      const rest = archRule[2];
      const withLoc = /^((?:apps|packages|docs|\.github)\/[^:\s]+)(?::(\d+))?:?\s+(.+)$/.exec(rest);
      if (withLoc) {
        push({ file: withLoc[1], line: withLoc[2] ? Number(withLoc[2]) : 1, title: rule, message: withLoc[3] });
      } else {
        push({ title: rule, message: rest });
      }
      continue;
    }

    // 3. Walls check: `not a wall: path fn: detail`
    const wallError = /^not a wall:\s+((?:apps|packages|docs|\.github)\/\S+)\s+(.+)$/.exec(raw);
    if (wallError) {
      push({ file: wallError[1], line: 1, title: 'check-walls', message: wallError[2] });
      continue;
    }

    // 4. Phone network channels: `... at path:line ...` or `(path:line)`
    const phoneChannel = /^(?:new phone network call site|.*call sites in .+ grew).*?((?:apps|packages)\/[^:\s)]+):(\d+)/.exec(raw);
    if (phoneChannel) {
      push({ file: phoneChannel[1], line: Number(phoneChannel[2]), title: 'phone-network-channels', message: raw });
      continue;
    }

    // 5. Repo file policy diagnostics: `apps/.../file.ext:line: message` or `apps/.../file.ext: message`
    const repoLoc = /^((?:apps|packages|docs|\.github)\/[^:\s]+):(\d+):\s+(.+)$/.exec(raw);
    if (repoLoc) {
      push({ file: repoLoc[1], line: Number(repoLoc[2]), message: repoLoc[3] });
      continue;
    }
    const repoFile = /^((?:apps|packages|docs|\.github)\/[^:\s]+\.[a-z0-9]+):\s+(.+)$/i.exec(raw);
    if (repoFile) {
      push({ file: repoFile[1], line: 1, message: repoFile[2] });
    }
  }

  return results;
}

async function runCommandWithAnnotations(argv) {
  const mode = argv[0];
  if (mode !== 'compiler' && mode !== 'policy') {
    throw new Error(`Expected mode "compiler" or "policy", got ${JSON.stringify(mode)}`);
  }
  const sepIndex = argv[1] === '--' ? 2 : 1;
  const [command, ...args] = argv.slice(sepIndex);
  if (!command) throw new Error('Expected a command to execute');

  const child = spawn(command, args, { stdio: ['inherit', 'pipe', 'pipe'] });
  let captured = '';
  const record = (chunk, stream) => {
    stream.write(chunk);
    const text = chunk.toString('utf8');
    captured = captured.length + text.length > MAX_CAPTURED_BYTES
      ? `${captured}${text}`.slice(-MAX_CAPTURED_BYTES)
      : `${captured}${text}`;
  };
  child.stdout.on('data', chunk => record(chunk, process.stdout));
  child.stderr.on('data', chunk => record(chunk, process.stderr));

  const forwardSignal = signal => {
    try { child.kill(signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const onInterrupt = () => forwardSignal('SIGINT');
  const onTerminate = () => forwardSignal('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);

  const { code, signal } = await new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('close', (exitCode, exitSignal) => resolveExit({ code: exitCode, signal: exitSignal }));
  });
  process.removeListener('SIGINT', onInterrupt);
  process.removeListener('SIGTERM', onTerminate);

  if (code !== 0 && !signal) {
    const alreadyEmitted = (captured.match(/^::error[ :]/gm) ?? []).length;
    const remaining = Math.max(0, MAX_STEP_ANNOTATIONS - alreadyEmitted);
    const items = mode === 'compiler'
      ? extractCompilerAnnotations(captured, { root: DEFAULT_ROOT })
      : extractPolicyAnnotations(captured, { root: DEFAULT_ROOT });
    for (const formatted of formatStepAnnotations(items, remaining)) {
      console.log(formatted);
    }
  }
  process.exitCode = code ?? 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCommandWithAnnotations(process.argv.slice(2));
}
