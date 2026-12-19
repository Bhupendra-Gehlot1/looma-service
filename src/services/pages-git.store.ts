import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { ConflictError, NotFoundError } from '../common/errors/domain-errors';
import { resolveToken, type TokenSource } from './github-app';

/**
 * Markdown pages kept in a git repository. A page is `<contentDir>/<slug>.md`
 * on the base branch; that branch is what the public site is built from.
 *
 * Every edit is a *change*: one commit on its own `cms/<id>` branch. Approving
 * writes the commit onto the base branch and, when a remote is configured,
 * pushes it, so GitHub is where the content lives. Anyone who can sign in can
 * approve, including the author.
 *
 * Only git plumbing is used against a bare repository (hash-object, update-index
 * on a throwaway index, commit-tree, update-ref). There is no working tree, so
 * nothing here can disturb somebody's checkout, and every write is a
 * compare-and-swap on a ref.
 */

export interface GitIdentity {
  email: string;
  name: string | null;
}

export interface PageSummary {
  slug: string;
  title: string;
  /** git blob id of the page as published; send it back when editing. */
  blob: string;
}

export interface Page extends PageSummary {
  body: string;
  /** The file exactly as stored: front matter and body. */
  raw: string;
  /** Every front matter field (`title` included), for pages with more than a title and a body. */
  fields: Record<string, unknown>;
  /** Who last changed the page, and when (ISO), from the git history. Absent if history is unavailable. */
  updatedBy?: string;
  updatedAt?: string;
}

export interface PageChange {
  id: string;
  slug: string;
  title: string;
  body: string;
  /** The published blob this was edited from, or null for a brand new page. */
  baseBlob: string | null;
  maker: GitIdentity;
  createdAt: string;
  /** The file exactly as proposed. */
  raw: string;
  fields: Record<string, unknown>;
  /** The editor collection it was written from, when the editor says so (Decap). */
  collection: string | null;
}

export interface PagesStoreOptions {
  gitDir: string;
  baseBranch: string;
  contentDir: string;
  /**
   * Where each person's own pages live: `<usersDir>/<username>/<slug>.md`. Pages in there are
   * addressed as `<username>/<slug>`, the guest pages in `contentDir` as just `<slug>`.
   */
  usersDir?: string | undefined;
  /** Prefix of the branch each change lives on (`<prefix>/<id>`). Default `cms`. */
  changePrefix?: string | undefined;
  /** Remote name or URL to push the base branch to after an approval. */
  remote?: string | undefined;
  /** Access token for an https remote (e.g. a GitHub token). Sent as a header, never put in the URL or logged. */
  token?: TokenSource | undefined;
}

class GitError extends Error {
  constructor(
    command: string,
    code: number | null,
    readonly stderr: string,
  ) {
    super(`git ${command} failed (${code}): ${stderr.trim().slice(0, 300)}`);
    this.name = 'GitError';
  }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SAFE_WORD = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CHANGE_ID = /^[0-9a-f]{12}$/;
const BLOB = /^[0-9a-f]{40}$/;
/** How stale a read may be when it is served from the local mirror of the remote. */
const SYNC_EVERY_MS = 3000;
/** Longest any single git command may run before it is killed. */
const GIT_TIMEOUT_MS = 60_000;

export function isValidSlug(slug: string): boolean {
  return slug.length <= 80 && SLUG.test(slug);
}

/** A page key: `slug` (a guest page) or `username/slug` (one person's own page). */
export function isValidKey(key: string): boolean {
  const parts = key.split('/');
  if (!((parts.length === 1 || parts.length === 2) && parts.every(isValidSlug))) return false;
  // `/<username>/pages` is the page index on the site, so it cannot be a page's name.
  return parts.length === 1 || parts[1] !== 'pages';
}

/** `---\ntitle: "…"\n---\n\nbody` — what lands in git, and what the site parses. */
export function serializePage(title: string, body: string): string {
  return `---\ntitle: ${JSON.stringify(title)}\n---\n\n${body.replace(/\s+$/, '')}\n`;
}

export function parsePage(text: string): {
  title: string;
  body: string;
  fields: Record<string, unknown>;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?\r?\n?([\s\S]*)$/.exec(text);
  if (!match) return { title: '', body: text, fields: {} };

  let fields: Record<string, unknown> = {};
  try {
    const parsed: unknown = parseYaml(match[1] ?? '');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fields = parsed as Record<string, unknown>;
    }
  } catch {
    // Front matter that is not valid YAML: treat the page as having no fields.
  }
  const title = typeof fields.title === 'string' ? fields.title : '';
  return { title, body: (match[2] ?? '').replace(/\n$/, ''), fields };
}

