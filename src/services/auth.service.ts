import { randomBytes } from 'node:crypto';

import type { Logger } from 'pino';

import {
  ConflictError,
  InvalidCredentialsError,
  TooManyAttemptsError,
  UnauthorizedError,
} from '../common/errors/domain-errors';
import { signJwt, verifyJwt } from '../common/jwt';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  spendPasswordCheck,
  verifyPassword,
} from '../common/password';
import type { CurrentUser } from '../common/request-context';
import { TtlCache } from '../common/ttl-cache';
import type { AppConfig } from '../configs';
import { isValidSlug } from './pages-git.store';
import type { AccountsService } from './accounts.service';

const ISSUER = 'looma-service';
/** A guest session's username: `guest-<12 hex>`. Registering a name that starts so is refused. */
const GUEST_PREFIX = 'guest-';
const MAX_GUEST_SESSIONS_PER_ADDRESS = 30;
/** Different audiences, so a refresh token can never be used as an access token or the reverse. */
const ACCESS_AUDIENCE = 'looma-access';
const REFRESH_AUDIENCE = 'looma-refresh';

/**
 * Usernames become the first segment of a URL on the site (`/<username>/pages`), so names the
 * site or the service already uses cannot be registered.
 */
const RESERVED_USERNAMES = new Set([
  'login',
  'logout',
  'register',
  'guest',
  'p',
  'u',
  'pages',
  'page',
  'decap',
  'admin',
  'auth',
  'api',
  'assets',
  'static',
  'content',
  'internal',
  'health',
  'me',
  'looma',
  'accounts',
  'users',
  'settings',
  'help',
  'about',
  'new',
  'write',
  'null',
  'undefined',
]);

/** Wrong passwords are counted per username and per address; in this process only: a brake, not a vault door. */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_USER = 8;
const MAX_FAILURES_PER_ADDRESS = 40;
const MAX_REGISTRATIONS_PER_ADDRESS = 10;
const MAX_TRACKED_KEYS = 10_000;

export interface Tokens {
  access: string;
  refresh: string;
}

export interface Session extends Tokens {
  user: CurrentUser;
}

/**
 * Sessions are JWTs and nothing else: a short-lived access token and a long-lived
 * refresh token, both sent as HttpOnly cookies by the routes. Nothing is stored on the
 * server; the refresh token is rotated every time it is used.
 *
 * Who exists: the admins in LOOMA_USERS (config), and everyone who registered (an
 * account file in GitHub). Admins may also edit the guest pages; everyone edits their
 * own folder. The access token carries only the username, so removing an account takes
 * effect the next time its refresh token is used.
 */
