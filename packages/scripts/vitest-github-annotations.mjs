import { fileURLToPath } from 'node:url';
import { MAX_CI_ANNOTATIONS, formatGitHubAnnotation, sanitizeAnnotationText, toRepoRelativePath } from './ci-annotations.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

function taskFullName(task) {
  const parts = [];
  for (let current = task; current; current = current.suite) {
    if (current.type === 'suite' && current.mode === 'run' && current.filepath && current.name === current.file?.name) continue;
    if (current.name) parts.unshift(current.name);
  }
  return parts.join(' > ') || task.name || 'failed test';
}

function collectFailedTasks(tasks, out = []) {
  for (const task of tasks ?? []) {
    if (task.type === 'suite') collectFailedTasks(task.tasks, out);
    if (task.result?.state === 'fail' && (task.type === 'test' || task.type === 'custom' || (task.result.errors?.length ?? 0) > 0)) {
      out.push(task);
    }
  }
  return out;
}

function errorLocation(error, fallbackFile, fallbackLine) {
  for (const frame of error?.stacks ?? []) {
    const candidate = toRepoRelativePath(frame?.file, REPO_ROOT);
    if (candidate && !candidate.includes('node_modules/') && !candidate.startsWith('/')) {
      return { file: candidate, line: Number(frame.line) || fallbackLine || 1 };
    }
  }
  const file = toRepoRelativePath(fallbackFile, REPO_ROOT);
  return { file, line: fallbackLine || 1 };
}

function errorSummary(error) {
  const name = typeof error?.name === 'string' && error.name.trim() ? error.name.trim() : '';
  const rawMessage = typeof error?.message === 'string' && error.message.trim()
    ? error.message
    : typeof error?.stackStr === 'string' ? error.stackStr : String(error ?? 'test failed');
  const line = sanitizeAnnotationText(rawMessage, 240);
  if (!name || line.startsWith(`${name}:`) || line === name) return line || 'test failed';
  return sanitizeAnnotationText(`${name}: ${line}`, 240);
}

/** Vitest reporter that always emits repo-relative GitHub Actions ::error annotations. */
export default class VitestGitHubAnnotationsReporter {
  onInit(ctx) {
    this.ctx = ctx;
  }

  onFinished(files = [], errors = []) {
    const seen = new Set();
    let emitted = 0;
    const emit = annotation => {
      if (emitted >= MAX_CI_ANNOTATIONS) return;
      const line = formatGitHubAnnotation(annotation);
      if (!line || seen.has(line)) return;
      seen.add(line);
      emitted++;
      if (this.ctx?.logger?.log) this.ctx.logger.log(line);
      else console.log(line);
    };

    for (const error of errors ?? []) {
      const loc = errorLocation(error, undefined, 1);
      emit({ file: loc.file, line: loc.line, title: 'Unhandled error', message: errorSummary(error) });
    }

    for (const file of files ?? []) {
      const failed = collectFailedTasks(file.tasks);
      if (!failed.length && file.result?.state === 'fail') {
        for (const error of file.result.errors ?? []) {
          const loc = errorLocation(error, file.filepath, 1);
          emit({ file: loc.file, line: loc.line, title: toRepoRelativePath(file.filepath, REPO_ROOT) ?? file.name, message: errorSummary(error) });
        }
        continue;
      }
      for (const task of failed) {
        const title = taskFullName(task);
        const taskErrors = task.result?.errors?.length ? task.result.errors : [{ message: 'test failed' }];
        for (const error of taskErrors) {
          const loc = errorLocation(error, file.filepath, task.location?.line);
          emit({ file: loc.file, line: loc.line, title, message: errorSummary(error) });
        }
      }
    }
  }
}
