import { Router, type Response } from 'express';
import { z } from 'zod';

import { clearCookie, readCookie, setCookie, type CookieSettings } from '../common/cookies';
import { validateBody } from '../middlewares/validate';
import type { AuthService, Session } from '../services/auth.service';

export const ACCESS_COOKIE = 'looma_at';
export const REFRESH_COOKIE = 'looma_rt';

const username = z.string().trim().toLowerCase().min(2).max(80);
const loginSchema = z.object({ username, password: z.string().min(1).max(128) });
const registerSchema = z.object({
  username,
  password: z.string().min(1).max(128),
});

export interface CookieConfig extends CookieSettings {
  accessTtl: number;
  refreshTtl: number;
  /** URL path the service is mounted at, e.g. /looma-service. */
  base: string;
}

/**
 * `/auth/*`: register, login, refresh, logout. Tokens travel only as HttpOnly cookies:
 * the access cookie goes to the whole service, the refresh cookie only to /auth.
 */
export function authRouter(service: AuthService, cookies: CookieConfig): Router {
  const router = Router();
  const accessPath = cookies.base;
  const refreshPath = `${cookies.base}/auth`;

  const send = (res: Response, session: Session) => {
    setCookie(res, ACCESS_COOKIE, session.access, {
      ...cookies,
      path: accessPath,
      maxAgeSeconds: cookies.accessTtl,
    });
    setCookie(res, REFRESH_COOKIE, session.refresh, {
      ...cookies,
      path: refreshPath,
      maxAgeSeconds: cookies.refreshTtl,
    });
    res.set('Cache-Control', 'no-store');
    const { username, name, admin, guest } = session.user;
    res.json({ user: { username, name, admin, guest: Boolean(guest) } });
  };

  router.get('/options', (_req, res) => {
    res.json({ registration: service.registrationOpen });
  });

  // Anonymous: no account, a guest session that can only add guest pages.
  router.post('/guest', (req, res) => {
    send(res, service.guest(req.ip ?? null));
  });

  router.post('/register', validateBody(registerSchema), async (req, res) => {
    const body = req.body as z.infer<typeof registerSchema>;
    send(res, await service.register(body.username, body.password, req.ip ?? null));
  });

  router.post('/login', validateBody(loginSchema), async (req, res) => {
    const body = req.body as z.infer<typeof loginSchema>;
    send(res, await service.login(body.username, body.password, req.ip ?? null));
  });

  router.post('/refresh', async (req, res) => {
    send(res, await service.refresh(readCookie(req, REFRESH_COOKIE)));
  });

  router.post('/logout', (_req, res) => {
    clearCookie(res, ACCESS_COOKIE, { ...cookies, path: accessPath });
    clearCookie(res, REFRESH_COOKIE, { ...cookies, path: refreshPath });
    res.set('Cache-Control', 'no-store');
    res.status(204).end();
  });

  return router;
}