function clean(value: string): string {
  return value.replace(/[<>\r\n]/g, '').trim();
}

function identityEnv(prefix: 'AUTHOR' | 'COMMITTER', who: GitIdentity): Record<string, string> {
  return {
    [`GIT_${prefix}_NAME`]: clean(who.name ?? '') || clean(who.email.split('@')[0] ?? 'editor'),
    [`GIT_${prefix}_EMAIL`]: clean(who.email),
  };
}

export class GitPagesStore {
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: PagesStoreOptions) {}

  private get ref(): string {
    return `refs/heads/${this.options.baseBranch}`;
  }

  private get prefix(): string {
    return this.options.changePrefix ?? 'cms';
  }

  private changeRef(id: string): string {
    return `refs/heads/${this.prefix}/${id}`;
  }

  private pagePath(key: string): string {
    return key.includes('/')
      ? `${this.options.usersDir ?? `${this.options.contentDir}/users`}/${key}.md`
      : `${this.options.contentDir}/${key}.md`;
  }

  // ---- reads -------------------------------------------------------------

  list(): Promise<PageSummary[]> {
    return this.exclusive(async () => {
      await this.prepare(false);
      return this.listNow();
    });
  }

  get(slug: string): Promise<Page> {
    return this.exclusive(async () => {
      await this.prepare(false);
      return this.getNow(slug);
    });
  }

  /** Pulls the remote now, so a change merged on GitHub shows up without waiting for the next sync. */
  refresh(): Promise<void> {
    return this.exclusive(async () => {
      this.lastSync = 0;
      await this.prepare(false);
    });
  }

  changes(): Promise<PageChange[]> {
    return this.exclusive(async () => {
      await this.prepare(false);
      return this.changesNow();
    });
  }

  change(id: string): Promise<PageChange> {
    return this.exclusive(async () => {
      await this.prepare(false);
      return this.loadChange(id);
    });
  }

  /**
   * The blob that holds a proposed change's file, used when a merge is confirmed but the
   * live page cannot be read (so the caller can still return the merged content). The
   * change branch may have been deleted remotely; the local ref is still the proposed commit.
   */
  async changeBlob(id: string): Promise<string> {
    return this.exclusive(async () => {
      await this.prepare(false);
      if (!CHANGE_ID.test(id)) throw new NotFoundError('Change', id);
      const ref = this.changeRef(id);
      let slug = '';
      try {
        const message = await this.git(['show', '-s', '--format=%B', ref]);
        slug = /^Looma-Slug:\s*(.+)$/m.exec(message)?.[1]?.trim() ?? '';
      } catch {
        throw new NotFoundError('Change', id);
      }
      if (!isValidKey(slug)) throw new NotFoundError('Change', id);
      return (await this.blobAt(ref, slug)) ?? (await this.change(id)).baseBlob ?? '';
    });
  }

  // ---- writes ------------------------------------------------------------

  /** Proposes `title`/`body` for `slug`. `baseBlob` is what the editor started from. */
  submit(
    slug: string,
    title: string,
    body: string,
    baseBlob: string | null,
    maker: GitIdentity,
  ): Promise<PageChange> {
    return this.submitFile(slug, serializePage(title, body), baseBlob, maker, null);
  }

  /** Same, but the whole file is given: an editor that writes its own front matter. */
  submitRaw(
    slug: string,
    raw: string,
    baseBlob: string | null,
    maker: GitIdentity,
    collection: string | null = null,
  ): Promise<PageChange> {
    return this.submitFile(slug, raw.replace(/\r\n/g, '\n'), baseBlob, maker, collection);
  }

  private submitFile(
    slug: string,
    text: string,
    baseBlob: string | null,
    maker: GitIdentity,
    collection: string | null,
  ): Promise<PageChange> {
    return this.exclusive(async () => {
      await this.prepare(true);
      const head = await this.head();
      const current = await this.blobAt(head, slug);

      if ((current ?? null) !== baseBlob) {
        throw new ConflictError(
          current
            ? `"${slug}" was changed by someone else since you opened it. Reload it and edit again.`
            : `"${slug}" no longer exists. Reload and try again.`,
        );
      }

      const blob = await this.writeBlob(text);
      if (blob === current) {
        throw new ConflictError('Nothing has changed, so there is nothing to send for review.');
      }

      const id = randomBytes(6).toString('hex');
      const ref = this.changeRef(id);
      const message =
        `Edit page ${slug}\n\n` +
        `Looma-Slug: ${slug}\nLooma-Maker: ${clean(maker.email)}\nLooma-Base-Blob: ${baseBlob ?? 'none'}\n` +
        (collection && SAFE_WORD.test(collection) ? `Looma-Collection: ${collection}\n` : '');
      const commit = await this.commitWithFile(head, slug, blob, maker, maker, message);
      await this.git(['update-ref', ref, commit, '0'.repeat(40)]);

      // The change has to outlive this process, so it goes to the remote as a branch too.
      if (this.options.remote) {
        try {
          await this.git(['push', this.options.remote, `${ref}:${ref}`]);
        } catch (error) {
          await this.git(['update-ref', '-d', ref]);
          throw error;
        }
      }
      return this.loadChange(id);
    });
  }

  /** Publishes a change; the author can publish their own change. */
  approve(id: string, approver: GitIdentity): Promise<Page> {
    return this.exclusive(async () => {
      await this.prepare(true);
      const change = await this.loadChange(id);

      const head = await this.head();
      const current = await this.blobAt(head, change.slug);
      if ((current ?? null) !== change.baseBlob) {
        throw new ConflictError(
          `"${change.slug}" was published again after this change was sent for review. Ask for it to be sent again.`,
        );
      }

      const ref = this.changeRef(id);
      const blob = await this.blobAt(ref, change.slug);
      if (!blob) throw new NotFoundError('Change', id);

      const message =
        `Edit page ${change.slug}\n\n` +
        `Looma-Slug: ${change.slug}\nLooma-Maker: ${clean(change.maker.email)}\n` +
        `Looma-Approved-By: ${clean(approver.email)}\n`;
      const commit = await this.commitWithFile(
        head,
        change.slug,
        blob,
        change.maker,
        approver,
        message,
        (await this.git(['rev-parse', ref])).trim(),
      );

      await this.git(['update-ref', this.ref, commit, head]);
      if (this.options.remote) {
        try {
          await this.git(['push', this.options.remote, `${this.ref}:${this.ref}`]);
        } catch (error) {
          // Not published unless it reached the remote: put the branch back.
          await this.git(['update-ref', this.ref, head, commit]);
          throw error;
        }
        // Published. Tidying the change's branch is best effort: if it lingers, changes()
        // hides it because its page is already what it proposed.
        await this.git(['push', this.options.remote, `:${ref}`]).catch(() => undefined);
      }
      await this.git(['update-ref', '-d', ref]);
      return this.getNow(change.slug);
    });
  }

  /** Throws a change away — the maker withdrawing it, or the maker turning it down. */
  discard(id: string): Promise<PageChange> {
    return this.exclusive(async () => {
      await this.prepare(true);
      const change = await this.loadChange(id);
      const ref = this.changeRef(id);
      if (this.options.remote) await this.git(['push', this.options.remote, `:${ref}`]);
      await this.git(['update-ref', '-d', ref]);
      return change;
    });
  }

  // ---- reads that assume the lock is held and the repo is current ---------

  private async listNow(): Promise<PageSummary[]> {
    const head = await this.head();
    const guestDir = this.options.contentDir;
    const usersDir = this.options.usersDir ?? `${guestDir}/users`;
    const out = await this.git(['ls-tree', '-r', head, '--', guestDir, usersDir]);
    const pages: PageSummary[] = [];
    for (const line of out.split('\n')) {
      const m = /^\d+ blob ([0-9a-f]{40})\t(.+)\.md$/.exec(line);
      if (!m?.[1] || !m[2]) continue;
      // Guest pages sit directly in contentDir; each person's own pages in usersDir/<username>/.
      const rel = m[2].startsWith(`${usersDir}/`)
        ? m[2].slice(usersDir.length + 1)
        : m[2].startsWith(`${guestDir}/`)
          ? m[2].slice(guestDir.length + 1)
          : '';
      if (!isValidKey(rel) || rel.includes('/') !== m[2].startsWith(`${usersDir}/`)) continue;
      const { title } = parsePage(await this.readBlob(m[1]));
      pages.push({ slug: rel, title: title || rel, blob: m[1] });
    }
    return pages.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  private async getNow(slug: string): Promise<Page> {
    const blob = await this.blobAt(await this.head(), slug);
    if (!blob) throw new NotFoundError('Page', slug);
    const raw = await this.readBlob(blob);
    const { title, body, fields } = parsePage(raw);
    const last = await this.lastEdit(slug);
    return { slug, title: title || slug, body, blob, raw, fields, ...last };
  }

  /** The author and date of the newest commit that touched the page. */
  private async lastEdit(key: string): Promise<{ updatedBy?: string; updatedAt?: string }> {
    try {
      const out = await this.git([
        'log',
        '-1',
        '--format=%an%x09%aI',
        await this.head(),
        '--',
        this.pagePath(key),
      ]);
      const [by, at] = out.trim().split('\t');
      return {
        ...(by ? { updatedBy: by } : {}),
        ...(at ? { updatedAt: at } : {}),
      };
    } catch {
      return {};
    }
  }

  private async changesNow(): Promise<PageChange[]> {
    const out = await this.git([
      'for-each-ref',
      '--sort=creatordate',
      '--format=%(refname:short)',
      `refs/heads/${this.prefix}/`,
    ]);
    const head = await this.head();
    const changes: PageChange[] = [];
    for (const name of out.split('\n').filter(Boolean)) {
      const id = name.slice(this.prefix.length + 1);
      if (!CHANGE_ID.test(id)) continue;
      const change = await this.loadChange(id);
      // Already published (its branch was left behind on the remote): nothing to review.
      const live = await this.blobAt(head, change.slug);
      const proposed = await this.blobAt(this.changeRef(id), change.slug);
      if (live && live === proposed) continue;
      // Merged on GitHub (or approved here): its commit is already part of the live branch,
      // so what is left of its branch is not something to review.
      if (await this.isMerged(this.changeRef(id), head)) continue;
      changes.push(change);
    }
    return changes;
  }

  // ---- git plumbing ------------------------------------------------------

  private async isMerged(commit: string, into: string): Promise<boolean> {
    try {
      await this.git(['merge-base', '--is-ancestor', commit, into]);
      return true;
    } catch {
      return false;
    }
  }

  private async loadChange(id: string): Promise<PageChange> {
    if (!CHANGE_ID.test(id)) throw new NotFoundError('Change', id);
    const ref = this.changeRef(id);
    let message: string;
    let createdAt: string;
    try {
      message = await this.git(['show', '-s', '--format=%B', ref]);
      createdAt = (await this.git(['show', '-s', '--format=%cI', ref])).trim();
    } catch {
      throw new NotFoundError('Change', id);
    }

    const trailer = (key: string) =>
      new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(message)?.[1]?.trim() ?? '';
    const slug = trailer('Looma-Slug');
    const makerEmail = trailer('Looma-Maker');
    const base = trailer('Looma-Base-Blob');
    const makerName = (await this.git(['show', '-s', '--format=%an', ref])).trim();
    if (!isValidKey(slug) || !makerEmail) throw new NotFoundError('Change', id);

    const blob = await this.blobAt(ref, slug);
    if (!blob) throw new NotFoundError('Change', id);
    const raw = await this.readBlob(blob);
    const { title, body, fields } = parsePage(raw);
    const collection = trailer('Looma-Collection');

    return {
      id,
      slug,
      title: title || slug,
      body,
      raw,
      fields,
      collection: SAFE_WORD.test(collection) ? collection : null,
      baseBlob: BLOB.test(base) ? base : null,
      maker: { email: makerEmail, name: makerName || null },
      createdAt,
    };
  }

  private async blobAt(commitish: string, slug: string): Promise<string | null> {
    const out = await this.git(['ls-tree', commitish, '--', this.pagePath(slug)]);
    return /^\d+ blob ([0-9a-f]{40})\t/.exec(out)?.[1] ?? null;
  }

  private async readBlob(blob: string): Promise<string> {
    return this.git(['cat-file', 'blob', blob]);
  }

  private async writeBlob(content: string): Promise<string> {
    return (await this.git(['hash-object', '-w', '--stdin'], { input: content })).trim();
  }

  private async head(): Promise<string> {
    return (await this.git(['rev-parse', '--verify', this.ref])).trim();
  }

  /** A commit whose tree is `parent`'s with one page replaced, built on a throwaway index. */
  private async commitWithFile(
    parent: string,
    slug: string,
    blob: string,
    author: GitIdentity,
    committer: GitIdentity,
    message: string,
    /** The change's own commit, as a second parent: GitHub then shows its pull request as merged. */
    mergeParent?: string,
  ): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'looma-index-'));
    try {
      const env = {
        GIT_INDEX_FILE: path.join(dir, 'index'),
        ...identityEnv('AUTHOR', author),
        ...identityEnv('COMMITTER', committer),
      };
      await this.git(['read-tree', parent], { env });
      await this.git(
        ['update-index', '--add', '--cacheinfo', `100644,${blob},${this.pagePath(slug)}`],
        {
          env,
        },
      );
      const tree = (await this.git(['write-tree'], { env })).trim();
      return (
        await this.git(
          [
            'commit-tree',
            tree,
            '-p',
            parent,
            ...(mergeParent ? ['-p', mergeParent] : []),
            '-F',
            '-',
          ],
          { env, input: message },
        )
      ).trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Gets the repository ready for an operation. With a remote, the remote is the
   * truth (this process may be a fresh container), so its base branch and change
   * branches are mirrored first. A read that cannot reach the remote carries on
   * with what it has; a write must not.
   */
  private async prepare(forWrite: boolean): Promise<void> {
    this.ready ??= this.init().catch((error: unknown) => {
      this.ready = null;
      throw error;
    });
    await this.ready;
    if (!this.options.remote) return;
    if (!forWrite && Date.now() - this.lastSync < SYNC_EVERY_MS) return;
    try {
      await this.sync();
    } catch (error) {
      if (forWrite) throw error;
    }
  }

  private lastSync = 0;

  private async sync(): Promise<void> {
    const remote = this.options.remote;
    if (!remote) return;
    const specs = [`+refs/heads/${this.prefix}/*:refs/heads/${this.prefix}/*`];
    const heads = await this.git(['ls-remote', '--heads', remote, this.options.baseBranch]);
    if (heads.trim()) specs.unshift(`+${this.ref}:${this.ref}`);
    await this.git(['fetch', '--prune', '--quiet', remote, ...specs]);
    this.lastSync = Date.now();
  }

  /** Creates the bare repository, mirrors the remote, and starts an empty base branch if there is none. */
  private async init(): Promise<void> {
    if (!existsSync(path.join(this.options.gitDir, 'HEAD'))) {
      await this.run([
        'init',
        '--bare',
        `--initial-branch=${this.options.baseBranch}`,
        this.options.gitDir,
      ]);
    }
    if (this.options.remote) await this.sync();
    try {
      await this.head();
    } catch {
      const env = {
        ...identityEnv('AUTHOR', { email: 'looma-service@localhost', name: 'looma-service' }),
        ...identityEnv('COMMITTER', { email: 'looma-service@localhost', name: 'looma-service' }),
      };
      const commit = (
        await this.git(['commit-tree', EMPTY_TREE, '-F', '-'], {
          env,
          input: 'Start the pages branch\n',
        })
      ).trim();
      await this.git(['update-ref', this.ref, commit]);
      // An empty remote takes the first branch it is given as its default. That has to be
      // the live branch, not whichever change happens to be sent first.
      if (this.options.remote) {
        try {
          await this.git(['push', this.options.remote, `${this.ref}:${this.ref}`]);
        } catch (error) {
          await this.git(['update-ref', '-d', this.ref]);
          throw error;
        }
      }
    }
  }

  /** One writer at a time inside this process; update-ref compare-and-swap covers the rest. */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private git(
    args: string[],
    opts: { input?: string; env?: Record<string, string> } = {},
  ): Promise<string> {
    return this.run(['--git-dir', this.options.gitDir, ...args], opts);
  }

  /** git reads extra config from these variables, so the token is not in argv or the remote URL. */
  private async tokenEnv(): Promise<Record<string, string>> {
    if (!this.options.token) return {};
    const token = await resolveToken(this.options.token);
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
  }

  private run(
    args: string[],
    opts: { input?: string; env?: Record<string, string> } = {},
  ): Promise<string> {
    return this.tokenEnv().then((tokenEnv) => this.spawnGit(args, opts, tokenEnv));
  }

  private spawnGit(
    args: string[],
    opts: { input?: string; env?: Record<string, string> },
    tokenEnv: Record<string, string>,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...tokenEnv, ...opts.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // A hung fetch or push must not wedge every page operation behind the write lock.
      const timer = setTimeout(() => child.kill('SIGKILL'), GIT_TIMEOUT_MS);
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => err.push(d));
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
        else
          reject(
            new GitError(
              args.find((a) => !a.startsWith('-') && a !== this.options.gitDir) ?? 'git',
              code,
              Buffer.concat(err).toString('utf8'),
            ),
          );
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(opts.input ?? '');
    });
  }
}
