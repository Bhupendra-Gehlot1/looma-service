import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { ConflictError, NotFoundError } from '../src/common/errors/domain-errors';
import {
  GitPagesStore,
  isValidSlug,
  parsePage,
  serializePage,
  type PageChange,
} from '../src/services/pages-git.store';
import { githubRepoOf, type GithubPrs } from '../src/services/pages-github';
import { DecapService } from '../src/services/decap.service';
import { PagesService } from '../src/services/pages.service';

const asha = {
  id: 'asha',
  username: 'asha',
  email: 'asha@example.test',
  name: 'Asha',
  admin: true,
};
const ben = { id: 'ben', username: 'ben', email: 'ben@example.test', name: null, admin: true };

let root: string;
before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'looma-pages-test-'));
});
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const fresh = (remote?: string) => {
  const gitDir = path.join(root, `repo-${++n}.git`);
  return {
    gitDir,
    store: new GitPagesStore({
      gitDir,
      baseBranch: 'main',
      contentDir: 'content/pages',
      remote,
    }),
  };
};
const git = (gitDir: string, ...args: string[]) =>
  execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8' });

describe('page file format', () => {
  it('round-trips a title with quotes and a body with markdown', () => {
    const text = serializePage('CRIF "Terms" & more', 'Hello **world**\n\n- one\n');
    assert.deepEqual(parsePage(text), {
      title: 'CRIF "Terms" & more',
      body: 'Hello **world**\n\n- one',
      fields: { title: 'CRIF "Terms" & more' },
    });
  });

  it('reads the front matter an editor writes: other quoting, extra fields, lists', () => {
    const text =
      "---\nlayout: people\ntitle: 'Humans of the team'\npeople:\n  - name: Raunak\n    role: frontend\n---\nbody\n";
    const page = parsePage(text);
    assert.equal(page.title, 'Humans of the team');
    assert.equal(page.body, 'body');
    assert.deepEqual(page.fields.people, [{ name: 'Raunak', role: 'frontend' }]);
    assert.equal(page.fields.layout, 'people');
  });

  it('only accepts safe slugs', () => {
    for (const ok of ['crif-terms', 'a', 'privacy-2026']) assert.equal(isValidSlug(ok), true, ok);
    for (const bad of [
      '',
      'Crif',
      '../etc/passwd',
      'a/b',
      'a--b',
      '-a',
      'a-',
      'a b',
      'x'.repeat(81),
    ]) {
      assert.equal(isValidSlug(bad), false, bad);
    }
  });
});

