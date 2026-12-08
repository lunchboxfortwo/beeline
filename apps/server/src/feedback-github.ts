import { GitHubHttpError, type GitHubAppClient } from './auth/github.js';
import type { SqlDatabase } from './database.js';
import type { ReleaseIdentity } from './feedback-shipped.js';

const versionTag = /^v\d+\.\d+\.\d+(?:-rc\.\d+)?$/;
const tagRef = (version: string) => encodeURIComponent(`refs/tags/${version}`);

type PublishedRelease = { tag_name: string; published_at: string; id: number };

/**
 * The GitHub reads the feedback loop makes: whether a fix pull request in the
 * configured repository merged, and whether a release commit contains that
 * merge. Installation tokens are downgraded to read access on that one
 * repository, which must already be in the Beeline GitHub App's catalog.
 */
export class FeedbackGitHub {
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
    const { token } = await this.app.installationToken(Number(installed.installation_id), {
      repositoryIds: [Number(installed.repository_id)],
      permissions,
    });
    return { token, fullName: installed.full_name };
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

  async publishedFixes(repository: string, release: ReleaseIdentity) {
    const { token, fullName } = await this.token(repository, {
      pull_requests: 'read',
      contents: 'read',
    });
    const releases: PublishedRelease[] = [];
    for (let page = 1; ; page++) {
      const rows = await this.app.readRepositoryJson(
        token, fullName, `releases?per_page=100&page=${page}`,
      );
      if (!Array.isArray(rows)) throw new Error('GitHub release listing is invalid');
      releases.push(...rows.filter((row) =>
        row?.draft === false && row.published_at && versionTag.test(row.tag_name),
      ));
      if (rows.length < 100) break;
    }
    releases.sort((a, b) => a.published_at.localeCompare(b.published_at) || a.id - b.id);
    const serving = releases.findIndex(({ tag_name }) => tag_name === release.version);
    if (serving < 0) return;
    const { sha } = await this.app.readRepositoryJson(token, fullName, `commits/${tagRef(release.version)}`);
    if (sha !== release.sha) return;

    const earlierReleases = releases.slice(0, serving);
    const contains = async (mergeSha: string, commit: string) => {
      if (mergeSha === commit) return true;
      const { status } = await this.app.readRepositoryJson(
        token, fullName, `compare/${encodeURIComponent(mergeSha)}...${commit}?per_page=1`,
      );
      if (status === 'ahead' || status === 'identical') return true;
      if (status === 'behind' || status === 'diverged') return false;
      throw new Error('GitHub release comparison has no valid status');
    };
    return async (number: number) => {
      const pull = await this.app.readPullRequest(token, fullName, number);
      if (!pull.merged || !pull.mergeCommitSha || !await contains(pull.mergeCommitSha, release.sha))
        return;
      for (const { tag_name } of earlierReleases) {
        if (await contains(pull.mergeCommitSha, tagRef(tag_name))) return tag_name;
      }
      return release.version;
    };
  }
}
