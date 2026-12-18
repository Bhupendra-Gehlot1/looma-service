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
 * Pages kept in git, with maker/checker: nobody publishes their own edit.
 *
 * There are no roles. Anyone who can sign in can write a change and anyone
 * *else* who can sign in can approve it; the store enforces the "else".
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

export class PagesService {
  private readonly published = new Map<string, { page: Page; at: number }>();
  private readonly waiting = new Map<string, Set<() => void>>();

  constructor(
    private readonly store: GitPagesStore,
    /** Only when the remote is on GitHub and there is a token. */
    private readonly prs?: GithubPrs,
    private readonly options: PagesServiceOptions = {},
  ) {}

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
   * The pages went live (the callback from GitHub after the merge). Forgets the cached
   * copies so the next read is fresh, and lets any Publish that is waiting answer.
   */
  async markLive(slugs: string[]): Promise<void> {
    await this.store.refresh().catch(() => undefined);
    for (const slug of slugs) {
      this.published.delete(slug);
      for (const done of this.waiting.get(slug) ?? []) done();
    }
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
    if (this.gated && this.prs) return this.publishViaPullRequest(this.prs, id, actor);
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
    const checks = await prs.checks(id);
    if (checks.state === 'pending') {
      throw new ConflictError('Checks are still running on GitHub. Publish once they finish.');
    }
    if (checks.state === 'failed') {
      throw new ConflictError(
        `Checks failed (${checks.failing.join(', ')}). Fix the page and save it again.`,
      );
    }
    // Listen before merging: the callback can arrive as soon as the merge lands.
    const live = this.waitForLive(change.slug);
    try {
      await prs.merge(change, actor);
    } catch (error) {
      live.cancel();
      throw error;
    }
    await this.store.refresh();
    this.published.delete(change.slug);
    await live.done;
    return this.store.get(change.slug);
  }

  private waitForLive(slug: string): { done: Promise<void>; cancel: () => void } {
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const listeners = this.waiting.get(slug) ?? new Set<() => void>();
    this.waiting.set(slug, listeners);
    const stop = () => {
      clearTimeout(timer);
      listeners.delete(finish);
      if (listeners.size === 0) this.waiting.delete(slug);
      finish();
    };
    listeners.add(stop);
    // Past this the page is merged and will go live; answering is better than hanging.
    const timer = setTimeout(stop, this.options.publishWaitMs ?? 60_000);
    return { done, cancel: stop };
  }

  async reject(id: string): Promise<void> {
    await this.store.discard(id);
  }
}
