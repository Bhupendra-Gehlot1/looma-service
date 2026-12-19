import { loadDotEnv } from './dotenv';
import { validateEnv, type Env } from './env.schema';

/**
 * Validated configuration, resolved once at boot.
 *
 * A plain object rather than an injectable service: without a DI container
 * there is nothing to gain from wrapping it, and `AppConfig['DATABASE_URL']`
 * reads better than `config.get('DATABASE_URL')`.
 */
export interface AppConfig extends Env {
  readonly isProduction: boolean;
  readonly isTest: boolean;
}

/**
 * Loads .env and validates. The one place the service reads its environment —
 * everything else takes an `AppConfig`.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  loadDotEnv(source.NODE_ENV);

  const merged = { ...process.env, ...source };
  if (merged.COOKIE_SECURE === undefined) {
    merged.COOKIE_SECURE = merged.NODE_ENV === 'production' ? 'true' : 'false';
  }
  const env = validateEnv(merged);

  return {
    ...env,
    isProduction: env.NODE_ENV === 'production',
    isTest: env.NODE_ENV === 'test',
  };
}

export type { Env };
export { validateEnv } from './env.schema';