export class AuthService {
  private readonly failures = new TtlCache<number>(FAILURE_WINDOW_MS, MAX_TRACKED_KEYS);
  private readonly registrations = new TtlCache<number>(FAILURE_WINDOW_MS, MAX_TRACKED_KEYS);
  private readonly admins: Map<string, { user: CurrentUser; passwordHash: string }>;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly accounts?: AccountsService,
  ) {
    this.admins = new Map(
      config.LOOMA_USERS.map((u) => [
        u.username,
        { user: userOf(u.username, u.name ?? null, true), passwordHash: u.passwordHash },
      ]),
    );
  }

  get registrationOpen(): boolean {
    return Boolean(this.accounts);
  }

  async register(username: string, password: string, address: string | null): Promise<Session> {
    if (!this.accounts)
      throw new ConflictError('Registration is not available. Continue as guest.');
    if (!isValidSlug(username)) {
      throw new ConflictError('Usernames use lower-case letters, digits and single dashes.');
    }
    if (RESERVED_USERNAMES.has(username) || username.startsWith(GUEST_PREFIX))
      throw new ConflictError('That username is reserved. Pick another one.');
    if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      throw new ConflictError(
        `Passwords must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
      );
    }
    if (address) {
      const key = `reg:${address}`;
      const count = (this.registrations.get(key) ?? 0) + 1;
      if (count > MAX_REGISTRATIONS_PER_ADDRESS) throw new TooManyAttemptsError();
      this.registrations.set(key, count);
    }
    if (this.admins.has(username))
      throw new ConflictError('That username is taken. Pick another one.');
    const account = await this.accounts.create(username, password);
    const user = userOf(account.username, null, false);
    this.logger.info({ username }, 'Registered');
    return { ...this.issue(user.username), user };
  }

  /** A guest session: no account and no password, for adding guest pages. Limited per address. */
  guest(address: string | null): Session {
    if (address) {
      const key = `guest:${address}`;
      const count = (this.registrations.get(key) ?? 0) + 1;
      if (count > MAX_GUEST_SESSIONS_PER_ADDRESS) throw new TooManyAttemptsError();
      this.registrations.set(key, count);
    }
    const user = guestOf(`${GUEST_PREFIX}${randomBytes(6).toString('hex')}`);
    return { ...this.issue(user.username), user };
  }

  async login(username: string, password: string, address: string | null): Promise<Session> {
    const userKey = `user:${username}`;
    const addressKey = address ? `ip:${address}` : null;
    this.assertNotLockedOut(userKey, addressKey);

    const user = await this.check(username, password);
    if (!user) {
      this.recordFailure(userKey, addressKey);
      throw new InvalidCredentialsError();
    }
    this.failures.delete(userKey);
    this.logger.info({ username }, 'Signed in');
    return { ...this.issue(user.username), user };
  }

  /** Trades a valid refresh token for a fresh pair, if the person still exists. */
  async refresh(token: string | undefined): Promise<Session> {
    const claims = token ? this.verify(token, REFRESH_AUDIENCE) : null;
    if (!claims) throw new UnauthorizedError('Your session has ended. Sign in again.');
    if (claims.sub.startsWith(GUEST_PREFIX)) {
      const user = guestOf(claims.sub);
      return { ...this.issue(user.username), user };
    }
    const user = await this.lookup(claims.sub);
    if (!user) throw new UnauthorizedError('Your session has ended. Sign in again.');
    return { ...this.issue(user.username), user };
  }

  /** The person an access token stands for, or null (expired, forged, wrong kind of token). */
  authenticate(token: string): CurrentUser | null {
    const claims = this.verify(token, ACCESS_AUDIENCE);
    if (!claims) return null;
    if (claims.sub.startsWith(GUEST_PREFIX)) return guestOf(claims.sub);
    const admin = this.admins.get(claims.sub);
    return admin ? admin.user : userOf(claims.sub, null, false);
  }

  private async check(username: string, password: string): Promise<CurrentUser | null> {
    const admin = this.admins.get(username);
    if (admin) {
      return (await verifyPassword(password, admin.passwordHash)) ? admin.user : null;
    }
    if (!this.accounts) {
      await spendPasswordCheck(password);
      return null;
    }
    const account = await this.accounts.verify(username, password);
    return account ? userOf(account.username, null, false) : null;
  }

  private async lookup(username: string): Promise<CurrentUser | null> {
    const admin = this.admins.get(username);
    if (admin) return admin.user;
    const account = (await this.accounts?.find(username)) ?? null;
    return account ? userOf(account.username, null, false) : null;
  }

  private verify(token: string, aud: string): { sub: string } | null {
    const secret = this.config.JWT_SECRET;
    return secret ? verifyJwt(token, secret, { iss: ISSUER, aud }) : null;
  }

  private issue(username: string): Tokens {
    const secret = this.config.JWT_SECRET;
    if (!secret) throw new Error('JWT_SECRET is not set but a token was requested');
    const iat = Math.floor(Date.now() / 1000);
    return {
      access: signJwt(
        {
          sub: username,
          iss: ISSUER,
          aud: ACCESS_AUDIENCE,
          iat,
          exp: iat + this.config.JWT_ACCESS_TTL_SECONDS,
        },
        secret,
      ),
      refresh: signJwt(
        {
          sub: username,
          iss: ISSUER,
          aud: REFRESH_AUDIENCE,
          iat,
          exp: iat + this.config.JWT_REFRESH_TTL_SECONDS,
        },
        secret,
      ),
    };
  }

  private assertNotLockedOut(userKey: string, addressKey: string | null): void {
    if (
      (this.failures.get(userKey) ?? 0) >= MAX_FAILURES_PER_USER ||
      (addressKey && (this.failures.get(addressKey) ?? 0) >= MAX_FAILURES_PER_ADDRESS)
    ) {
      throw new TooManyAttemptsError();
    }
  }

  private recordFailure(userKey: string, addressKey: string | null): void {
    for (const key of addressKey ? [userKey, addressKey] : [userKey]) {
      this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
    }
  }
}

function guestOf(username: string): CurrentUser {
  return { ...userOf(username, 'Guest', false), guest: true };
}

/** Registered people have no email: commits use a placeholder address on a reserved domain. */
export function userOf(username: string, name: string | null, admin: boolean): CurrentUser {
  return {
    id: username,
    username,
    email: `${username}@users.looma.invalid`,
    name: name ?? username,
    admin,
  };
}
