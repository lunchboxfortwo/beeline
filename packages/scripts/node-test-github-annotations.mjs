import { fileURLToPath } from 'node:url';
import { formatStepAnnotations, sanitizeAnnotationText, toRepoRelativePath } from './ci-annotations.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Node test-runner reporter emitting GitHub Actions ::error annotations for failed tests. */
export default async function* nodeTestGitHubAnnotations(source) {
  const enabled = process.env.GITHUB_ACTIONS === 'true' || process.env.CI_EMIT_ANNOTATIONS === 'true';
  const items = [];
  for await (const event of source) {
    if (!enabled || event.type !== 'test:fail') continue;
    const data = event.data ?? {};
    const cause = data.details?.error?.cause ?? data.details?.error;
    // Skip suite-level rollups that only wrap child subtest failures.
    if (cause?.code === 'ERR_TEST_FAILURE' && cause?.failureType === 'subtestsFailed') continue;
    const file = toRepoRelativePath(data.file, REPO_ROOT);
    const line = Number.isSafeInteger(data.line) && data.line > 0 ? data.line : (file ? 1 : undefined);
    const title = data.name || 'node:test failure';
    const message = sanitizeAnnotationText(cause?.message ?? cause ?? 'test failed', 240);
    items.push({ file, line, title, message });
  }
  for (const formatted of formatStepAnnotations(items)) {
    yield `${formatted}\n`;
  }
}
