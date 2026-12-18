import { createHash, timingSafeEqual } from 'node:crypto';

import { Router } from 'express';
import { z } from 'zod';

import { ForbiddenError } from '../common/errors/domain-errors';
import { validateBody } from '../middlewares/validate';
import type { PagesService } from '../services/pages.service';
import { isValidKey } from '../services/pages-git.store';

const bodySchema = z.object({
  slugs: z.array(z.string().refine(isValidKey)).min(1).max(50),
});

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * `POST /internal/pages/published` — the page-live workflow in the content repository calls
 * this once a merge to the live branch has finished. Not behind the editor sign-in: it
 * is called from the CI runner, so it is guarded by a shared secret and should not be
 * routed publicly.
 */
export function internalRouter(pages: PagesService, secret: string): Router {
  const router = Router();
  router.post('/pages/published', validateBody(bodySchema), async (req, res) => {
    const given = req.header('x-looma-callback-secret') ?? '';
    if (!timingSafeEqual(digest(given), digest(secret))) throw new ForbiddenError('Not allowed.');
    const { slugs } = req.body as z.infer<typeof bodySchema>;
    await pages.markLive(slugs);
    res.json({ ok: true, slugs });
  });
  return router;
}
