import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';

import pino from 'pino';

import { createApp } from '../src/app';
import { loadConfig } from '../src/configs';
import { createContainer } from '../src/container';

describe('GET /admin/me (AUTH_MODE=local)', () => {
  let base = '';
  let close = () => {};

  before(async () => {
    const config = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      AUTH_MODE: 'local',
      LOG_LEVEL: 'silent',
    });
    const server = createApp(createContainer({ config, logger: pino({ level: 'silent' }) })).listen(
      0,
    );
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/looma-service`;
    close = () => server.close();
  });

  after(() => close());

  it('answers as the configured local editor', async () => {
    const res = await fetch(`${base}/admin/me`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      username: 'local-editor',
      name: 'Local Editor',
      admin: true,
      guest: false,
    });
  });

  it('has no access-management API', async () => {
    const res = await fetch(`${base}/admin/access/users`);
    assert.equal(res.status, 404);
  });
});
