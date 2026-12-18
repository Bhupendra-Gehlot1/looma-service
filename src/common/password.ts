import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Password hashing for AUTH_MODE=jwt.
 *
 * scrypt from node:crypto: memory-hard, no native module, no new dependency.
 * The stored form carries its own cost parameters and salt,
 *
 *   scrypt$<N>$<r>$<p>$<salt, base64>$<hash, base64>
 *
 * so the cost can be raised later without a migration: new hashes use the new
 * numbers, old ones keep verifying with the numbers they were made with.
 *
 * The password is hashed here, on the server, over TLS. Hashing it again in the
 * browser would only turn the hash into the password.
 */

const COST = { N: 2 ** 15, r: 8, p: 1 } as const;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

/** Long enough to resist guessing; a ceiling keeps one request from being expensive. */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/** What a stored hash may ask of the verifier, so a tampered row cannot make it allocate gigabytes. */
const MAX_N = 2 ** 20;
const MAX_R = 16;
const MAX_P = 4;

function derive(
  password: string,
  salt: Buffer,
  N: number,
  r: number,
  p: number,
  keyLength: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      // NFKC, so the same password typed on two keyboards (composed or
      // decomposed accents, full-width digits) is the same password.
      password.normalize('NFKC'),
      salt,
      keyLength,
      // scrypt needs 128·N·r bytes; Node's default ceiling is exactly that for
      // our N, so give it room.
      { N, r, p, maxmem: 256 * N * r },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, COST.N, COST.r, COST.p, KEY_LENGTH);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join(
    '$',
  );
}

/** True only for the right password. A malformed or unknown-format hash is a plain `false`. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  const validCost =
    Number.isInteger(N) &&
    N >= 2 ** 10 &&
    N <= MAX_N &&
    (N & (N - 1)) === 0 &&
    Number.isInteger(R) &&
    R >= 1 &&
    R <= MAX_R &&
    Number.isInteger(P) &&
    P >= 1 &&
    P <= MAX_P;
  if (!validCost) return false;

  const salt = Buffer.from(saltB64, 'base64');
  const expected = Buffer.from(hashB64, 'base64');
  if (salt.length === 0 || expected.length === 0) return false;

  const actual = await derive(password, salt, N, R, P, expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Spends the same time a real check would, for a sign-in that has no password
 * to check (unknown email, or a person with no password yet). Without it the
 * response time tells an attacker which emails exist.
 */
const DECOY = hashPassword(randomBytes(16).toString('hex'));
export async function spendPasswordCheck(password: string): Promise<void> {
  await verifyPassword(password, await DECOY);
}

/**
 * Registered people's passwords are keyed with a server secret (the pepper) before they are
 * hashed: HMAC-SHA-256(pepper, password). The account files live in GitHub, so a copy of the
 * repository alone cannot be used to guess passwords offline.
 */
export function peppered(password: string, pepper: string): string {
  return createHmac('sha256', pepper).update(password.normalize('NFKC')).digest('hex');
}
