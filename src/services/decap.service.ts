import { ConflictError, ForbiddenError, NotFoundError } from '../common/errors/domain-errors';
import type { CurrentUser } from '../common/request-context';
import { isValidSlug, type PageChange } from './pages-git.store';
import type { PagesService } from './pages.service';

/**
 * The server side of Decap CMS's `proxy` backend, so Decap can be the page editor while
 * looma-service stays the only thing that touches git, GitHub and the audit log.
 *
 * Decap POSTs `{ action, params }`; the actions and their answers follow what
 * decap-server does (see decap-cms-backend-proxy). Mapping:
 *
 *   published file          -> a page on the live branch: a guest page (`<guestDir>/<slug>.md`,
 *                              admins only) or the editor's own (`<usersDir>/<username>/<slug>.md`)
 *   editorial-workflow entry -> an open change (a `cms/<id>` branch, and a PR on GitHub)
 *   "Publish"               -> approve the change
 *   "Delete changes"        -> turn the change down
 *
 * Not supported: uploads (images are URLs in a field) and deleting a published page.
 * The workflow column ("Draft", "In review", "Ready") is only remembered in memory;
 * approving does not depend on it.
 */
export class DecapService {
  private readonly status = new Map<string, string>();

  constructor(
    private readonly pages: PagesService,
    /** Guest pages: visible to everyone, written by admins. */
    private readonly guestDir: string,
    /** Each person's own pages live in `<usersDir>/<username>/`. */
    private readonly usersDir: string = `${guestDir.replace(/\/[^/]+$/, '')}/users`,
  ) {}

  async handle(
    action: string,
    params: Record<string, unknown>,
    actor: CurrentUser,
  ): Promise<unknown> {
    switch (action) {
      case 'info':
        return { repo: 'looma-pages', publish_modes: ['editorial_workflow'], type: 'looma' };

      case 'entriesByFolder': {
        const scope = this.scopeOfFolder(params.folder, actor);
        if (scope === null) return [];
        const out = [];
        for (const summary of await this.pages.list()) {
          if (this.scopeOfKey(summary.slug) === scope) out.push(await this.entry(summary.slug));
        }
        return out;
      }
      case 'entriesByFiles': {
        const files = Array.isArray(params.files) ? (params.files as { path?: unknown }[]) : [];
        return Promise.all(files.map((f) => this.entryAt(f.path, actor)));
      }
      case 'getEntry':
        return this.entryAt(params.path, actor);

      case 'unpublishedEntries': {
        const latest = this.latestByKey(await this.pages.changes(), actor);
        return [...latest.values()].map((c) => `${c.collection ?? 'pages'}/${leafOf(c.slug)}`);
      }
      case 'unpublishedEntry': {
        const change = await this.openChange(params, actor);
        const path = this.pathOf(change.slug);
        return {
          collection: change.collection ?? 'pages',
          slug: leafOf(change.slug),
          status: await this.statusOf(change),
          diffs: [
            {
              path,
              newPath: path,
              oldPath: '',
              newFile: change.baseBlob === null,
              id: path,
              binary: false,
            },
          ],
          updatedAt: change.createdAt,
        };
      }
      case 'unpublishedEntryDataFile':
        return { data: (await this.openChange(params, actor)).raw };

      case 'persistEntry':
        return this.persist(params, actor);

      case 'updateUnpublishedEntryStatus': {
        const change = await this.openChange(params, actor);
        const next = text(params.newStatus) || 'draft';
        // "Ready" is what unlocks Publish, so it waits for the GitHub checks.
        if (next === 'pending_publish') await this.requireChecks(change);
        this.status.set(change.slug, next);
        return { message: 'status updated' };
      }
      case 'publishUnpublishedEntry': {
        const change = await this.openChange(params, actor);
        await this.pages.approve(change.id, actor);
        this.status.delete(change.slug);
        return { message: `published ${change.slug}` };
      }
      case 'deleteUnpublishedEntry': {
        const change = await this.openChange(params, actor);
        await this.pages.reject(change.id);
        this.status.delete(change.slug);
        return { message: `deleted changes to ${change.slug}` };
      }

      case 'getPRMetadata': {
        const change = await this.openChange(params, actor).catch(() => null);
        const detail = change ? await this.pages.change(change.id) : null;
        return {
          metadata: detail?.prUrl
            ? {
                id: detail.id,
                url: detail.prUrl,
                author: detail.maker.email,
                createdAt: detail.createdAt,
              }
            : null,
        };
      }
      case 'getNotes':
        return { notes: [] };
      case 'getDeployPreview':
        return null;
      case 'getMedia':
        return [];

      case 'getMediaFile':
      case 'unpublishedEntryMediaFile':
        throw new NotFoundError('Media file', text(params.path));
      case 'persistMedia':
      case 'deleteFile':
      case 'deleteFiles':
      case 'addNote':
      case 'updateNote':
      case 'deleteNote':
      case 'toggleNoteResolution':
        throw new ConflictError(`"${action}" is not supported by the Looma editor backend.`);
      default:
        throw new ConflictError(`Unknown action "${action}".`);
    }
  }

