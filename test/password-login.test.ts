import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import pino from 'pino';

import { createApp } from '../src/app';
import { hashPassword } from '../src/common/password';
import { loadConfig } from '../src/configs';
import { createContainer } from '../src/container';

const SECRET = 'jwt-secret-for-tests-0123456789abcdef';
const ORIGIN = 'https://admin.example.test';

describe('cookie sessions, registration and own pages (AUTH_MODE=jwt)', () => {
  let base = '';
  let close = () => {};
  let dir = '';

  /** Tiny cookie jar: name → value. */
  const jar = () => {
    const cookies = new Map<string, string>();
    const call = async (url: string, init: RequestInit = {}) => {
      const res = await fetch(`${base}${url}`, {
        ...init,
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
          ...(init.headers as Record<string, string>),
        },
      });
      for (const line of res.headers.getSetCookie()) {
        const [pair = ''] = line.split(';');
        const eq = pair.indexOf('=');
        const name = pair.slice(0, eq);
        const value = pair.slice(eq + 1);
        if (/Max-Age=0/i.test(line) || !value) cookies.delete(name);
        else cookies.set(name, value);
      }
      return res;
    };
    const post = (url: string, body: unknown = {}) =>
      call(url, { method: 'POST', body: JSON.stringify(body) });
    return { cookies, call, post };
  };

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'looma-auth-test-'));
    const users = JSON.stringify([
      {
        username: 'asha',
        name: 'Asha',
        passwordHash: await hashPassword('correct horse battery'),
      },
    ]);
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      AUTH_MODE: 'jwt',
      CORS_ALLOWED_ORIGINS: `${ORIGIN}/`,
      JWT_SECRET: SECRET,
      PASSWORD_PEPPER: 'pepper-for-tests-0123456789',
      LOOMA_USERS: users,
      PAGES_GIT_DIR: path.join(dir, 'pages.git'),
      PAGES_BASE_BRANCH: 'main',
      LOG_LEVEL: 'silent',
    });
    const server = createApp(createContainer({ config, logger: pino({ level: 'silent' }) })).listen(
      0,
    );
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/looma-service`;
    close = () => server.close();
  });

  after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('signs an admin in with HttpOnly cookies and no token in the body', async () => {
    const { post, call, cookies } = jar();
    const res = await post('/auth/login', { username: 'Asha', password: 'correct horse battery' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      user: { username: 'asha', name: 'Asha', admin: true, guest: false },
    });
    const set = res.headers.getSetCookie();
    assert.equal(set.length, 2);
    assert.ok(set.every((c) => /HttpOnly/i.test(c) && /SameSite=Lax/i.test(c)));
    assert.ok(set.find((c) => c.startsWith('looma_rt='))?.includes('Path=/looma-service/auth'));
    assert.deepEqual([...cookies.keys()].sort(), ['looma_at', 'looma_rt']);

    const me = await call('/admin/me');
    assert.deepEqual(await me.json(), {
      username: 'asha',
      name: 'Asha',
      admin: true,
      guest: false,
    });
  });

  it('answers a wrong password and an unknown user the same way', async () => {
    const { post } = jar();
    const wrong = await post('/auth/login', { username: 'asha', password: 'not the password' });
    const unknown = await post('/auth/login', { username: 'nobody', password: 'not the password' });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(await wrong.json(), await unknown.json());
  });

  it('refuses requests with no session or a refresh token used as an access token', async () => {
    assert.equal((await fetch(`${base}/admin/me`)).status, 401);
    const { post, cookies, call } = jar();
    await post('/auth/login', { username: 'asha', password: 'correct horse battery' });
    cookies.set('looma_at', cookies.get('looma_rt') ?? '');
    assert.equal((await call('/admin/me')).status, 401);
  });

  it('registers a person, who can then use the session and refresh it', async () => {
    const { post, call, cookies } = jar();
    const res = await post('/auth/register', {
      username: 'ravi',
      password: 'a long enough password',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      user: { username: 'ravi', name: 'ravi', admin: false, guest: false },
    });
    assert.deepEqual(await (await call('/admin/me')).json(), {
      username: 'ravi',
      name: 'ravi',
      admin: false,
      guest: false,
    });

    const before = cookies.get('looma_rt');
    const refreshed = await post('/auth/refresh');
    assert.equal(refreshed.status, 200);
    assert.ok(cookies.get('looma_rt'));
    assert.equal((await call('/admin/me')).status, 200);
    assert.ok(before);

    // Sign in again later with the same password.
    const again = jar();
    assert.equal(
      (await again.post('/auth/login', { username: 'ravi', password: 'a long enough password' }))
        .status,
      200,
    );
    assert.equal(
      (await again.post('/auth/login', { username: 'ravi', password: 'a different password' }))
        .status,
      401,
    );
  });

  it('refuses a taken username, an admin username and a short password', async () => {
    const { post } = jar();
    assert.equal(
      (await post('/auth/register', { username: 'ravi', password: 'a long enough password' }))
        .status,
      409,
    );
    assert.equal(
      (await post('/auth/register', { username: 'asha', password: 'a long enough password' }))
        .status,
      409,
    );
    assert.equal(
      (await post('/auth/register', { username: 'short-pw', password: 'tiny' })).status,
      409,
    );
    assert.equal(
      (await post('/auth/register', { username: 'guest', password: 'a long enough password' }))
        .status,
      409,
    );
  });

  it('logs out by clearing both cookies, and a refresh then fails', async () => {
    const { post, cookies } = jar();
    await post('/auth/login', { username: 'asha', password: 'correct horse battery' });
    const out = await post('/auth/logout');
    assert.equal(out.status, 204);
    assert.equal(cookies.size, 0);
    assert.equal((await post('/auth/refresh')).status, 401);
  });

  it('refuses a write from a site that is not allowed', async () => {
    const { post } = jar();
    const res = await post('/auth/login', { username: 'asha', password: 'correct horse battery' });
    assert.equal(res.status, 200);
    const evil = await fetch(`${base}/auth/logout`, {
      method: 'POST',
      headers: { origin: 'https://evil.example.test' },
    });
    assert.equal(evil.status, 403);
  });

  it('allows credentials only for the origins in CORS_ALLOWED_ORIGINS', async () => {
    const preflight = (origin: string) =>
      fetch(`${base}/auth/login`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST' },
      });
    const ok = await preflight(ORIGIN);
    assert.equal(ok.headers.get('access-control-allow-origin'), ORIGIN);
    assert.equal(ok.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(
      (await preflight('https://evil.example.test')).headers.get('access-control-allow-origin'),
      null,
    );
  });

  it('keeps each person to their own folder, and guest pages to admins', async () => {
    const decap = (s: ReturnType<typeof jar>, action: string, params: object) =>
      s.post('/admin/decap', { action, params });
    const entry = (path: string, title: string, collectionName = 'pages') => ({
      dataFiles: [
        {
          path,
          slug: path.split('/').pop()?.replace(/\.md$/, ''),
          raw: `---\ntitle: ${title}\nlayout: article\n---\n\nhi\n`,
        },
      ],
      assets: [],
      options: { collectionName, useWorkflow: true, status: 'pending_publish' },
    });

    const ravi = jar();
    await ravi.post('/auth/login', { username: 'ravi', password: 'a long enough password' });
    const mia = jar();
    await mia.post('/auth/register', { username: 'mia', password: 'another long password' });
    const asha = jar();
    await asha.post('/auth/login', { username: 'asha', password: 'correct horse battery' });

    // Ravi writes and publishes into his own folder.
    const saved = await decap(
      ravi,
      'persistEntry',
      entry('content/users/ravi/notes.md', 'Ravi notes', 'my-pages'),
    );
    assert.equal(saved.status, 200, await saved.clone().text());
    const pub = await decap(ravi, 'publishUnpublishedEntry', {
      collection: 'my-pages',
      slug: 'notes',
    });
    assert.equal(pub.status, 200, await pub.clone().text());

    // He sees it as his own page; nobody else does, and the public index never lists it.
    const mine = (await (await ravi.call('/content/me/pages')).json()) as {
      pages: { slug: string }[];
    };
    assert.deepEqual(
      mine.pages.map((p) => p.slug),
      ['notes'],
    );
    assert.equal((await ravi.call('/content/me/pages/notes')).status, 200);
    assert.equal((await mia.call('/content/me/pages/notes')).status, 404);
    assert.equal((await fetch(`${base}/content/me/pages`)).status, 401);
    // Anyone with the link can read it (no session, or another person's), but not change it.
    assert.equal((await fetch(`${base}/content/users/ravi/notes`)).status, 200);
    assert.equal((await mia.call('/content/users/ravi/notes')).status, 200);
    assert.equal((await fetch(`${base}/content/users/ravi/nope`)).status, 404);
    const index = (await (await fetch(`${base}/content/pages`)).json()) as { pages: unknown[] };
    assert.deepEqual(index.pages, []);

    // Mia cannot write into Ravi's folder or the guest folder; Asha (admin) can write the guest folder.
    const intoRavi = await decap(mia, 'persistEntry', entry('content/users/ravi/hijack.md', 'x'));
    assert.equal(intoRavi.status, 403);
    const intoGuest = await decap(
      mia,
      'persistEntry',
      entry('content/pages/welcome.md', 'Welcome'),
    );
    assert.equal(intoGuest.status, 403);
    const asAdmin = await decap(asha, 'persistEntry', entry('content/pages/welcome.md', 'Welcome'));
    assert.equal(asAdmin.status, 200, await asAdmin.clone().text());
  });
});

describe('guest sessions', () => {
  it('lets a guest add a guest page, but not change one, nor touch anyone else', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'looma-guest-test-'));
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      AUTH_MODE: 'jwt',
      CORS_ALLOWED_ORIGINS: ORIGIN,
      JWT_SECRET: SECRET,
      LOOMA_USERS: JSON.stringify([
        { username: 'asha', passwordHash: await hashPassword('correct horse battery') },
      ]),
      PAGES_GIT_DIR: path.join(dir, 'pages.git'),
      PAGES_BASE_BRANCH: 'main',
      LOG_LEVEL: 'silent',
    });
    const server = createApp(createContainer({ config, logger: pino({ level: 'silent' }) })).listen(
      0,
    );
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/looma-service`;
    try {
      const session = async () => {
        const cookies = new Map<string, string>();
        const call = async (url: string, body?: unknown) => {
          const res = await fetch(`${base}${url}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
              origin: ORIGIN,
              'content-type': 'application/json',
              cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          for (const line of res.headers.getSetCookie()) {
            const [pair = ''] = line.split(';');
            const eq = pair.indexOf('=');
            cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
          }
          return res;
        };
        await call('/auth/guest', {});
        return call;
      };
      const save = (collection: string, path: string, title: string) => ({
        action: 'persistEntry',
        params: {
          dataFiles: [
            {
              path,
              slug: path.split('/').pop()?.replace(/\.md$/, ''),
              raw: `---\ntitle: ${title}\nlayout: article\n---\n\nhi\n`,
            },
          ],
          assets: [],
          options: { collectionName: collection, useWorkflow: true, status: 'pending_publish' },
        },
      });

      const guest = await session();
      const me = (await (await guest('/admin/me')).json()) as { username: string; guest: boolean };
      assert.equal(me.guest, true);
      assert.match(me.username, /^guest-[0-9a-f]{12}$/);

      const made = await guest('/admin/decap', save('pages', 'content/pages/from-guest.md', 'Hi'));
      assert.equal(made.status, 200, await made.clone().text());
      const published = await guest('/admin/decap', {
        action: 'publishUnpublishedEntry',
        params: { collection: 'pages', slug: 'from-guest' },
      });
      assert.equal(published.status, 200, await published.clone().text());
      const live = (await (await fetch(`${base}/content/pages`)).json()) as {
        pages: { slug: string }[];
      };
      assert.deepEqual(
        live.pages.map((p) => p.slug),
        ['from-guest'],
      );

      // Not allowed: changing a live page, or writing into someone's folder, or another guest's draft.
      assert.equal(
        (await guest('/admin/decap', save('pages', 'content/pages/from-guest.md', 'Edited')))
          .status,
        403,
      );
      assert.equal(
        (await guest('/admin/decap', save('my-pages', 'content/users/asha/x.md', 'x'))).status,
        403,
      );
      const other = await session();
      await guest('/admin/decap', save('pages', 'content/pages/draft-one.md', 'Draft'));
      const seen = await other('/admin/decap', { action: 'unpublishedEntries', params: {} });
      assert.deepEqual(await seen.json(), []);
      assert.equal(
        (await other('/auth/register', { username: 'guest-abc', password: 'long enough password' }))
          .status,
        409,
      );
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AUTH_MODE=jwt configuration', () => {
  it('needs a secret and someone who can sign in', () => {
    assert.throws(() =>
      loadConfig({ ...process.env, NODE_ENV: 'test', AUTH_MODE: 'jwt', LOG_LEVEL: 'silent' }),
    );
  });
});
