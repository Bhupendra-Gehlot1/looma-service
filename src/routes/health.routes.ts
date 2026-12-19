import { Router } from 'express';

/**
 * Health endpoint. The service keeps no database, so being able to answer is
 * the whole check.
 */
export function healthRouter(): Router {
  const router = Router();
  router.get('/', (_req, res) => {
    res.json({ status: 'ok' });
  });
  return router;
}
