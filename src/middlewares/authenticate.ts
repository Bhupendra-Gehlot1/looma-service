import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Logger } from 'pino';

import type { CurrentUser } from '../common/request-context';
import { ForbiddenError, UnauthorizedError } from '../common/errors/domain-errors';
import { readCookie } from '../common/cookies';
import type { AppConfig } from '../configs';
import { ACCESS_COOKIE } from '../routes/auth.routes';
import type { AuthService } from '../services/auth.service';

/**
 * Resolves the editor making a Management API request.
 *
 * `AUTH_MODE=jwt` (default): Looma signs people in itself. The editor is whoever the
 * access cookie (a short-lived JWT this service issued) says. Nothing is trusted from a
 * header an outsider could set, and no gateway is involved.
 *
 * `AUTH_MODE=local` replaces all of this with one configured editor, for local
 * development only. The env validator refuses it when NODE_ENV=production.
 *
 * Nothing is stored: GitHub records who did what (the pull request and its commits
 * carry the name and email).
 */

export interface AuthenticateDeps {
  config: AppConfig;
  logger: Logger;
  /** Required when AUTH_MODE=jwt. */
  auth?: AuthService;
}

export function createAuthenticateMiddleware(deps: AuthenticateDeps): RequestHandler {
  return deps.config.AUTH_MODE === 'local' ? localEditor(deps) : accessCookie(deps);
}

/** AUTH_MODE=jwt: the person is whoever the access cookie this service issued says. */
function accessCookie({ auth, logger }: AuthenticateDeps): RequestHandler {
  if (!auth) throw new Error('AUTH_MODE=jwt needs the auth service');

  return (req: Request, _res: Response, next: NextFunction): void => {
    const token = readCookie(req, ACCESS_COOKIE);
    const user = token ? auth.authenticate(token) : null;
    if (!user) {
      logger.debug({ path: req.baseUrl + req.path }, 'Refused a request without a valid session');
      next(
        new UnauthorizedError(token ? 'Your session has ended.' : 'Sign in to Looma to continue'),
      );
      return;
    }
    req.user = user;
    next();
  };
}

/** Local development: every request is the configured editor, an admin. */
function localEditor({ config }: AuthenticateDeps): RequestHandler {
  const email = config.LOCAL_EDITOR_EMAIL.toLowerCase();
  const username =
    (email.split('@')[0] ?? 'local').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'local';
  const editor: CurrentUser = {
    id: username,
    username,
    email,
    name: nameFromEmail(email),
    admin: true,
  };
  return (req: Request, _res: Response, next: NextFunction): void => {
    req.user = editor;
    next();
  };
}

/**
 * Cookies are sent by the browser on its own, so a state-changing request from another site
 * must be refused: when an Origin header is present it has to be an allowed origin.
 */
export function sameOriginGuard(allowed: (origin: string) => boolean): RequestHandler {
  return (req, _res, next) => {
    const origin = req.headers.origin;
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS' &&
      origin &&
      !allowed(origin)
    ) {
      next(new ForbiddenError('Request from an unknown site'));
      return;
    }
    next();
  };
}

/** "bhupendra.gehlot@example.test" → "Bhupendra Gehlot". */
export function nameFromEmail(email: string): string {
  const local = email.split('@')[0] ?? email;
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
