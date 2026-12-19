import type { Logger } from 'pino';

import { ConflictError, NotFoundError } from '../common/errors/domain-errors';
import type { CurrentUser } from '../common/request-context';
import type { ChecksResult, GithubPrs } from './pages-github';
import type { GitPagesStore, Page, PageChange, PageSummary } from './pages-git.store';

/** A change as the API shows it: `prUrl` is its GitHub pull request, when there is one. */
export type ChangeView = PageChange & { prUrl: string | null };

export type ChangeDetail = ChangeView & {
  /** The published page this edits, so the reviewer can see what is changing. */
  current: { title: string; body: string } | null;
};

/**
 * Pages kept in git.
 *
 * There are no roles or maker/checker rules. Anyone who can sign in (including a
 * guest) can write a change and publish it.
 */
const PUBLISHED_TTL_MS = 30_000;

export interface PagesServiceOptions {
  /**
   * Publish through GitHub: Publish is refused until every check on the change's pull
   * request has passed, then Looma merges the pull request and waits for the "page is
   * live" callback. GitHub is the audit trail, so no audit rows are written. Needs `prs`.
   */
  publishViaPr?: boolean;
  /** How long Publish waits for the callback before answering "merged, going live". */
  publishWaitMs?: number;
}

/** A wait for a specific merged publication; the callback must carry the same commit. */
interface LiveWaiter {
  slug: string;
  commit: string | null;
  resolve: () => void;
  cancel: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PagesService {
  private readonly published = new Map<string, { page: Page; at: number }>();
  /** Waiters keyed by slug; a waiter records the merge commit it belongs to. */
  private readonly waiting = new Map<string, Set<LiveWaiter>>();
  /**
   * Merge commits a callback has already seen. Covers the tiny gap between a merge
   * returning and the waiter being registered: a callback that arrives in that gap is
   * not lost.
   */
  private readonly recentLiveCommits = new Map<string, number>();
  private readonly logger?: Logger;

  constructor(
    private readonly store: GitPagesStore,
    /** Only when the remote is on GitHub and there is a token. */
    private readonly prs?: GithubPrs,
    private readonly options: PagesServiceOptions = {},
    logger?: Logger,
  ) {
    this.logger = logger;
  }

  /** True when publishing goes through GitHub checks and a pull request merge. */
  get gated(): boolean {
    return Boolean(this.options.publishViaPr && this.prs);
  }

  /** Check results for a change. Without the GitHub flow there is nothing to wait for. */
  async checks(id: string): Promise<ChecksResult> {
    if (!this.gated || !this.prs) return { state: 'passed', failing: [] };
    return this.prs.checks(id);
  }

  /**
   * The pages went live (the page-live workflow's callback). Resolves the waiters whose
   * merge commit matches, and invalidates the cache best-effort: a refresh failure must
   * not fail an already-merged publication, so it is logged and retried in the background.
   */
  async markLive(
    slugs: string[],
    meta?: { commit?: string | null; change?: string | null },
  ): Promise<void> {
    const commit = meta?.commit ?? null;
    if (commit) this.noteLiveCommit(commit);
    for (const slug of slugs) {
      const waiters = this.waiting.get(slug);
      if (!waiters) continue;
      for (const waiter of [...waiters]) {
        if (waiter.commit && commit && waiter.commit !== commit) {
          this.logger?.warn(
            { slug, waiterCommit: waiter.commit, callbackCommit: commit, change: meta?.change },
            'ignoring a callback from an earlier publication',
          );
          continue;
        }
        if (waiter.commit && !commit) {
          this.logger?.warn(
            { slug, waiterCommit: waiter.commit, change: meta?.change },
            'ignoring a callback without a commit for a correlated publication',
          );
          continue;
        }
        this.removeWaiter(waiter);
        waiter.resolve();
      }
      if (waiters.size === 0) this.waiting.delete(slug);
    }
    await this.refreshStoreForSlugs(slugs);
  }

  list(): Promise<PageSummary[]> {
    return this.store.list();
  }

  get(slug: string): Promise<Page> {
    return this.store.get(slug);
  }

  /**
   * A published page for the public site. Kept in memory for a short while so public
   * traffic never queues behind a write or waits on GitHub, and the last good copy is
   * served if git cannot be reached. A page that does not exist is not cached.
   */
  /** Every published page (slug and title), for the public index. Read from the store each time: cheap, and always current. */
  async listPublished(): Promise<PageSummary[]> {
    // Guest pages only: a person's own pages (`username/slug`) are never in the public index.
    return (await this.store.list()).filter((p) => !p.slug.includes('/'));
  }

  /** One person's own published pages (slugs come back as `username/slug`). */
  async listOwn(username: string): Promise<PageSummary[]> {
    return (await this.store.list()).filter((p) => p.slug.startsWith(`${username}/`));
  }

  async getPublished(slug: string): Promise<Page> {
    const hit = this.published.get(slug);
    if (hit && Date.now() - hit.at < PUBLISHED_TTL_MS) return hit.page;
    try {
      const page = await this.store.get(slug);
      this.published.set(slug, { page, at: Date.now() });
      return page;
    } catch (error) {
      if (hit && !(error instanceof NotFoundError)) return hit.page;
      this.published.delete(slug);
      throw error;
    }
  }

  async changes(): Promise<ChangeView[]> {
    const [changes, prs] = await Promise.all([this.store.changes(), this.prs?.openByChange()]);
    return changes.map((change) => ({ ...change, prUrl: prs?.get(change.id) ?? null }));
  }

  async change(id: string): Promise<ChangeDetail> {
    const change = await this.store.change(id);
    const current = change.baseBlob
      ? await this.store.get(change.slug).then(
          (page) => ({ title: page.title, body: page.body }),
          () => null,
        )
      : null;
    const prUrl = (await this.prs?.openByChange())?.get(id) ?? null;
    return { ...change, prUrl, current };
  }

  /**
   * An editor that writes the whole file (Decap). It replaces this person's own open
   * change for the page, if there is one, so saving twice is one change, not two.
   */
  async submitRaw(
    slug: string,
    raw: string,
    collection: string | null,
    actor: CurrentUser,
  ): Promise<ChangeView> {
    const mine = (await this.store.changes()).filter(
      (c) => c.slug === slug && c.maker.email.toLowerCase() === actor.email.toLowerCase(),
    );
    for (const old of mine) await this.reject(old.id);
    const baseBlob = await this.store.get(slug).then(
      (page) => page.blob,
      (error: unknown) => {
        if (error instanceof NotFoundError) return null;
        throw error;
      },
    );
    const change = await this.store.submitRaw(slug, raw, baseBlob, actor, collection);
    const prUrl = (await this.prs?.open(change)) ?? null;
    return { ...change, prUrl };
  }

  async approve(id: string, actor: CurrentUser): Promise<Page> {
    if (this.gated && this.prs) {
      return this.publishViaPullRequest(this.prs, id, actor);
    }
    const change = await this.store.change(id);
    const page = await this.store.approve(id, actor);
    this.published.delete(change.slug);
    return page;
  }

  private async publishViaPullRequest(
    prs: GithubPrs,
    id: string,
    actor: CurrentUser,
  ): Promise<Page> {
    const change = await this.store.change(id);

    // Detect an already-merged pull request first, so a retry after a lost response
    // is idempotent and a merge is never reported as a pre-merge failure.
    const existing = await prs.status(id);
    if (!existing) {
      throw new ConflictError(
        'This change has no pull request on GitHub. Save the page again to publish it.',
      );
    }
    let mergeCommit: string | null = existing.mergeCommit;
    if (existing.merged) {
      this.logger?.warn(
        { change: id, slug: change.slug, pr: existing.number },
        'publish retry: the pull request is already merged; continuing idempotently',
      );
    } else {
      if (existing.state === 'closed') {
        throw new ConflictError(
          'The pull request was closed without merging. Save the page again to publish it.',
        );
      }
      const checks = await prs.checks(id);
      if (checks.state === 'pending') {
        throw new ConflictError('Checks are still running on GitHub. Publish once they finish.');
      }
      if (checks.state === 'failed') {
        throw new ConflictError(
          `Checks failed (${checks.failing.join(', ')}). Fix the page and save it again.`,
        );
      }
      // Re-check: a merge may have completed while the checks were running.
      const current = await prs.status(id);
      if (current?.merged) {
        mergeCommit = current.mergeCommit;
        this.logger?.warn(
          { change: id, slug: change.slug, pr: current.number },
          'publish: the pull request was merged while checking; continuing idempotently',
        );
      } else {
        mergeCommit = await prs.merge(change, actor);
        if (!mergeCommit) {
          const after = await prs.status(id).catch(() => null);
          if (after?.merged) mergeCommit = after.mergeCommit;
        }
      }
    }

    // The merge is confirmed from here. Listen for the matching callback, refresh the
    // store best-effort (clearing the cache only when the refresh succeeds), and read
    // the page. If the read fails, the merge still succeeded: return the change content.
    const live = this.waitForLive(change.slug, mergeCommit);
    await this.refreshStoreForSlugs([change.slug]);
    await live.done;
    try {
      return await this.store.get(change.slug);
    } catch (error) {
      this.logger?.error(
        { err: error, change: id, slug: change.slug, pr: existing.number },
        'merge confirmed but the published page could not be read; returning the merged change content',
      );
      let blob = change.baseBlob ?? '';
      try {
        blob = await this.store.changeBlob(id);
      } catch (blobError: unknown) {
        this.logger?.warn(
          { err: blobError, change: id, slug: change.slug },
          'could not read the merged change blob',
        );
      }
      return {
        slug: change.slug,
        title: change.title,
        body: change.body,
        raw: change.raw,
        fields: change.fields,
        blob,
      };
    }
  }

  private noteLiveCommit(commit: string): void {
    this.recentLiveCommits.set(commit, Date.now() + 5 * 60_000);
    for (const [sha, expires] of this.recentLiveCommits) {
      if (expires < Date.now()) this.recentLiveCommits.delete(sha);
    }
  }

  private isRecentLive(commit: string): boolean {
    const expires = this.recentLiveCommits.get(commit);
    if (expires === undefined) return false;
    if (expires < Date.now()) {
      this.recentLiveCommits.delete(commit);
      return false;
    }
    return true;
  }

  private waitForLive(
    slug: string,
    commit: string | null,
  ): { done: Promise<void>; cancel: () => void } {
    if (commit && this.isRecentLive(commit))
      return { done: Promise.resolve(), cancel: () => undefined };
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const waiter: LiveWaiter = {
      slug,
      commit,
      resolve: () => {
        this.removeWaiter(waiter);
        finish();
      },
      cancel: () => {
        this.removeWaiter(waiter);
        finish();
      },
      timer: setTimeout(() => waiter.resolve(), this.options.publishWaitMs ?? 60_000),
    };
    const listeners = this.waiting.get(slug) ?? new Set<LiveWaiter>();
    listeners.add(waiter);
    this.waiting.set(slug, listeners);
    return { done, cancel: () => waiter.cancel() };
  }

  private removeWaiter(waiter: LiveWaiter): void {
    clearTimeout(waiter.timer);
    const listeners = this.waiting.get(waiter.slug);
    if (!listeners) return;
    listeners.delete(waiter);
    if (listeners.size === 0) this.waiting.delete(waiter.slug);
  }

  /**
   * Refresh and invalidate the cache after a confirmed merge. On failure this does not
   * throw (the merge is still success); it clears nothing and retries in the background.
   */
  private async refreshStoreForSlugs(slugs: string[]): Promise<boolean> {
    try {
      await this.store.refresh();
      for (const slug of slugs) this.published.delete(slug);
      return true;
    } catch (error) {
      this.logger?.error(
        { err: error, slugs },
        'refresh failed after a confirmed merge; keeping the last good cache and retrying',
      );
      this.scheduleRefreshRetry(slugs, 0);
      return false;
    }
  }

  private scheduleRefreshRetry(slugs: string[], attempt: number): void {
    if (attempt >= 2) {
      this.logger?.error(
        { slugs, attempt },
        'refresh retries exhausted; the page is merged but the cache may be stale until a later refresh',
      );
      return;
    }
    const timer = setTimeout(
      () => {
        void this.refreshStoreForSlugs(slugs).then((ok) => {
          if (!ok) this.scheduleRefreshRetry(slugs, attempt + 1);
        });
      },
      5_000 * (attempt + 1),
    );
    timer.unref?.();
  }

  async reject(id: string): Promise<void> {
    await this.store.discard(id);
  }
}