describe('pages in git', () => {
  afterEach(() => undefined);

  it('creates the repository on first use and starts empty', async () => {
    const { store } = fresh();
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await store.changes(), []);
  });

  it('publishes a change and records the maker and approver', async () => {
    const { store, gitDir } = fresh();
    const change = await store.submit('terms', 'Terms', 'First draft', null, asha);

    assert.deepEqual(await store.list(), []);
    await assert.rejects(store.get('terms'), NotFoundError);
    assert.equal((await store.changes()).length, 1);
    assert.equal(change.maker.email, 'asha@example.test');

    const page = await store.approve(change.id, ben);
    assert.equal(page.body, 'First draft');
    assert.equal((await store.changes()).length, 0);
    assert.deepEqual(
      (await store.list()).map((p) => p.slug),
      ['terms'],
    );

    // The maker wrote it and a different editor approved it; both are in git.
    assert.equal(git(gitDir, 'log', '-1', '--format=%an|%cn', 'main').trim(), 'Asha|ben');
    assert.match(
      git(gitDir, 'log', '-1', '--format=%B', 'main'),
      /Looma-Approved-By: ben@example\.test/,
    );
  });

  it('lets the maker approve their own change, in any letter case', async () => {
    const { store } = fresh();
    const change = await store.submit('terms', 'Terms', 'x', null, asha);
    const page = await store.approve(change.id, { ...asha, email: 'ASHA@example.test' });
    assert.equal(page.slug, 'terms');
  });

  it('refuses to edit a page that moved on since it was opened', async () => {
    const { store } = fresh();
    const page = await store.approve(
      (await store.submit('terms', 'Terms', 'v1', null, asha)).id,
      ben,
    );

    await store.approve((await store.submit('terms', 'Terms', 'v2', page.blob, asha)).id, ben);
    await assert.rejects(store.submit('terms', 'Terms', 'v3', page.blob, ben), ConflictError);
    await assert.rejects(store.submit('terms', 'Terms', 'v3', null, ben), ConflictError);
  });

  it('refuses an edit that changes nothing', async () => {
    const { store } = fresh();
    const page = await store.approve(
      (await store.submit('terms', 'Terms', 'v1', null, asha)).id,
      ben,
    );
    await assert.rejects(store.submit('terms', 'Terms', 'v1', page.blob, ben), ConflictError);
  });

  it('will not publish a change the page has moved on from', async () => {
    const { store } = fresh();
    const page = await store.approve(
      (await store.submit('terms', 'Terms', 'v1', null, asha)).id,
      ben,
    );
    const a = await store.submit('terms', 'Terms', 'from asha', page.blob, asha);
    const b = await store.submit('terms', 'Terms', 'from ben', page.blob, ben);

    await store.approve(a.id, ben);
    await assert.rejects(store.approve(b.id, asha), ConflictError);
    assert.equal((await store.get('terms')).body, 'from asha');
  });

  it('lets the maker withdraw and anyone turn a change down', async () => {
    const { store } = fresh();
    const a = await store.submit('terms', 'Terms', 'x', null, asha);
    await store.discard(a.id);
    assert.equal((await store.changes()).length, 0);
    await assert.rejects(store.change(a.id), NotFoundError);
  });

  it('treats a made-up or path-like change id as not found', async () => {
    const { store } = fresh();
    for (const id of ['nope', '../main', '0123456789ab', 'cms/../../x']) {
      await assert.rejects(store.change(id), NotFoundError, id);
    }
  });

  it('refuses to start a change when the remote cannot be reached', async () => {
    const { store } = fresh(path.join(root, 'does-not-exist.git'));
    await assert.rejects(store.submit('terms', 'Terms', 'x', null, asha));
  });
});

describe('pages with a remote (GitHub) as the truth', () => {
  const makeRemote = () => {
    const remote = path.join(root, `remote-${++n}.git`);
    execFileSync('git', ['init', '--bare', '-q', '--initial-branch=main', remote]);
    return remote;
  };

  it('pushes an approved page to the remote', async () => {
    const remote = makeRemote();
    const { store } = fresh(remote);
    await store.approve((await store.submit('terms', 'Terms', 'v1', null, asha)).id, ben);
    assert.equal(git(remote, 'show', 'main:content/pages/terms.md').includes('v1'), true);
  });

  it('puts the live branch on an empty remote before any change branch', async () => {
    // GitHub makes the first pushed branch the default, so it must be the live one.
    const remote = makeRemote();
    const { store } = fresh(remote);
    await store.submit('terms', 'Terms', 'v1', null, asha);
    assert.equal(git(remote, 'rev-parse', '--verify', 'main').length > 0, true);
  });

  it('does not publish when the remote refuses the live branch, and the change keeps waiting', async () => {
    // A remote that takes change branches but refuses to move the live branch.
    const strict = makeRemote();
    const hook = path.join(strict, 'hooks', 'pre-receive');
    writeFileSync(
      hook,
      '#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] && [ "$old" != 0000000000000000000000000000000000000000 ] && exit 1; done\nexit 0\n',
    );
    chmodSync(hook, 0o755);
    const { store } = fresh(strict);
    const change = await store.submit('terms', 'Terms', 'v1', null, asha);
    await assert.rejects(store.approve(change.id, ben));
    assert.deepEqual(await store.list(), [], 'the base branch was put back');
    assert.equal((await store.changes()).length, 1, 'the change is still waiting');
  });

  it('a fresh process sees published pages and waiting changes that live on the remote', async () => {
    const remote = makeRemote();
    const first = fresh(remote);
    const live = await first.store.approve(
      (await first.store.submit('terms', 'Terms', 'v1', null, asha)).id,
      ben,
    );
    const waiting = await first.store.submit('terms', 'Terms', 'v2', live.blob, asha);
    assert.equal(git(remote, 'rev-parse', '--verify', `cms/${waiting.id}`).length > 0, true);

    // A new container: empty disk, same remote.
    const second = fresh(remote);
    assert.deepEqual(
      (await second.store.list()).map((p) => p.slug),
      ['terms'],
    );
    assert.deepEqual(
      (await second.store.changes()).map((c) => c.id),
      [waiting.id],
    );
    const page = await second.store.approve(waiting.id, ben);
    assert.equal(page.body, 'v2');
    assert.match(git(remote, 'show', 'main:content/pages/terms.md'), /v2/);
    assert.equal(git(remote, 'branch', '--list', 'cms/*').trim(), '', 'its branch was tidied up');
  });

  it('withdrawing a change removes its branch from the remote too', async () => {
    const remote = makeRemote();
    const { store } = fresh(remote);
    const change = await store.submit('terms', 'Terms', 'x', null, asha);
    await store.discard(change.id);
    assert.equal(git(remote, 'branch', '--list', 'cms/*').trim(), '');
    assert.equal((await fresh(remote).store.changes()).length, 0);
  });
});

