import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nameFromEmail } from '../src/middlewares/authenticate';

describe('nameFromEmail', () => {
  it('makes a display name from the address', () => {
    assert.equal(nameFromEmail('bhupendra.gehlot@example.test'), 'Bhupendra Gehlot');
    assert.equal(nameFromEmail('a_b-c@x.io'), 'A B C');
  });
});
