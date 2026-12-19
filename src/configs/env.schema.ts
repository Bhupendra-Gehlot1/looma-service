import { z } from 'zod';

/**
 * Every environment variable the service reads, validated at boot.
 *
 * The service refuses to start on invalid config rather than failing later on a
 * request: a bad deploy must fail its health check loudly instead of serving
 * broken responses.
 */
const usersSchema = z
  .array(
    z.object({
      username: z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .max(80),
      name: z.string().trim().min(1).max(200).nullish(),
      passwordHash: z.string().startsWith('scrypt$'),
    }),
  )
  .max(200);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    /** Free-form deploy label used in logs: local | production. */
    APP_ENVIRONMENT: z.string().min(1).default('local'),
    PORT: z.coerce.number().int().positive().max(65535).default(4000),
    // 'silent' is a real pino level; tests use it to keep output clean.
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    /**
     * How the Management API learns who the editor is.
     *
     * `jwt` (default): Looma signs people in itself, with no gateway and no external IdP.
     * POST /auth/login checks an email and password against LOOMA_USERS (scrypt
     * hashes) and returns a JWT; every Management API call then carries it as
     * `Authorization: Bearer`. No roles: whoever can sign in can do everything.
     *
     * `local`: every request is LOCAL_EDITOR_EMAIL. Local development only, and
     * refused below when NODE_ENV=production.
     */
    AUTH_MODE: z.enum(['jwt', 'local']).default('jwt'),
    LOCAL_EDITOR_EMAIL: z.email().default('local.editor@example.com'),

    /**
     * Browser origins allowed to call this service, comma-separated, exact matches only
     * (no wildcards): the admin UI, and anything else that reads pages from a browser.
     * Requests with no Origin header (servers, curl) are not affected. Localhost dev
     * servers are allowed on top of these unless NODE_ENV=production.
     */
    CORS_ALLOWED_ORIGINS: z
      .string()
      .default('')
      .transform((raw) =>
        raw
          .split(',')
          .map((o) => o.trim().replace(/\/+$/, ''))
          .filter(Boolean),
      ),

    /**
     * AUTH_MODE=jwt only. Signs the session tokens, so anyone holding it can
     * sign in as anyone: a real secret from the deployment secret store.
     */
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters').optional(),
    /** Short-lived access token, sent as an HttpOnly cookie. */
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    /** Long-lived refresh token (HttpOnly cookie, only sent to /auth). Rotated on every refresh. */
    JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().min(300).max(7_776_000).default(2_592_000),
    /** Parent domain for the session cookies when the admin UI and this service are on sibling hosts. Unset: host-only cookies (localhost). */
    COOKIE_DOMAIN: z.string().min(1).optional(),
    /** Secure cookies. Default: on in production. */
    COOKIE_SECURE: z.enum(['true', 'false']).optional(),
    /**
     * Server secret mixed into every registered person's password before it is hashed, so the
     * account files kept in GitHub are useless without it. Unset: registration is off (the
     * LOOMA_USERS people can still sign in). A real secret from the deployment secret
     * store; changing it locks everyone out.
     */
    PASSWORD_PEPPER: z.string().min(16, 'must be at least 16 characters').optional(),
    /** Folder of the pages repository (same branch as the pages) that holds one folder per username with its account file. Not a page directory: the site never reads it. */
    ACCOUNTS_DIR: z
      .string()
      .regex(/^[A-Za-z0-9._/-]+$/)
      .default('accounts'),
    /**
     * AUTH_MODE=jwt only. The admins (they may also edit the guest pages) — everyone else registers
     * and only edits their own folder. Who can sign in as an admin: a JSON list of
     * `{ "username", "name"?, "passwordHash" }`, kept as one secret. Hashes come
     * from `npm run user:hash`; no password is ever stored. Removing someone from
     * the list (and redeploying) ends their access.
     */
    LOOMA_USERS: z
      .string()
      .optional()
      .transform((raw, ctx) => {
        if (!raw?.trim()) return [];
        try {
          return usersSchema.parse(JSON.parse(raw));
        } catch (error) {
          ctx.addIssue({
            code: 'custom',
            message: `must be a JSON list of { username, name?, passwordHash } (${
              error instanceof Error ? error.message.slice(0, 200) : 'unreadable'
            })`,
          });
          return z.NEVER;
        }
      }),

    DELIVERY_CACHE_MAX_AGE_SECONDS: z.coerce.number().int().nonnegative().default(60),

    /**
     * Markdown pages kept in git, edited with maker/checker. Set to the path of a
     * bare git repository (created on first use) to turn the Pages API on. Leave
     * unset and /admin/pages does not exist.
     */
    PAGES_GIT_DIR: z.string().optional(),
    PAGES_BASE_BRANCH: z
      .string()
      .regex(/^[A-Za-z0-9._-]+$/)
      .default('main'),
    PAGES_CONTENT_DIR: z
      .string()
      .regex(/^[A-Za-z0-9._/-]+$/)
      .default('content/pages'),
    /** Where each registered person's own pages live: `<dir>/<username>/<slug>.md`. */
    PAGES_USERS_DIR: z
      .string()
      .regex(/^[A-Za-z0-9._/-]+$/)
      .default('content/users'),
    /** Remote (name or URL, e.g. GitHub) the base branch is pushed to when a change is approved. */
    PAGES_GIT_REMOTE: z.string().optional(),
    /** Token for PAGES_GIT_REMOTE when it is https and private (a GitHub token). A secret: the deployment secret store, never logged. */
    PAGES_GIT_TOKEN: z.string().min(1).optional(),
    /**
     * Sign in to GitHub as a GitHub App instead of with PAGES_GIT_TOKEN: tokens last about an
     * hour and are renewed automatically. Set all three (deployment secret store), or none. The key may be PEM
     * text or the PEM base64-encoded.
     */
    PAGES_GITHUB_APP_ID: z.string().min(1).optional(),
    PAGES_GITHUB_APP_INSTALLATION_ID: z.string().min(1).optional(),
    PAGES_GITHUB_APP_PRIVATE_KEY: z.string().min(1).optional(),
    /** 'true': a different person than the maker must approve (maker/checker). Default 'false': any editor can approve and publish. */
    PAGES_REQUIRE_CHECKER: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),

    /**
     * 'true': Publish needs every check on the change's GitHub pull request to pass, then
     * Looma merges that pull request and waits for the page-live callback. Needs a GitHub
     * PAGES_GIT_REMOTE and PAGES_GIT_TOKEN. GitHub is the audit trail, so no audit rows.
     */
    PAGES_PUBLISH_VIA_PR: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    /** Shared secret the page-live workflow sends to POST /internal/pages/published. Unset: that route does not exist. */
    PAGES_CALLBACK_SECRET: z.string().min(16, 'must be at least 16 characters').optional(),
    PAGES_PUBLISH_WAIT_MS: z.coerce.number().int().min(0).max(120_000).default(60_000),
  })
  .superRefine((env, ctx) => {
    if (env.AUTH_MODE === 'jwt') {
      if (!env.JWT_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'is required when AUTH_MODE=jwt',
        });
      }
      if (env.LOOMA_USERS.length === 0 && !env.PASSWORD_PEPPER) {
        ctx.addIssue({
          code: 'custom',
          path: ['LOOMA_USERS'],
          message: 'is required when AUTH_MODE=jwt without PASSWORD_PEPPER: nobody could sign in',
        });
      }
    }
    const app = [
      env.PAGES_GITHUB_APP_ID,
      env.PAGES_GITHUB_APP_INSTALLATION_ID,
      env.PAGES_GITHUB_APP_PRIVATE_KEY,
    ].filter(Boolean).length;
    if (app !== 0 && app !== 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAGES_GITHUB_APP_ID'],
        message:
          'PAGES_GITHUB_APP_ID, PAGES_GITHUB_APP_INSTALLATION_ID and PAGES_GITHUB_APP_PRIVATE_KEY must be set together',
      });
    }
    if (env.NODE_ENV !== 'production') return;

    // A deployed service must never run with the local editor: it would make the
    // Management API open again and attribute every write to one person.
    if (env.AUTH_MODE === 'local') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message: 'must be "jwt" when NODE_ENV=production',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export class EnvValidationError extends Error {
  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvValidationError';
  }
}

/** Validates at boot, throwing with every problem listed at once. */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);

  if (!result.success) {
    throw new EnvValidationError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }

  return result.data;
}
