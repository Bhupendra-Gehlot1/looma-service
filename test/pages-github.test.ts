import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import pino from 'pino';

import { ConflictError } from '../src/common/errors/domain-errors';
import { GithubPrs } from '../src/services/pages-github';
import type { PageChange } from '../src/services/pages-git.store';

const logger = pino({ level: 'silent' });
const COMMIT = 'c'.repeat(40);
const MERGE = 'm'.repeat(40);
const change = {
  id: 'abcdefghijkl',
  slug: 'terms',
  title: 'Terms',
  maker: { email: 'a@example.test', name: null },
} as unknown as PageChange;

const originalFetch = globalThis.fetch;
const calls: string[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const useFetch = (handler: (url: string) => Response) => {
  globalThis.fetch = (input: Parameters<typeof fetch>[0]) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return Promise.resolve(handler(url));
  };
};

before(() => {
  useFetch((url) => {
    calls.push(url);
    if (url.includes('/pulls?state=open&head=')) {
      return json([{ number: 7, state: 'open', merged: false, head: { sha: COMMIT } }]);
    }
    if (url.endsWith('/pulls/7/merge')) return json({ merged: true, merge_commit: { sha: MERGE } });
    if (url.includes('/git/refs/heads/cms/')) return new Response(null, { status: 204 });
    return json({ message: 'unexpected' }, 404);
  });
});

after(() => {
  globalThis.fetch = originalFetch;
});

const prs = () => new GithubPrs({ repo: 'o/r', token: 't', base: 'main' }, logger);
const publisher = { email: 'b@example.test', name: null };

describe('GithubPrs status/merge', () => {
  it('status reports an open pull request', async () => {
    useFetch((url) =>
      url.includes('/pulls?state=all&head=')
        ? json([
            {
              number: 7,
              state: 'open',
              merged: false,
              merge_commit: null,
              head: { sha: COMMIT },
            },
          ])
        : json([]),
    );
    const status = await prs().status('abcdefghijkl');
    assert.equal(status?.number, 7);
    assert.equal(status?.state, 'open');
    assert.equal(status?.merged, false);
    assert.equal(status?.mergeCommit, null);
  });

  it('status reports a merged pull request with its merge commit', async () => {
    useFetch((url) =>
      url.includes('/pulls?state=all&head=')
        ? json([
            {
              number: 7,
              state: 'closed',
              merged: true,
              merge_commit: { sha: MERGE },
              head: { sha: COMMIT },
            },
          ])
        : json([]),
    );
    const status = await prs().status('abcdefghijkl');
    assert.equal(status?.merged, true);
    assert.equal(status?.mergeCommit, MERGE);
  });

  it('status reports a closed-unmerged pull request and null when absent', async () => {
    useFetch((url) =>
      url.includes('/pulls?state=all&head=')
        ? json([
            {
              number: 8,
              state: 'closed',
              merged: false,
              merge_commit: null,
              head: { sha: COMMIT },
            },
          ])
        : json([]),
    );
    const closed = await prs().status('abcdefghijkl');
    assert.equal(closed?.merged, false);
    assert.equal(closed?.mergeCommit, null);

    useFetch((url) => (url.includes('/pulls?state=all&head=') ? json([]) : json([])));
    assert.equal(await prs().status('abcdefghijkl'), null);
  });

  it('merge returns the merge commit and deletes the branch', async () => {
    calls.length = 0;
    useFetch((url) => {
      if (url.includes('/pulls?state=open&head=')) {
        return json([{ number: 7, state: 'open', merged: false, head: { sha: COMMIT } }]);
      }
      if (url.endsWith('/pulls/7/merge'))
        return json({ merged: true, merge_commit: { sha: MERGE } });
      if (url.includes('/git/refs/heads/cms/')) return new Response(null, { status: 204 });
      return json({}, 404);
    });
    assert.equal(await prs().merge(change, publisher), MERGE);
    assert.ok(calls.some((c) => c.endsWith('/pulls/7/merge')));
    assert.ok(calls.some((c) => c.includes('/git/refs/heads/cms/abcdefghijkl')));
  });

  it('merge treats a concurrent merge as success and returns its commit', async () => {
    useFetch((url) => {
      if (url.includes('/pulls?state=open&head=')) {
        return json([{ number: 7, state: 'open', merged: false, head: { sha: COMMIT } }]);
      }
      if (url.endsWith('/pulls/7/merge')) return json({ message: 'Already merged' }, 405);
      if (url.endsWith('/pulls/7')) {
        return json({
          number: 7,
          state: 'closed',
          merged: true,
          merge_commit: { sha: MERGE },
          head: { sha: COMMIT },
        });
      }
      if (url.includes('/git/refs/heads/cms/')) return new Response(null, { status: 204 });
      return json({}, 404);
    });
    assert.equal(await prs().merge(change, publisher), MERGE);
  });

  it('merge throws a pre-merge conflict when the PR is closed without merging', async () => {
    useFetch((url) => {
      if (url.includes('/pulls?state=open&head=')) {
        return json([{ number: 7, state: 'open', merged: false, head: { sha: COMMIT } }]);
      }
      if (url.endsWith('/pulls/7/merge')) return json({ message: 'not mergeable' }, 405);
      if (url.endsWith('/pulls/7')) {
        return json({
          number: 7,
          state: 'closed',
          merged: false,
          merge_commit: null,
          head: { sha: COMMIT },
        });
      }
      return json({}, 404);
    });
    await assert.rejects(prs().merge(change, publisher), ConflictError);
  });
});
