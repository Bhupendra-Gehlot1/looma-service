import type { Request } from 'express';

/** The authenticated editor, from the Bearer token (nothing is stored). */
export interface CurrentUser {
  /** The username: also the name of the folder this person's own pages live in. */
  id: string;
  username: string;
  /** Used as the author of their commits. People who register have no real email. */
  email: string;
  name: string | null;
  /** Admins (the LOOMA_USERS list) may also edit the guest pages. */
  admin: boolean;
  /** A guest session: no account, may only create guest pages (never change one that exists). */
  guest?: boolean;
}

/**
 * Express request augmentation.
 *
 * Declared on the Express namespace rather than passed around, so `req.user` is
 * typed everywhere without each handler taking an extra parameter. `user` is
 * optional because Delivery API routes have no authenticated caller — see
 * requireUser() for the read that turns that into a hard error.
 */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: CurrentUser;
    }
  }
}

/**
 * Reads the current editor, throwing if nothing populated it.
 *
 * Populated by `createAuthenticateMiddleware` (middlewares/authenticate.ts).
 * Reaching here with no user means a route needing one was mounted without
 * that middleware, which is a wiring bug worth failing loudly on rather than
 * silently attributing the write to nobody.
 */
export function requireUser(req: Request): CurrentUser {
  if (!req.user) {
    throw new Error(
      `Route ${req.method} ${req.originalUrl} read req.user but no authenticate middleware ran`,
    );
  }
  return req.user;
}
