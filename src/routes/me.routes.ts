import { Router } from 'express';

import { requireUser } from '../common/request-context';

/** `GET /admin/me`: who is signed in. A 401 means sign in again (or refresh). */
export function meRouter(): Router {
  const router = Router();
  router.get('/', (req, res) => {
    const { username, name, admin, guest } = requireUser(req);
    res.json({ username, name, admin, guest: Boolean(guest) });
  });
  return router;
}