  /** With GitHub checks, the column follows them: In review until they pass, then Ready. */
  private async statusOf(change: PageChange): Promise<string> {
    if (!this.pages.gated) return this.status.get(change.slug) ?? 'pending_review';
    const checks = await this.pages.checks(change.id).catch(() => null);
    return checks?.state === 'passed' ? 'pending_publish' : 'pending_review';
  }

  private async requireChecks(change: PageChange): Promise<void> {
    if (!this.pages.gated) return;
    const checks = await this.pages.checks(change.id);
    if (checks.state === 'pending') {
      throw new ConflictError('Checks are still running on GitHub. Try again when they finish.');
    }
    if (checks.state === 'failed') {
      throw new ConflictError(
        `Checks failed (${checks.failing.join(', ')}). Fix the page and save it again.`,
      );
    }
  }

  private async persist(params: Record<string, unknown>, actor: CurrentUser): Promise<unknown> {
    const files = Array.isArray(params.dataFiles)
      ? (params.dataFiles as { slug?: unknown; raw?: unknown; path?: unknown }[])
      : [];
    const assets = Array.isArray(params.assets) ? params.assets : [];
    const options = (params.options ?? {}) as { collectionName?: unknown; status?: unknown };
    const file = files[0];
    if (files.length !== 1 || typeof file?.raw !== 'string' || typeof file.slug !== 'string') {
      throw new ConflictError('Expected one page to save.');
    }
    if (assets.length > 0) {
      throw new ConflictError('Uploading files is not supported. Paste the image address instead.');
    }
    if (!isValidSlug(file.slug)) {
      throw new ConflictError(
        'The page name must be lowercase letters, numbers and dashes (for example "legal-privacy").',
      );
    }
    const collection = typeof options.collectionName === 'string' ? options.collectionName : null;
    const key = this.keyForWrite({ slug: file.slug, path: file.path }, collection, actor);
    if (actor.guest) {
      // A guest may add a page, never change one that is already live.
      const exists = await this.pages.get(key).then(
        () => true,
        (error: unknown) => {
          if (error instanceof NotFoundError) return false;
          throw error;
        },
      );
      if (exists) throw new ForbiddenError('Guests can add pages but not change existing ones.');
    }
    await this.pages.submitRaw(key, file.raw, collection, actor);
    this.status.set(key, typeof options.status === 'string' ? options.status : 'draft');
    return { message: 'entry persisted' };
  }

  /**
   * Who a folder belongs to for this editor: `''` for the guest pages (admins only), the
   * editor's own username for their folder, `null` for anything else (not theirs to see).
   */
  private scopeOfFolder(folder: unknown, actor: CurrentUser): string | null {
    if (typeof folder !== 'string') return null;
    const f = folder.replace(/^\/+|\/+$/g, '');
    if (f === this.guestDir) return actor.admin || actor.guest ? '' : null;
    if (!actor.guest && f === `${this.usersDir}/${actor.username}`) return actor.username;
    return null;
  }

