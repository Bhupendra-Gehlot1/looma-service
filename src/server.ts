import { createApp, GLOBAL_PREFIX } from './app';
import { createContainer } from './container';

/**
 * Process entry point: build the container, start listening, and shut down
 * cleanly when ECS replaces the task.
 */
function main(): void {
  const container = createContainer();
  const { config, logger } = container;

  const app = createApp(container);

  const server = app.listen(config.PORT, '0.0.0.0', () => {
    logger.info(
      `looma-service listening on :${config.PORT} (env=${config.APP_ENVIRONMENT}, prefix=${GLOBAL_PREFIX})`,
    );
    if (config.AUTH_MODE === 'local') {
      // Loud on every boot: in local mode the Management API is open and every
      // write is attributed to one configured editor.
      logger.warn(
        `AUTH_MODE=local: Management API is open, writes attributed to ${config.LOCAL_EDITOR_EMAIL}`,
      );
    } else {
      logger.info(
        `Management API: password sign-in; browser origins ${config.CORS_ALLOWED_ORIGINS.join(', ') || '(none)'}`,
      );
    }
  });

  // Stop accepting connections, let in-flight requests finish, so a redeploy does
  // not drop live requests.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received — shutting down`);

    const forceExit = setTimeout(() => {
      logger.error('Shutdown timed out after 10s — exiting');
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    server.close((error) => {
      if (error) logger.error({ err: error }, 'Error closing HTTP server');
      clearTimeout(forceExit);
      process.exit(error ? 1 : 0);
    });
  };

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => shutdown(signal));
  }

  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'Unhandled promise rejection');
  });
  process.on('uncaughtException', (error) => {
    // An uncaught exception leaves the process in an unknown state; log and let
    // pm2 restart rather than limping on.
    logger.fatal({ err: error }, 'Uncaught exception — exiting');
    process.exit(1);
  });
}

try {
  main();
} catch (error: unknown) {
  // The logger may not exist yet (e.g. invalid env), so console is the only
  // reliable channel here.
  console.error('Failed to start looma-service:', error);
  process.exit(1);
}
