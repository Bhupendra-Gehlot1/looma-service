import { Router } from 'express';

import { pathParam } from '../common/params';
import { requireUser } from '../common/request-context';
import { RequestValidationError } from '../middlewares/validate';
import { pageSlugSchema } from '../models/pages.dto';
import { pagesController } from '../controllers/pages.controller';
import type { PagesService } from '../services/pages.service';

/**
 * Published pages through the same Delivery API shape and path convention the
 * public site already uses: `GET /content/pages/{slug}` returns
 * `{ uid, contentType: 'pages', locale, publishedAt, data: { title, body, …front matter } }`.
 * Read-only and unauthenticated; only what is on the live branch, never a change that is
 * still waiting. Editing goes through Decap (`/admin/decap`).
 */
export function publicPagesRouter(service: PagesService, cacheMaxAgeSeconds: number): Router {
  const controller = pagesController(service);
  const router = Router();
  // The public index: what is live, newest names first by slug.
  router.get('/', async (_req, res) => {
    const pages = await service.listPublished();
    res.setHeader('Cache-Control', `public, max-age=${cacheMaxAgeSeconds}`);
    res.json({ pages: pages.map(({ slug, title }) => ({ slug, title })) });
  });
  router.get('/:slug', async (req, res) => {
    const page = await controller.readPublished(req);
    res.setHeader(
      'Cache-Control',
      `public, max-age=${cacheMaxAgeSeconds}, stale-while-revalidate=${cacheMaxAgeSeconds * 10}`,
    );
    res.json({
      uid: page.slug,
      contentType: 'pages',
      locale: 'en',
      publishedAt: null,
      // Front matter beyond the title (a list of people, a layout name…) comes through
      // as fields of their own, so a page can be more than one block of text.
      data: { ...page.fields, title: page.title, body: page.body },
      updatedBy: page.updatedBy ?? null,
      updatedAt: page.updatedAt ?? null,
    });
  });
  return router;
}

/**
 * `GET /content/me/pages[/:slug]`: the signed-in person's own published pages. Needs a session;
 * the folder is the username from it, never from the URL, so nobody can read another person's.
 */
export function ownPagesRouter(service: PagesService): Router {
  const router = Router();
  router.get('/', async (req, res) => {
    const { username } = requireUser(req);
    const pages = await service.listOwn(username);
    res.set('Cache-Control', 'private, no-store');
    res.json({
      pages: pages.map(({ slug, title }) => ({ slug: slug.slice(username.length + 1), title })),
    });
  });
  router.get('/:slug', async (req, res) => {
    const { username } = requireUser(req);
    const slug = pathParam(req, 'slug');
    if (!pageSlugSchema.safeParse(slug).success) {
      throw new RequestValidationError([{ path: 'slug', message: 'is not a valid page name' }]);
    }
    const page = await service.getPublished(`${username}/${slug}`);
    res.set('Cache-Control', 'private, no-store');
    res.json({
      uid: slug,
      contentType: 'pages',
      locale: 'en',
      publishedAt: null,
      data: { ...page.fields, title: page.title, body: page.body },
      updatedBy: page.updatedBy ?? null,
      updatedAt: page.updatedAt ?? null,
    });
  });
  return router;
}

/**
 * `GET /content/users/:username/:slug`: a person's published page, for anyone with the link
 * (a guest, or someone signed in as somebody else). Read-only: changing it needs that person's
 * session. There is no public index of a person's pages, only the link they share.
 */
export function userPagesRouter(service: PagesService, cacheMaxAgeSeconds: number): Router {
  const router = Router();
  router.get('/:username/:slug', async (req, res) => {
    const username = pathParam(req, 'username');
    const slug = pathParam(req, 'slug');
    for (const [name, value] of [
      ['username', username],
      ['slug', slug],
    ] as const) {
      if (!pageSlugSchema.safeParse(value).success) {
        throw new RequestValidationError([{ path: name, message: 'is not valid' }]);
      }
    }
    const page = await service.getPublished(`${username}/${slug}`);
    res.setHeader('Cache-Control', `public, max-age=${cacheMaxAgeSeconds}`);
    res.json({
      uid: slug,
      contentType: 'pages',
      locale: 'en',
      publishedAt: null,
      data: { ...page.fields, title: page.title, body: page.body },
      updatedBy: page.updatedBy ?? null,
      updatedAt: page.updatedAt ?? null,
    });
  });
  return router;
}
