import type { Logger } from 'pino';

import { ConflictError } from '../common/errors/domain-errors';
import { resolveToken, type TokenSource } from './github-app';
import type { PageChange } from './pages-git.store';

/** What GitHub says about a change's pull request checks. */
export type ChecksState = 'passed' | 'pending' | 'failed';
export interface ChecksResult {
  state: ChecksState;
  /** Names of the checks that failed, when `state` is `failed`. */
  failing: string[];
}

const FAILED_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
]);

export interface GithubPrsOptions {
  /** `owner/name`. */
  repo: string;
  /** A token, or a function that returns a current one (the GitHub App). */
  token: TokenSource;
  /** The live branch the pull request is opened against. */
  base: string;
}

/**
 * `owner/name` for a github.com remote URL, or null for anything else (a local
 * path, another host), in which case no pull requests are opened.
 */
export function githubRepoOf(remote: string | undefined): string | null {
  const match = /^(?:https:\/\/|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
    remote ?? '',
  );
  return match?.[1] ?? null;
}

/**
 * Opens a GitHub pull request for each change, so the edit is visible (and
 * linkable) on GitHub. Best effort: the change itself lives on its `cms/<id>`
 * branch whether or not this works, and publishing never waits on it.
 *
 * Publishing from Looma merges the pull request here (`merge`) once its checks pass.
 */
export class GithubPrs {
  constructor(
    private readonly options: GithubPrsOptions,
    private readonly logger: Logger,
  ) {}

  /** The pull request URL, or null if it could not be opened. */
  async open(change: PageChange): Promise<string | null> {
    try {
      const response = await this.call('POST', '/pulls', {
        title: `Edit page ${change.slug}: ${change.title}`.slice(0, 200),
        head: `cms/${change.id}`,
        base: this.options.base,
        body: [
          `Page: \`${change.slug}\``,
          `Saved-By: ${who(change.maker)}`,
          '',
          'Opened from Looma. Once the checks pass, publish it from Looma: Looma merges this pull request and the page goes live.',
        ].join('\n'),
      });
      return ((await response.json()) as { html_url?: string }).html_url ?? null;
    } catch (error) {
      this.logger.warn({ err: error, change: change.id }, 'could not open the pull request');
      return null;
    }
  }

  /** Open pull request URL by change id. Empty when GitHub cannot be reached. */
  async openByChange(): Promise<Map<string, string>> {
    const byChange = new Map<string, string>();
    try {
      const response = await this.call('GET', '/pulls?state=open&per_page=100');
      for (const pr of (await response.json()) as { html_url: string; head: { ref: string } }[]) {
        const id = /^cms\/([0-9a-f]{12})$/.exec(pr.head.ref)?.[1];
        if (id) byChange.set(id, pr.html_url);
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'could not list pull requests');
    }
    return byChange;
  }

  /** The open pull request for a change: its number and the commit its checks run on. */
  private async pullFor(id: string): Promise<{ number: number; sha: string }> {
    const owner = this.options.repo.split('/')[0] ?? '';
    const response = await this.call(
      'GET',
      `/pulls?state=open&head=${encodeURIComponent(`${owner}:cms/${id}`)}`,
    );
    const pr = ((await response.json()) as { number: number; head: { sha: string } }[])[0];
    if (!pr) throw new ConflictError('This change has no open pull request on GitHub.');
    return { number: pr.number, sha: pr.head.sha };
  }

  /**
   * Whether every check on the change's pull request has passed. No checks yet counts as
   * pending (a workflow may not have started), so an empty answer never lets a page through.
   */
  async checks(id: string): Promise<ChecksResult> {
    const { sha } = await this.pullFor(id);
    const runs = (await (
      await this.call('GET', `/commits/${sha}/check-runs?per_page=100`)
    ).json()) as {
      check_runs: { name: string; status: string; conclusion: string | null }[];
    };
    const status = (await (await this.call('GET', `/commits/${sha}/status`)).json()) as {
      statuses: { context: string; state: string }[];
    };
    const failing: string[] = [];
    let pending = runs.check_runs.length + status.statuses.length === 0;
    for (const run of runs.check_runs) {
      if (run.status !== 'completed') pending = true;
      else if (FAILED_CONCLUSIONS.has(run.conclusion ?? '')) failing.push(run.name);
    }
    for (const s of status.statuses) {
      if (s.state === 'pending') pending = true;
      else if (s.state !== 'success') failing.push(s.context);
    }
    if (failing.length > 0) return { state: 'failed', failing };
    return { state: pending ? 'pending' : 'passed', failing: [] };
  }

  /**
   * Merges the change's pull request. The people involved go in the commit message, so
   * GitHub is the audit trail: who saved it and who published it.
   */
  async merge(
    change: PageChange,
    publisher: { email: string; name: string | null },
  ): Promise<void> {
    const { number, sha } = await this.pullFor(change.id);
    const response = await this.send('PUT', `/pulls/${number}/merge`, {
      merge_method: 'merge',
      sha,
      commit_title: `Publish page ${change.slug} (#${number})`,
      commit_message: [
        `Looma-Slug: ${change.slug}`,
        `Looma-Maker: ${who(change.maker)}`,
        `Looma-Published-By: ${who(publisher)}`,
      ].join('\n'),
    });
    if (!response.ok) {
      const detail = ((await response.json().catch(() => ({}))) as { message?: string }).message;
      // 405: not mergeable (required checks not green, conflict). 409: the branch moved on.
      throw new ConflictError(`GitHub did not merge the change: ${detail ?? response.status}`);
    }
    // Merged: the branch has done its job. A leftover branch is harmless, so this is best effort.
    await this.send('DELETE', `/git/refs/heads/cms/${change.id}`).catch((error: unknown) => {
      this.logger.warn({ err: error, change: change.id }, 'could not delete the merged branch');
    });
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const response = await this.send(method, path, body);
    if (!response.ok) throw new Error(`GitHub ${method} ${path}: ${response.status}`);
    return response;
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    const token = await resolveToken(this.options.token);
    return fetch(`https://api.github.com/repos/${this.options.repo}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'looma-service',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
  }
}

function who(person: { email: string; name: string | null }): string {
  return person.name ? `${person.name} <${person.email}>` : person.email;
}
