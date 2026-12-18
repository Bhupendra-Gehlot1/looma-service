import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { createAuthenticateMiddleware, sameOriginGuard } from './middlewares/authenticate';
import type { Container } from './container';
import { authRouter } from './routes/auth.routes';
import { healthRouter } from './routes/health.routes';
import { meRouter } from './routes/me.routes';
import { decapRouter } from './routes/decap.routes';
import { internalRouter } from './routes/internal.routes';
import { ownPagesRouter, publicPagesRouter, userPagesRouter } from './routes/pages.routes';
import { errorHandler, notFoundHandler } from './middlewares/error-handler';

/**
 * Every route is served under this prefix, matching the platform ALB path and
 * the health check in codepipeline/configs/common.yaml. So a published page is
 * reached as:
 *   /looma-service/content/pages/{slug}
 */
export const GLOBAL_PREFIX = '/looma-service';

/** Local dev servers. Never allowed in a deployed (NODE_ENV=production) build. */
const LOCAL_ORIGINS = ['http://localhost:5173', 'http://localhost:3000'];

/** Path without its query string, so preview tokens never reach the logs. */
function pathOnly(url: string | undefined): string {
  return (url ?? '').split('?')[0] ?? '';
}

/**
 * Builds the Express app.
 *
 * Dependencies come in as an argument rather than being imported, which keeps
 * server.ts to process concerns and makes every collaborator visible in one
 * place — and leaves the app mountable with fakes, without opening a port.
 */
export function createApp(container: Container): Express {
  const { config, logger, services } = container;
  const app = express();

  // Trust the platform ALB so req.ip and req.protocol reflect the real client.
  app.set('trust proxy', true);
  // Nothing here serves HTML, so the header adds noise only.
  app.disable('x-powered-by');

  app.use(
    pinoHttp({
      logger,
      // One short line per request, e.g. "GET /looma-service/content/x/y 404 12ms".
      // The ALB probe is skipped — it would drown everything else.
      autoLogging: { ignore: (req) => req.url === `${GLOBAL_PREFIX}/health` },
      quietReqLogger: true,
      serializers: { req: () => undefined, res: () => undefined },
      customLogLevel: (_req, res, err) =>
        err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      customSuccessMessage: (req, res, responseTime) =>
        `${req.method} ${pathOnly(req.originalUrl ?? req.url)} ${res.statusCode} ${Math.round(responseTime)}ms`,
      customErrorMessage: (req, res) =>
        `${req.method} ${pathOnly(req.originalUrl ?? req.url)} ${res.statusCode}`,
    }),
  );

  app.use(helmet());

  // Exact origins from CORS_ALLOWED_ORIGINS. The admin UI is on a sibling host and sends its
  // session cookies, so credentials are allowed (never with a wildcard).
  const originAllowed = (origin: string): boolean =>
    config.CORS_ALLOWED_ORIGINS.includes(origin) ||
    (!config.isProduction && LOCAL_ORIGINS.includes(origin));
  app.use(
    cors({
      credentials: true,
      origin: (origin, callback) => {
        // No Origin header means a server-side caller (getStaticProps, curl),
        // which CORS does not apply to.
        if (!origin) return callback(null, false);
        const allowed = originAllowed(origin);
        if (!allowed) {
          // The browser hides the reason from the page, so this line is the only
          // place a CORS rejection is visible.
          logger.warn(`CORS blocked origin ${origin}`);
        }
        callback(null, allowed);
      },
    }),
  );

  app.use(express.json({ limit: '2mb' }));

  // Resolves the signed-in editor from the Bearer token this service issued. See
  // middlewares/authenticate.ts.
  const authenticate = createAuthenticateMiddleware({ config, logger, auth: services.auth });

  const router = express.Router();

  // Unauthenticated: the ALB probe.
  router.use('/health', healthRouter());

  // Sign-in, public by nature. Only when Looma signs people in itself.
  // Cookies ride along on their own, so writes from an unknown site are refused.
  router.use(['/auth', '/admin'], sameOriginGuard(originAllowed));
  if (services.auth) {
    router.use(
      '/auth',
      authRouter(services.auth, {
        domain: config.COOKIE_DOMAIN,
        secure: config.COOKIE_SECURE ? config.COOKIE_SECURE === 'true' : config.isProduction,
        accessTtl: config.JWT_ACCESS_TTL_SECONDS,
        refreshTtl: config.JWT_REFRESH_TTL_SECONDS,
        base: GLOBAL_PREFIX,
      }),
    );
  }

  // A signed-in person's own pages. Before /content/pages so "me" is never read as a slug.
  if (services.pages) {
    router.use('/content/me/pages', authenticate, ownPagesRouter(services.pages));
  }

  // Anyone with the link can read a person's published page; only they can change it.
  if (services.pages) {
    router.use(
      '/content/users',
      userPagesRouter(services.pages, config.DELIVERY_CACHE_MAX_AGE_SECONDS),
    );
  }

  // Published pages (Markdown kept in git) ride on the Delivery path convention:
  // /content/pages/{slug}. Mounted first so "pages" is never read as a content type.
  if (services.pages) {
    router.use(
      '/content/pages',
      publicPagesRouter(services.pages, config.DELIVERY_CACHE_MAX_AGE_SECONDS),
    );
  }

  // Called by CI after a page is merged, not by an editor: a shared secret instead of a session.
  if (services.pages && config.PAGES_CALLBACK_SECRET) {
    router.use('/internal', internalRouter(services.pages, config.PAGES_CALLBACK_SECRET));
  }

  // The Management API. Every route needs a signed-in editor.
  // No roles: whoever can sign in can do everything.
  router.use('/admin/me', authenticate, meRouter());
  if (services.decap) {
    router.use('/admin/decap', authenticate, decapRouter(services.decap));
  }

  app.use(GLOBAL_PREFIX, router);

  app.use(notFoundHandler);
  // Must be last: Express only treats a 4-arg handler registered after the
  // routes as the error handler.
  app.use(errorHandler(logger, !config.isProduction));

  return app;
}
