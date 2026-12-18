import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { ZodType } from 'zod';

/**
 * Raised when a request payload does not match its Zod schema. Translated to a
 * 400 by the error handler.
 */
export class RequestValidationError extends Error {
  constructor(readonly problems: Array<{ path: string; message: string }>) {
    super('Request payload is invalid');
    this.name = 'RequestValidationError';
  }
}

function parse<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);

  if (!result.success) {
    throw new RequestValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }

  return result.data;
}

/**
 * Validates and *replaces* `req.body` with the parsed value, so handlers receive
 * defaults-applied, correctly-typed data rather than raw JSON.
 */
export function validateBody<T>(schema: ZodType<T>): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    req.body = parse(schema, req.body);
    next();
  };
}

/**
 * Validates the query string.
 *
 * Express 5 makes `req.query` a getter, so it cannot be reassigned. The parsed
 * value is stashed and read via {@link validatedQuery} instead of mutating it.
 */
export function validateQuery<T>(schema: ZodType<T>): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    Object.defineProperty(req, VALIDATED_QUERY, {
      value: parse(schema, req.query),
      configurable: true,
      enumerable: false,
    });
    next();
  };
}

const VALIDATED_QUERY = Symbol.for('cms.validatedQuery');

/**
 * Reads what {@link validateQuery} parsed. Throws if that middleware did not
 * run, so a handler can never silently read an unvalidated query string.
 */
export function validatedQuery<T>(req: Request): T {
  const value = (req as unknown as Record<symbol, unknown>)[VALIDATED_QUERY];

  if (value === undefined) {
    throw new Error(
      `Route ${req.method} ${req.originalUrl} read the validated query but no validateQuery middleware ran`,
    );
  }

  return value as T;
}
