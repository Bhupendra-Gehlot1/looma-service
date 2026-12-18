import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A minimal HS256 JSON Web Token, signed and checked with node:crypto.
 *
 * Hand-written for the same reason as the preview tokens: one algorithm, one
 * secret, one issuer, so there is nothing to configure wrongly. What makes a
 * hand-written JWT go wrong is accepting more than you issue, so verify() is
 * strict: the header must be exactly {alg: HS256, typ: JWT} (no `none`, no
 * algorithm switching), the signature is compared in constant time, and the
 * expiry, issuer and audience are all required.
 */

export interface JwtClaims {
  /** The user's id. */
  sub: string;
  iss: string;
  aud: string;
  /** Issued at / expiry, epoch seconds. */
  iat: number;
  exp: number;
}

const HEADER = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
/** A session token is a few hundred bytes; anything this big is not one. */
const MAX_TOKEN_LENGTH = 4096;

export function signJwt(claims: JwtClaims, secret: string): string {
  const payload = base64url(JSON.stringify(claims));
  return `${HEADER}.${payload}.${sign(`${HEADER}.${payload}`, secret)}`;
}

/** The claims, or null when the token is malformed, forged, expired or for someone else. */
export function verifyJwt(
  token: string,
  secret: string,
  expected: { iss: string; aud: string },
  nowSeconds: number = Math.floor(Date.now() / 1000),
): JwtClaims | null {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];

  // The header is compared as text against the one we issue: any other
  // algorithm, including "none", is a different string.
  if (header !== HEADER) return null;

  const wanted = Buffer.from(sign(`${header}.${payload}`, secret));
  const given = Buffer.from(signature);
  if (wanted.length !== given.length || !timingSafeEqual(wanted, given)) return null;

  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof claims !== 'object' || claims === null) return null;

  const { sub, iss, aud, iat, exp } = claims as Record<string, unknown>;
  if (typeof sub !== 'string' || sub.length === 0) return null;
  if (iss !== expected.iss || aud !== expected.aud) return null;
  if (typeof iat !== 'number' || typeof exp !== 'number') return null;
  if (exp <= nowSeconds) return null;

  return { sub, iss, aud, iat, exp };
}

function sign(input: string, secret: string): string {
  return createHmac('sha256', secret).update(input).digest('base64url');
}

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}
