import assert from 'node:assert/strict';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';

import { GithubApp, normalisePem } from '../src/services/github-app';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const reply = (token: string, expiresAt: number) =>
  Promise.resolve(
    new Response(JSON.stringify({ token, expires_at: new Date(expiresAt).toISOString() }), {
      status: 201,
    }),
  );

describe('GitHub App sign-in', () => {
  it('signs a JWT GitHub can verify, naming the App and expiring within 10 minutes', () => {
    const now = 1_800_000_000_000;
    const app = new GithubApp({ appId: '12345', installationId: '9', privateKey, now: () => now });
    const [head, body, signature] = app.jwt().split('.') as [string, string, string];
    assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url').toString()), {
      alg: 'RS256',
      typ: 'JWT',
    });
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
      iss: string;
      iat: number;
      exp: number;
    };
    assert.equal(claims.iss, '12345');
    assert.ok(claims.exp - claims.iat <= 600 + 60, 'GitHub accepts at most 10 minutes');
    assert.ok(
      createVerify('RSA-SHA256')
        .update(`${head}.${body}`)
        .verify(createPublicKey(publicKey), Buffer.from(signature, 'base64url')),
    );
  });

  it('asks GitHub for an installation token once, shares it between callers, and renews it before it expires', async () => {
    let now = 1_800_000_000_000;
    const calls: { url: string; auth: string }[] = [];
    let n = 0;
    const fetchFn = ((url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).authorization ?? '' });
      return reply(`token-${++n}`, now + 60 * 60_000);
    }) as unknown as typeof fetch;
    const app = new GithubApp({
      appId: '1',
      installationId: '77',
      privateKey,
      fetchFn,
      now: () => now,
    });

    const [a, b] = await Promise.all([app.token(), app.token()]);
    assert.equal(a, 'token-1');
    assert.equal(b, 'token-1');
    assert.equal(calls.length, 1, 'concurrent callers share one request');
    assert.equal(calls[0]?.url, 'https://api.github.com/app/installations/77/access_tokens');
    assert.match(calls[0]?.auth ?? '', /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);

    now += 30 * 60_000;
    assert.equal(await app.token(), 'token-1', 'still good half an hour later');
    now += 26 * 60_000; // 4 minutes left: renewed early
    assert.equal(await app.token(), 'token-2');
    assert.equal(calls.length, 2);
  });

  it('reports a failed sign-in without leaking anything and tries again next time', async () => {
    let ok = false;
    const fetchFn = (() =>
      ok
        ? reply('good', Date.now() + 3_600_000)
        : Promise.resolve(new Response('{}', { status: 401 }))) as unknown as typeof fetch;
    const app = new GithubApp({ appId: '1', installationId: '2', privateKey, fetchFn });
    await assert.rejects(app.token(), /sign-in failed: 401/);
    ok = true;
    assert.equal(await app.token(), 'good');
  });

  it('accepts the key as PEM, with escaped newlines, or base64, and refuses a bad key at start-up', () => {
    const flat = privateKey.trim().replace(/\n/g, '\\n');
    const b64 = Buffer.from(privateKey).toString('base64');
    const spaces = privateKey.trim().replace(/\n/g, ' ');
    const pkcs8 = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    assert.ok(
      new GithubApp({
        appId: '1',
        installationId: '2',
        privateKey: pkcs8.trim().replace(/\n/g, ' '),
      }).jwt(),
      'a PKCS#8 key with its line breaks turned into spaces',
    );
    for (const form of [privateKey, flat, spaces, b64]) {
      assert.equal(normalisePem(form), privateKey.trim() + '\n');
      assert.ok(new GithubApp({ appId: '1', installationId: '2', privateKey: form }).jwt());
    }
    assert.throws(
      () => new GithubApp({ appId: '1', installationId: '2', privateKey: 'nope' }),
      /not a readable private key/,
    );
  });
});
