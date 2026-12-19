import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Loads the repo-root .env into `process.env`, outside production only.
 *
 * In production nothing is loaded from disk — the container is handed its
 * environment by the deployment's secret manager, and .env is never copied into the image.
 */
export function loadDotEnv(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if (nodeEnv === 'production') return;

  // Two levels up from src/configs (and from dist/configs once compiled) is
  // the repo root, where .env lives.
  const envFile = resolve(__dirname, '../../.env');
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
}
