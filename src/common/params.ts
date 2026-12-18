import type { Request } from 'express';
import { z } from 'zod';
import { RequestValidationError } from '../middlewares/validate';

/**
 * Reads a route parameter as a string.
 *
 * Express 5 types `req.params[name]` as `string | string[] | undefined` because
 * wildcard patterns can repeat a name. None of our routes use those, so anything
 * other than a non-empty string means the route pattern and this read disagree —
 * a 400 is the honest answer rather than passing `undefined` down into a query.
 */
export function pathParam(req: Request, name: string): string {
  const value = req.params[name];

  if (typeof value === 'string' && value.length > 0) {
    return value;
  }

  throw new RequestValidationError([{ path: name, message: 'is required in the path' }]);
}

const uuid = z.string().uuid();

/** Reads a path parameter that must be a uuid, e.g. a document id. */
export function uuidParam(req: Request, name: string): string {
  const value = pathParam(req, name);

  if (!uuid.safeParse(value).success) {
    throw new RequestValidationError([{ path: name, message: 'must be a uuid' }]);
  }

  return value;
}

const positiveInt = z.coerce.number().int().positive();

/** Reads a path parameter that must be a positive integer, e.g. a version number. */
export function intParam(req: Request, name: string): number {
  const parsed = positiveInt.safeParse(pathParam(req, name));

  if (!parsed.success) {
    throw new RequestValidationError([{ path: name, message: 'must be a positive integer' }]);
  }

  return parsed.data;
}
