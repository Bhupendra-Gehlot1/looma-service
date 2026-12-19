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

/** What GitHub says about a change's pull request, including whether it is already merged. */
export interface PullRequestStatus {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  /** The merge commit when the PR is merged; null when GitHub omits it. */
  mergeCommit: string | null;
  sha: string;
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

  private toStatus(pr: {
    number: number;
    state: string;
    merged: boolean;
    merge_commit?: { sha?: string } | null;
    head: { sha: string };
  }): PullRequestStatus {
    return {
      number: pr.number,
      state: pr.state === 'open' ? 'open' : 'closed',
      merged: pr.merged,
      mergeCommit: pr.merge_commit?.sha ?? null,
      sha: pr.head.sha,
    };
  }

  /**
   * The pull request for a change whether it is open, closed, or already merged, or
   * null when there is none. A retry after a lost response uses this to tell "already
   * merged" (succeed idempotently) from "closed without merging" (a pre-merge failure).
   */
  async status(id: string): Promise<PullRequestStatus | null> {
    const owner = this.options.repo.split('/')[0] ?? '';
    const response = await this.call(
      'GET',
      `/pulls?state=all&head=${encodeURIComponent(`${owner}:cms/${id}`)}`,
    );
    const list = (await response.json()) as {
      number: number;
      state: string;
      merged: boolean;
      merge_commit?: { sha?: string } | null;
      head: { sha: string };
    }[];
    const pr = list[0];
    return pr ? this.toStatus(pr) : null;
  }

  private async statusByNumber(number: number): Promise<PullRequestStatus | null> {
    const response = await this.call('GET', `/pulls/${number}`);
    const pr = (await response.json()) as {
      number: number;
      state: string;
      merged: boolean;
      merge_commit?: { sha?: string } | null;
      head: { sha: string };
    };
    return this.toStatus(pr);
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
   *
   * Resolves with the merge commit SHA (or null if GitHub omits it). If the pull request
   * was already merged — for example another attempt won the race — this returns the
   * existing merge commit instead of failing.
   */
  async merge(
    change: PageChange,
    publisher: { email: string; name: string | null },
  ): Promise<string | null> {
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
    if (response.ok) {
      const data = (await response.json().catch(() => ({}))) as {
        merge_commit?: { sha?: string } | null;
      };
      // Merged: the branch has done its job. A leftover branch is harmless, so this is best effort.
      await this.send('DELETE', `/git/refs/heads/cms/${change.id}`).catch((error: unknown) => {
        this.logger.warn({ err: error, change: change.id }, 'could not delete the merged branch');
      });
      return data.merge_commit?.sha ?? null;
    }
    // 405: not mergeable (required checks not green, conflict) or already merged; 409: the branch moved.
    // If it is already merged, treat that as success rather than a pre-merge failure.
    const existing = await this.statusByNumber(number).catch(() => null);
    if (existing?.merged) {
      await this.send('DELETE', `/git/refs/heads/cms/${change.id}`).catch(() => undefined);
      return existing.mergeCommit;
    }
    const detail = ((await response.json().catch(() => ({}))) as { message?: string }).message;
    throw new ConflictError(`GitHub did not merge the change: ${detail ?? response.status}`);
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
