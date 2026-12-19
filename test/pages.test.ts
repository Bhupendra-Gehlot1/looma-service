import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';

import { ConflictError, ForbiddenError, NotFoundError } from '../src/common/errors/domain-errors';
import {
  GitPagesStore,
  isValidSlug,
  parsePage,
  serializePage,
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
const fresh = (remote?: string, requireChecker = false) => {
  const gitDir = path.join(root, `repo-${++n}.git`);
  return {
    gitDir,
    store: new GitPagesStore({
      gitDir,
      baseBranch: 'main',
      contentDir: 'content/pages',
      remote,
      requireChecker,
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

describe('pages in git (maker/checker)', () => {
  afterEach(() => undefined);

  it('creates the repository on first use and starts empty', async () => {
    const { store } = fresh();
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await store.changes(), []);
  });

  it('keeps an edit out of the published branch until someone else approves it', async () => {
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

    // The maker wrote it, the checker published it; both are in git.
    assert.equal(git(gitDir, 'log', '-1', '--format=%an|%cn', 'main').trim(), 'Asha|ben');
    assert.match(
      git(gitDir, 'log', '-1', '--format=%B', 'main'),
      /Looma-Approved-By: ben@example\.test/,
    );
  });

  it('lets anyone approve their own change unless a checker is required', async () => {
    const { store } = fresh();
    const change = await store.submit('terms', 'Terms', 'x', null, asha);
    const page = await store.approve(change.id, asha);
    assert.equal(page.slug, 'terms');
  });

  it('will not let you approve your own change, in any letter case', async () => {
    const { store } = fresh(undefined, true);
    const change = await store.submit('terms', 'Terms', 'x', null, asha);
    await assert.rejects(store.approve(change.id, asha), ForbiddenError);
    await assert.rejects(
      store.approve(change.id, { ...asha, email: 'ASHA@example.test' }),
      ForbiddenError,
    );
    assert.deepEqual(await store.list(), []);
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
  const setup = (state: 'pending' | 'failed' | 'passed', waitMs = 2000) => {
    const { store } = fresh();
    const merged: string[] = [];
    const prs = {
      open: () => Promise.resolve('https://github.com/o/r/pull/1'),
      openByChange: () => Promise.resolve(new Map()),
      checks: () =>
        Promise.resolve({ state, failing: state === 'failed' ? ['validate-page'] : [] }),
      // GitHub merges the pull request; here the store stands in for the merged branch.
      merge: (change: { id: string }, who: { email: string }) => {
        merged.push(who.email);
        return store.approve(change.id, { email: 'bot@x', name: null }).then(() => undefined);
      },
    };
    const pages = new PagesService(store, prs as unknown as GithubPrs, {
      publishViaPr: true,
      publishWaitMs: waitMs,
    });
    return { pages, merged, decap: new DecapService(pages, 'content/pages') };
  };
  const send = (pages: PagesService) =>
    pages.submitRaw('terms', '---\ntitle: Terms\n---\nv1\n', 'pages', asha);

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

  it('merges once checks pass and answers only after the page-live callback', async () => {
    const { pages, merged } = setup('passed');
    const change = await send(pages);
    let answered = false;
    const publishing = pages.approve(change.id, ben).then((page) => {
      answered = true;
      return page;
    });
    // Git runs a few commands before the merge happens; wait for it, not for a fixed time.
    for (let i = 0; i < 100 && merged.length === 0; i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(merged, ['ben@example.test']);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(answered, false, 'waits while the page is going live');
    await pages.markLive(['terms']);
    assert.equal((await publishing).title, 'Terms');
  });

  it('does not hang forever if the callback never comes', async () => {
    const { pages } = setup('passed', 50);
    const change = await send(pages);
    assert.equal((await pages.approve(change.id, ben)).slug, 'terms');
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
