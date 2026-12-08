import { GitHubHttpError, type GitHubAppClient } from './auth/github.js';
import type { SqlDatabase } from './database.js';
import type { FeedbackPullRequests } from './feedback.js';
import type { FeedbackRelease } from './feedback-shipped.js';

const versionTag = /^v\d+\.\d+\.\d+(?:-rc\.\d+)?$/;
const tagRef = (version: string) => encodeURIComponent(`refs/tags/${version}`);

type PublishedRelease = { version: string; publishedAt: number; id: number };

/**
 * The GitHub reads the feedback loop makes: whether a fix pull request in the
 * configured repository merged, and whether a release commit contains that
 * merge. Installation tokens are downgraded to read access on that one
 * repository, which must already be in the Beeline GitHub App's catalog.
 */
export class FeedbackGitHub implements FeedbackPullRequests {
  constructor(
    private readonly database: SqlDatabase,
    private readonly app: GitHubAppClient,
  ) {}

  private async token(repository: string, permissions: Record<string, 'read'>) {
    const installed = (
      await this.database.query<{
        installation_id: string;
        repository_id: string;
        full_name: string;
      }>(
        `SELECT installation_id,repository_id,full_name FROM github_repositories
         WHERE lower(full_name)=lower($1) AND active LIMIT 1`,
        [repository],
      )
    ).rows[0];
    if (!installed) throw new Error(`${repository} is not installed for the Beeline GitHub App`);
    const token = await this.app.installationToken(Number(installed.installation_id), {
      repositoryIds: [Number(installed.repository_id)],
      permissions,
    });
    return { token: token.token, fullName: installed.full_name };
  }

  async merged(repository: string, number: number): Promise<boolean> {
    const { token, fullName } = await this.token(repository, { pull_requests: 'read' });
    try {
      return (await this.app.readPullRequest(token, fullName, number)).merged;
    } catch (error) {
      if (error instanceof GitHubHttpError && error.status === 404) return false;
      throw error;
    }
  }

  async publishedFixes(repository: string, release: FeedbackRelease) {
    const { token, fullName } = await this.token(repository, {
      pull_requests: 'read',
      contents: 'read',
    });
    const releases: PublishedRelease[] = [];
    for (let page = 1; ; page++) {
      const rows: unknown = await this.app.readRepositoryJson(
        token, fullName, `releases?per_page=100&page=${page}`,
      );
      if (!Array.isArray(rows)) throw new Error('GitHub release listing is invalid');
      for (const row of rows as { draft?: boolean; tag_name?: string; published_at?: string; id: number }[]) {
        if (row?.draft !== false || !row.tag_name || !versionTag.test(row.tag_name) || !row.published_at) continue;
        const publishedAt = Date.parse(row.published_at);
        if (!Number.isFinite(publishedAt) || !Number.isSafeInteger(row.id))
          throw new Error('GitHub release has invalid publication metadata');
        releases.push({ version: row.tag_name, publishedAt, id: row.id });
      }
      if (rows.length < 100) break;
    }
    releases.sort((a, b) => a.publishedAt - b.publishedAt || a.id - b.id);
    const serving = releases.findIndex(({ version }) => version === release.version);
    if (serving < 0) return undefined;
    const tag = await this.app.readRepositoryJson(token, fullName, `commits/${tagRef(release.version)}`);
    if (tag.sha !== release.sha) return undefined;

    const earlierReleases = releases.slice(0, serving);
    const contains = async (mergeSha: string, commit: string) => {
      if (mergeSha === commit) return true;
      const comparison = await this.app.readRepositoryJson(
        token, fullName, `compare/${encodeURIComponent(mergeSha)}...${commit}?per_page=1`,
      );
      if (comparison.status === 'ahead' || comparison.status === 'identical') return true;
      if (comparison.status === 'behind' || comparison.status === 'diverged') return false;
      throw new Error('GitHub release comparison has no valid status');
    };
    return async (number: number): Promise<string | undefined> => {
      const pull = await this.app.readPullRequest(token, fullName, number);
      if (!pull.merged || !pull.mergeCommitSha || !await contains(pull.mergeCommitSha, release.sha))
        return undefined;
      for (const { version } of earlierReleases) {
        if (await contains(pull.mergeCommitSha, tagRef(version))) return version;
      }
      return release.version;
    };
  }
}
