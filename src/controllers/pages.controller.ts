import type { Request } from 'express';

import { pathParam } from '../common/params';
import { RequestValidationError } from '../middlewares/validate';
import { pageSlugSchema } from '../models/pages.dto';
import type { Page } from '../services/pages-git.store';
import type { PagesService } from '../services/pages.service';

export interface PagesController {
  /** The published page named in the URL (404 if there is none). */
  readPublished: (req: Request) => Promise<Page>;
}

export function pagesController(service: PagesService): PagesController {
  return {
    readPublished: async (req) => {
      const parsed = pageSlugSchema.safeParse(pathParam(req, 'slug'));
      if (!parsed.success) {
        throw new RequestValidationError([{ path: 'slug', message: 'is not a valid page name' }]);
      }
      return service.getPublished(parsed.data);
    },
  };
}