  /** `''` for a guest page key, else the username it belongs to. */
  private scopeOfKey(key: string): string {
    return key.includes('/') ? (key.split('/')[0] ?? '') : '';
  }

  private mayUse(key: string, actor: CurrentUser): boolean {
    const scope = this.scopeOfKey(key);
    if (actor.guest) return scope === '';
    return scope === '' ? actor.admin : scope === actor.username;
  }

  /** Where a page is saved: the folder in the file's path decides, and it must be the editor's to write. */
  private keyForWrite(
    file: { slug: string; path?: unknown },
    collection: string | null,
    actor: CurrentUser,
  ): string {
    const fromPath = typeof file.path === 'string' ? this.keyOfPath(file.path) : null;
    const key =
      fromPath ?? (collection?.startsWith('my-') ? `${actor.username}/${file.slug}` : file.slug);
    if (!this.mayUse(key, actor)) {
      throw new ForbiddenError(
        actor.guest
          ? 'Sign in to edit your own pages. Guests can add guest pages.'
          : key.includes('/')
            ? 'You can only edit your own pages.'
            : 'Only admins can edit the guest pages.',
      );
    }
    return key;
  }

  private pathOf(key: string): string {
    return key.includes('/') ? `${this.usersDir}/${key}.md` : `${this.guestDir}/${key}.md`;
  }

  private keyOfPath(path: unknown): string | null {
    if (typeof path !== 'string') return null;
    const user = new RegExp(`^${escapeRegExp(this.usersDir)}/([^/]+)/([^/]+)\\.md$`).exec(path);
    if (user?.[1] && user[2] && isValidSlug(user[1]) && isValidSlug(user[2])) {
      return `${user[1]}/${user[2]}`;
    }
    const guest = new RegExp(`^${escapeRegExp(this.guestDir)}/([^/]+)\\.md$`).exec(path);
    return guest?.[1] && isValidSlug(guest[1]) ? guest[1] : null;
  }

  private async entryAt(path: unknown, actor: CurrentUser) {
    const key = this.keyOfPath(path);
    if (!key || !this.mayUse(key, actor))
      return { data: null, file: { path: text(path), id: null } };
    return this.entry(key);
  }

  private async entry(key: string) {
    try {
      const page = await this.pages.get(key);
      return { data: page.raw, file: { path: this.pathOf(key), id: page.blob } };
    } catch (error) {
      if (error instanceof NotFoundError) {
        return { data: null, file: { path: this.pathOf(key), id: null } };
      }
      throw error;
    }
  }

  /** The newest open change for each page this editor may see (oldest first in, so the last wins). */
  private latestByKey(changes: PageChange[], actor: CurrentUser): Map<string, PageChange> {
    const out = new Map<string, PageChange>();
    for (const change of changes) {
      // Guests share the guest folder, so each sees only their own drafts (admins see all, to review).
      if (actor.guest && change.maker.email.toLowerCase() !== actor.email.toLowerCase()) continue;
      if (this.mayUse(change.slug, actor)) out.set(change.slug, change);
    }
    return out;
  }

  /**
   * The open change Decap means by `slug` or by `id` ("collection/slug"). Decap only knows the
   * file name, so a collection of the editor's own pages (`my-…`) means their folder.
   */
  private async openChange(
    params: Record<string, unknown>,
    actor: CurrentUser,
  ): Promise<PageChange> {
    const id = typeof params.id === 'string' ? params.id : null;
    const leaf =
      typeof params.slug === 'string' ? params.slug : id ? id.slice(id.indexOf('/') + 1) : '';
    const collection =
      typeof params.collection === 'string'
        ? params.collection
        : id
          ? id.slice(0, id.indexOf('/'))
          : '';
    const key = collection.startsWith('my-') ? `${actor.username}/${leaf}` : leaf;
    const change = this.latestByKey(await this.pages.changes(), actor).get(key);
    if (!change) throw new NotFoundError('Change', leaf);
    return change;
  }
}

/** The file name part of a page key: what Decap calls the slug. */
function leafOf(key: string): string {
  return key.slice(key.lastIndexOf('/') + 1);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
