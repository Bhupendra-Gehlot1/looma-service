import { resolve } from 'node:path';
import pino, { type Logger } from 'pino';
import { GitPagesStore } from './services/pages-git.store';
import { GithubApp, type TokenSource } from './services/github-app';
import { GithubPrs, githubRepoOf } from './services/pages-github';
import { AccountsService } from './services/accounts.service';
import { AuthService } from './services/auth.service';
import { DecapService } from './services/decap.service';
import { PagesService } from './services/pages.service';
import { loadConfig, type AppConfig } from './configs';

/**
 * Everything the HTTP layer needs, constructed once.
 *
 * Replaces NestJS's DI container with explicit wiring. The ordering below *is*
 * the dependency graph — if a service gains a dependency, this file is the only
 * place that has to know, and a cycle becomes a compile error rather than a
 * runtime surprise.
 */
export interface Container {
  config: AppConfig;
  logger: Logger;
  services: {
    /** Only when AUTH_MODE=jwt. */
    auth?: AuthService;
    /** Only when PAGES_GIT_DIR is set. */
    pages?: PagesService;
    decap?: DecapService;
  };
}

export interface ContainerOverrides {
  config?: AppConfig;
  logger?: Logger;
}

export function createLogger(config: AppConfig): Logger {
  return pino({
    level: config.LOG_LEVEL,
    // Pretty output locally; newline-delimited JSON in production so the
    // platform log shipper can parse it.
    ...(config.isProduction
      ? {}
      : { transport: { target: 'pino-pretty', options: { colorize: true, singleLine: false } } }),
    redact: {
      // These would otherwise appear in request logs.
      paths: ['req.headers.cookie', 'req.headers.authorization'],
      censor: '[redacted]',
    },
    base: { service: 'looma-service', env: config.APP_ENVIRONMENT },
  });
}

export function createContainer(overrides: ContainerOverrides = {}): Container {
  const config = overrides.config ?? loadConfig();
  const logger = overrides.logger ?? createLogger(config);

  // Looma Publisher (a GitHub App) when its three settings are present, else a static token.
  const githubToken: TokenSource | undefined =
    config.PAGES_GITHUB_APP_ID &&
    config.PAGES_GITHUB_APP_INSTALLATION_ID &&
    config.PAGES_GITHUB_APP_PRIVATE_KEY
      ? new GithubApp({
          appId: config.PAGES_GITHUB_APP_ID,
          installationId: config.PAGES_GITHUB_APP_INSTALLATION_ID,
          privateKey: config.PAGES_GITHUB_APP_PRIVATE_KEY,
        }).token
      : config.PAGES_GIT_TOKEN;

  const gitPages = (options: {
    gitDir: string;
    contentDir: string;
    usersDir: string;
    changePrefix?: string;
  }) =>
    new GitPagesStore({
      ...options,
      baseBranch: config.PAGES_BASE_BRANCH,
      remote: config.PAGES_GIT_REMOTE,
      token: githubToken,
    });

  const prs =
    githubRepoOf(config.PAGES_GIT_REMOTE) && githubToken
      ? new GithubPrs(
          {
            repo: githubRepoOf(config.PAGES_GIT_REMOTE) as string,
            token: githubToken,
            base: config.PAGES_BASE_BRANCH,
          },
          logger.child({ component: 'pages-github' }),
        )
      : undefined;

  // PR publishing must never silently degrade to direct publishing in production:
  // without a GitHub remote and credentials, checks/merge/callback would be skipped.
  if (config.PAGES_PUBLISH_VIA_PR) {
    const missing = !config.PAGES_GIT_DIR
      ? 'PAGES_GIT_DIR is not set'
      : !prs
        ? 'PAGES_GIT_REMOTE is not a github.com URL or no GitHub token/App credentials are set'
        : null;
    if (missing) {
      const message = `PAGES_PUBLISH_VIA_PR=true requires ${missing}. Refusing to start in production so publishing cannot bypass checks.`;
      if (config.isProduction) throw new Error(message);
      logger.warn(`${message} (non-production: direct publishing is active)`);
    }
  }

  const pages = config.PAGES_GIT_DIR
    ? new PagesService(
        gitPages({
          gitDir: resolve(config.PAGES_GIT_DIR),
          contentDir: config.PAGES_CONTENT_DIR,
          usersDir: config.PAGES_USERS_DIR,
        }),
        prs,
        {
          publishViaPr: config.PAGES_PUBLISH_VIA_PR,
          publishWaitMs: config.PAGES_PUBLISH_WAIT_MS,
        },
        logger.child({ component: 'pages' }),
      )
    : undefined;

  // Registered people: one folder per username (`accounts/<username>/account.md`) on the same
  // branch, with a store of its own so account commits never queue behind page edits.
  const accounts =
    config.PAGES_GIT_DIR && config.PASSWORD_PEPPER
      ? new AccountsService(
          new PagesService(
            gitPages({
              gitDir: `${resolve(config.PAGES_GIT_DIR)}-accounts`,
              contentDir: `${config.ACCOUNTS_DIR}/.unused`,
              usersDir: config.ACCOUNTS_DIR,
              changePrefix: 'acct',
            }),
          ),
          config.PASSWORD_PEPPER,
          logger.child({ component: 'accounts' }),
        )
      : undefined;

  return {
    config,
    logger,
    services: {
      ...(config.AUTH_MODE === 'jwt'
        ? { auth: new AuthService(config, logger.child({ component: 'auth' }), accounts) }
        : {}),
      ...(pages
        ? {
            pages,
            decap: new DecapService(pages, config.PAGES_CONTENT_DIR, config.PAGES_USERS_DIR),
          }
        : {}),
    },
  };
}