describe('PagesService', () => {
  it('lists what is published, and not what is still waiting', async () => {
    const service = new PagesService(fresh().store);
    const live = await service.submitRaw('terms', '---\ntitle: Terms\n---\nv1\n', null, asha);
    await service.approve(live.id, ben);
    await service.submitRaw('draft-only', '---\ntitle: Draft\n---\nx\n', null, asha);

    assert.deepEqual(
      (await service.listPublished()).map((p) => [p.slug, p.title]),
      [['terms', 'Terms']],
    );
    // Who last edited it and when comes straight from git history, nothing is stored.
    const page = await service.getPublished('terms');
    assert.equal(page.updatedBy, 'Asha');
    assert.match(page.updatedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });

  it('shows a reviewer the published page next to the edit', async () => {
    const service = new PagesService(fresh().store);
    const first = await service.submitRaw('terms', `---\ntitle: Terms\n---\nv1\n`, null, asha);
    await service.approve(first.id, ben);
    const edit = await service.submitRaw('terms', `---\ntitle: Terms 2\n---\nv2\n`, null, asha);

    const detail = await service.change(edit.id);
    assert.deepEqual(detail.current, { title: 'Terms', body: 'v1' });
    assert.equal(await service.change(first.id).catch(() => null), null, 'approved change is gone');
  });
});

describe('GitHub pull requests for changes', () => {
  it('reads the repo from a github.com remote and ignores anything else', () => {
    assert.equal(
      githubRepoOf('https://github.com/example/looma-templates.git'),
      'example/looma-templates',
    );
    assert.equal(githubRepoOf('git@github.com:o/r.git'), 'o/r');
    assert.equal(githubRepoOf('/tmp/some/remote.git'), null);
    assert.equal(githubRepoOf(undefined), null);
  });

  it('keeps the change when the pull request cannot be opened, and shows the link when it can', async () => {
    const { store } = fresh();
    const down = {
      open: () => Promise.resolve(null),
      openByChange: () => Promise.resolve(new Map()),
    };
    const service = new PagesService(store, down as unknown as GithubPrs);
    const sent = await service.submitRaw('terms', `---\ntitle: Terms\n---\nv1\n`, null, asha);
    assert.equal(sent.prUrl, null);
    assert.equal((await service.changes()).length, 1);

    const url = 'https://github.com/o/r/pull/1';
    const up = {
      open: () => Promise.resolve(url),
      openByChange: () => Promise.resolve(new Map([[sent.id, url]])),
    };
    const linked = new PagesService(store, up as unknown as GithubPrs);
    assert.equal((await linked.changes())[0]?.prUrl, url);
    assert.equal((await linked.change(sent.id)).prUrl, url);
  });
});

describe('published pages for the public site', () => {
  it('is served from memory and forgotten when a new version is approved', async () => {
    const { store } = fresh();
    const service = new PagesService(store);
    const v1 = await service.submitRaw('terms', `---\ntitle: Terms\n---\nv1\n`, null, asha);
    await service.approve(v1.id, ben);
    assert.equal((await service.getPublished('terms')).body, 'v1');

    const v2 = await service.submitRaw('terms', `---\ntitle: Terms\n---\nv2\n`, null, asha);
    assert.equal(
      (await service.getPublished('terms')).body,
      'v1',
      'a waiting change is not published',
    );
    await service.approve(v2.id, ben);
    assert.equal((await service.getPublished('terms')).body, 'v2', 'approval clears the copy');

    await assert.rejects(service.getPublished('nope'), NotFoundError);
  });
});

describe('approving a change', () => {
  it('lands as a merge of the change, so GitHub shows its pull request as merged', async () => {
    const { store, gitDir } = fresh();
    const change = await store.submit('terms', 'Terms', 'v1', null, asha);
    const tip = git(gitDir, 'rev-parse', `refs/heads/cms/${change.id}`).trim();
    await store.approve(change.id, ben);
    const parents = git(gitDir, 'log', '-1', '--format=%P', 'main').trim().split(' ');
    assert.equal(parents.length, 2);
    assert.ok(parents.includes(tip));
    assert.equal(git(gitDir, 'log', '-1', '--format=%an|%cn', 'main').trim(), 'Asha|ben');
  });

  it('does not list a change that was already merged into the live branch', async () => {
    const { store, gitDir } = fresh();
    const change = await store.submit('terms', 'Terms', 'v1', null, asha);
    // Merged somewhere else (a GitHub merge): its commit becomes part of the live branch.
    const tip = git(gitDir, 'rev-parse', `refs/heads/cms/${change.id}`).trim();
    git(gitDir, 'update-ref', 'refs/heads/main', tip);
    assert.deepEqual(await store.changes(), []);
  });
});

describe('Decap backend', () => {
  const setup = () => {
    const pages = new PagesService(fresh().store);
    return new DecapService(pages, 'content/pages');
  };
  const file = '---\nlayout: people\ntitle: Humans\npeople:\n  - name: Raunak\n---\n';
  const persist = (service: DecapService, status = 'draft') =>
    service.handle(
      'persistEntry',
      {
        dataFiles: [{ path: 'content/pages/humans.md', slug: 'humans', raw: file }],
        assets: [],
        options: { collectionName: 'humans', useWorkflow: true, status },
      },
      asha,
    );

  it('keeps a save under review until it is published, then lists the page', async () => {
    const service = setup();
    assert.deepEqual(
      await service.handle('entriesByFolder', { folder: 'content/pages' }, asha),
      [],
    );
    await persist(service);
    assert.deepEqual(await service.handle('unpublishedEntries', {}, asha), ['humans/humans']);
    assert.deepEqual(
      await service.handle('entriesByFolder', { folder: 'content/pages' }, asha),
      [],
    );

    const open = (await service.handle(
      'unpublishedEntry',
      { collection: 'humans', slug: 'humans' },
      asha,
    )) as {
      status: string;
      diffs: { path: string; newFile: boolean }[];
    };
    assert.equal(open.status, 'draft');
    assert.deepEqual(
      open.diffs.map((d) => [d.path, d.newFile]),
      [['content/pages/humans.md', true]],
    );
    assert.deepEqual(
      await service.handle(
        'unpublishedEntryDataFile',
        { collection: 'humans', slug: 'humans', path: 'content/pages/humans.md' },
        asha,
      ),
      { data: file },
    );

    await service.handle(
      'updateUnpublishedEntryStatus',
      { collection: 'humans', slug: 'humans', newStatus: 'pending_publish' },
      asha,
    );
    await service.handle('publishUnpublishedEntry', { collection: 'humans', slug: 'humans' }, ben);
    const live = (await service.handle('entriesByFolder', { folder: 'content/pages' }, asha)) as {
      data: string;
      file: { path: string };
    }[];
    assert.equal(live.length, 1);
    assert.equal(live[0]?.data, file);
    assert.equal(live[0]?.file.path, 'content/pages/humans.md');
    assert.deepEqual(await service.handle('unpublishedEntries', {}, asha), []);
  });

  it('saving twice replaces the open change, and deleting it turns it down', async () => {
    const service = setup();
    await persist(service);
    await persist(service, 'pending_review');
    assert.deepEqual(await service.handle('unpublishedEntries', {}, asha), ['humans/humans']);
    await service.handle('deleteUnpublishedEntry', { collection: 'humans', slug: 'humans' }, asha);
    assert.deepEqual(await service.handle('unpublishedEntries', {}, asha), []);
    await assert.rejects(
      service.handle('unpublishedEntry', { collection: 'humans', slug: 'humans' }, asha),
      NotFoundError,
    );
  });

  it('refuses uploads, bad page names and unknown actions', async () => {
    const service = setup();
    await assert.rejects(
      service.handle(
        'persistEntry',
        { dataFiles: [{ slug: 'x', raw: file }], assets: [{ path: 'a.png' }], options: {} },
        asha,
      ),
      ConflictError,
    );
    await assert.rejects(
      service.handle(
        'persistEntry',
        { dataFiles: [{ slug: 'Bad Name', raw: file }], assets: [], options: {} },
        asha,
      ),
      ConflictError,
    );
    await assert.rejects(service.handle('nope', {}, asha), ConflictError);
  });
});

describe('publishing through GitHub checks', () => {
  const COMMIT = 'a'.repeat(40);
  const MERGE_COMMIT = 'b'.repeat(40);

  interface Harness {
    pages: PagesService;
    merged: string[];
    mergeCalls: string[];
    pr: { number: number; merged: boolean; mergeCommit: string | null };
    decap: DecapService;
  }

  const makeHarness = (
    store: GitPagesStore,
    state: 'pending' | 'failed' | 'passed',
    waitMs = 2000,
  ): Harness => {
    const merged: string[] = [];
    const mergeCalls: string[] = [];
    const pr = { number: 1, merged: false, mergeCommit: MERGE_COMMIT };
    const prs = {
      open: () => Promise.resolve('https://github.com/o/r/pull/1'),
      openByChange: () => Promise.resolve(new Map()),
      checks: () =>
        Promise.resolve({ state, failing: state === 'failed' ? ['validate-page'] : [] }),
      status: () =>
        pr.merged
          ? {
              number: pr.number,
              state: 'closed' as const,
              merged: true,
              mergeCommit: MERGE_COMMIT,
              sha: COMMIT,
            }
          : {
              number: pr.number,
              state: 'open' as const,
              merged: false,
              mergeCommit: null,
              sha: COMMIT,
            },
      // GitHub merges the pull request; the store stands in for the merged branch.
      merge: async (change: { id: string }, who: { email: string }) => {
        mergeCalls.push(who.email);
        if (pr.merged) return MERGE_COMMIT;
        merged.push(who.email);
        pr.merged = true;
        await store.approve(change.id, { email: 'bot@x', name: null });
        return MERGE_COMMIT;
      },
    };
    const pages = new PagesService(store, prs as unknown as GithubPrs, {
      publishViaPr: true,
      publishWaitMs: waitMs,
    });
    return { pages, merged, mergeCalls, pr, decap: new DecapService(pages, 'content/pages') };
  };

  const setup = (state: 'pending' | 'failed' | 'passed', waitMs = 2000) => {
    const { store } = fresh();
    return makeHarness(store, state, waitMs);
  };
  const send = (pages: PagesService) =>
    pages.submitRaw('terms', '---\ntitle: Terms\n---\nv1\n', 'pages', asha);

  const until = async (predicate: () => boolean, timeoutMs = 3000) => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  /**
   * Keeps a snapshot of a change (and its blob) even after the real store consumes the
   * change branch, so a retry can still load the change the way a live process would
   * (the local change ref survives a GitHub merge).
   */
  const snapshotStore = (store: GitPagesStore): GitPagesStore => {
    const cache = new Map<string, { change: PageChange; blob: string }>();
    const load = async (id: string) => {
      if (!cache.has(id)) {
        const change = await store.change(id);
        cache.set(id, { change, blob: await store.changeBlob(id) });
      }
      return cache.get(id)!;
    };
    return {
      change: (id: string) => load(id).then((entry) => entry.change),
      changeBlob: (id: string) => load(id).then((entry) => entry.blob),
      changes: () => store.changes(),
      submitRaw: (...args: Parameters<GitPagesStore['submitRaw']>) => store.submitRaw(...args),
      approve: (...args: Parameters<GitPagesStore['approve']>) => store.approve(...args),
      refresh: () => store.refresh(),
      get: (slug: string) => store.get(slug),
      list: () => store.list(),
      discard: (id: string) => store.discard(id),
    } as unknown as GitPagesStore;
  };

  it('refuses to publish while checks are running or failed, and says why', async () => {
    for (const [state, text] of [
      ['pending', /still running/],
      ['failed', /validate-page/],
    ] as const) {
      const { pages, merged } = setup(state);
      const change = await send(pages);
      await assert.rejects(pages.approve(change.id, ben), text);
      assert.deepEqual(merged, []);
    }
  });

  it('merges once checks pass and answers only after the matching callback', async () => {
    const { pages, merged, pr } = setup('passed');
    const change = await send(pages);
    let answered = false;
    const publishing = pages.approve(change.id, ben).then((page) => {
      answered = true;
      return page;
    });
    // Git runs a few commands before the merge happens; wait for it, not for a fixed time.
    await until(() => merged.length === 1);
    assert.deepEqual(merged, ['ben@example.test']);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(answered, false, 'waits while the page is going live');
    await pages.markLive(['terms'], { commit: pr.mergeCommit });
    assert.equal((await publishing).title, 'Terms');
  });

  it('does not hang forever if the callback never comes', async () => {
    const { pages } = setup('passed', 50);
    const change = await send(pages);
    assert.equal((await pages.approve(change.id, ben)).slug, 'terms');
  });

  it('retries an already merged pull request without merging again', async () => {
    const { store } = fresh();
    const { pages, merged, mergeCalls, pr } = makeHarness(snapshotStore(store), 'passed');
    const change = await send(pages);
    const first = pages.approve(change.id, ben);
    await until(() => merged.length === 1);
    await pages.markLive([change.slug], { commit: pr.mergeCommit });
    await first;

    const retry = await pages.approve(change.id, ben);
    assert.equal(mergeCalls.length, 1, 'the merged PR must not be merged again');
    assert.equal(retry.slug, 'terms');
    assert.equal(retry.title, 'Terms');
  });

  it('retries a merged publication even when the first callback never arrived', async () => {
    const { store } = fresh();
    const { pages, merged, mergeCalls } = makeHarness(snapshotStore(store), 'passed', 100);
    const change = await send(pages);
    const first = await pages.approve(change.id, ben);
    assert.equal(first.slug, 'terms');
    assert.equal(merged.length, 1);

    const retry = await pages.approve(change.id, ben);
    assert.equal(mergeCalls.length, 1);
    assert.equal(retry.slug, 'terms');
  });

  it('succeeds when the merge succeeded but the store refresh fails', async () => {
    const { store } = fresh();
    const wrapped = {
      change: (id: string) => store.change(id),
      changes: () => store.changes(),
      submitRaw: (...args: Parameters<GitPagesStore['submitRaw']>) => store.submitRaw(...args),
      approve: (...args: Parameters<GitPagesStore['approve']>) => store.approve(...args),
      refresh: () => {
        throw new Error('refresh exploded');
      },
      get: (slug: string) => store.get(slug),
      list: () => store.list(),
      changeBlob: (id: string) => store.changeBlob(id),
      discard: (id: string) => store.discard(id),
    } as unknown as GitPagesStore;

    const { pages, merged } = makeHarness(wrapped, 'passed', 100);
    const change = await send(pages);
    const page = await pages.approve(change.id, ben);
    await until(() => merged.length === 1);
    assert.equal(page.slug, 'terms');
    assert.equal(page.title, 'Terms');
    assert.match(page.body, /v1/);
  });

  it('succeeds when the merge succeeded but reading the live page fails', async () => {
    const { store } = fresh();
    let failGet = false;
    const base = snapshotStore(store);
    const wrapped = {
      ...base,
      get: async (slug: string) => {
        if (failGet) throw new Error('get exploded');
        return store.get(slug);
      },
    } as unknown as GitPagesStore;

    const { pages } = makeHarness(wrapped, 'passed', 100);
    const change = await send(pages);
    failGet = true;
    const page = await pages.approve(change.id, ben);
    assert.equal(page.slug, 'terms');
    assert.equal(page.title, 'Terms');
    assert.match(page.body, /v1/);
  });

  it('does not let an old callback resolve a newer publish', async () => {
    const { pages, merged, pr } = setup('passed', 5000);
    const change = await send(pages);
    let answered = false;
    const publishing = pages.approve(change.id, ben).then(() => {
      answered = true;
    });
    await until(() => merged.length === 1);
    await new Promise((r) => setTimeout(r, 100));

    await pages.markLive([change.slug], { commit: 'f'.repeat(40) }); // old/wrong commit
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(answered, false, 'an old callback must not resolve the new publish');

    await pages.markLive([change.slug], { commit: pr.mergeCommit });
    await publishing;
    assert.equal(answered, true);
  });

  it('ignores a callback without a commit for a correlated publish', async () => {
    const { pages, merged, pr } = setup('passed', 5000);
    const change = await send(pages);
    let answered = false;
    const publishing = pages.approve(change.id, ben).then(() => {
      answered = true;
    });
    await until(() => merged.length === 1);
    await new Promise((r) => setTimeout(r, 100));

    await pages.markLive([change.slug]); // legacy, no commit
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(answered, false, 'a commit-less callback must not resolve a correlated publish');

    await pages.markLive([change.slug], { commit: pr.mergeCommit });
    await publishing;
    assert.equal(answered, true);
  });

  it('handles duplicate matching callbacks idempotently', async () => {
    const { pages, merged, pr } = setup('passed', 2000);
    const change = await send(pages);
    const publishing = pages.approve(change.id, ben);
    await until(() => merged.length === 1);
    await pages.markLive([change.slug], { commit: pr.mergeCommit });
    await pages.markLive([change.slug], { commit: pr.mergeCommit });
    assert.equal((await publishing).title, 'Terms');
  });

  it('shows Decap In review until checks pass, and blocks Ready before that', async () => {
    const pending = setup('pending');
    await send(pending.pages);
    const entry = (await pending.decap.handle('unpublishedEntry', { id: 'pages/terms' }, asha)) as {
      status: string;
    };
    assert.equal(entry.status, 'pending_review');
    await assert.rejects(
      pending.decap.handle(
        'updateUnpublishedEntryStatus',
        { id: 'pages/terms', newStatus: 'pending_publish' },
        asha,
      ),
      /still running/,
    );

    const passed = setup('passed');
    await send(passed.pages);
    const ready = (await passed.decap.handle('unpublishedEntry', { id: 'pages/terms' }, asha)) as {
      status: string;
    };
    assert.equal(ready.status, 'pending_publish');
  });
});
