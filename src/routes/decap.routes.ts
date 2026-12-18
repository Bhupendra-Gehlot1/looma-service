import { Router } from 'express';
import { z } from 'zod';

import { requireUser } from '../common/request-context';
import { validateBody } from '../middlewares/validate';
import type { DecapService } from '../services/decap.service';

const bodySchema = z.object({
  action: z.string().min(1).max(64),
  // Decap also repeats `branch` at the top level and inside params; the base branch is
  // the service's setting, so both are ignored.
  params: z.record(z.string(), z.unknown()).default({}),
});

/**
 * `POST /admin/decap` — the one endpoint Decap CMS's `proxy` backend talks to.
 * Behind the authenticate middleware, so the editor is whoever the Bearer token says.
 */
export function decapRouter(service: DecapService): Router {
  const router = Router();
  router.post('/', validateBody(bodySchema), async (req, res) => {
    const { action, params } = req.body as z.infer<typeof bodySchema>;
    res.json(await service.handle(action, params, requireUser(req)));
  });
  return router;
}
