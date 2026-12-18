import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import type { Logger } from 'pino';
import { DomainError } from '../common/errors/domain-errors';
import { RequestValidationError } from './validate';

export interface ErrorBody {
  error: string;
  message: string;
  [key: string]: unknown;
}

/**
 * Single place that turns thrown errors into HTTP responses.
 *
 * Everything the API emits shares one envelope — `{ error, message, ...details }` —
 * so the admin UI can branch on `error` (notably `"stale"`, whose shape is fixed
 * by build-plan §6) rather than parsing prose.
 */
export function errorHandler(logger: Logger, exposeInternalErrors: boolean): ErrorRequestHandler {
  return (error: unknown, req: Request, res: Response, next: NextFunction) => {
    // Express requires the 4-arg signature to recognise this as an error handler,
    // and delegates to its default if headers are already sent.
    if (res.headersSent) {
      next(error);
      return;
    }

    const { status, body } = translate(error, exposeInternalErrors);

    // Only real failures get their own line, with the stack. A 4xx already shows
    // up in the request log with its status, which is enough.
    if (status >= 500) {
      logger.error(
        { err: error },
        `${req.method} ${(req.originalUrl ?? '').split('?')[0]} failed: ${body.message}`,
      );
    }

    res.status(status).json(body);
  };
}

function translate(
  error: unknown,
  exposeInternalErrors: boolean,
): { status: number; body: ErrorBody } {
  if (error instanceof DomainError) {
    return {
      status: error.httpStatus,
      body: { error: error.code, message: error.message, ...error.details() },
    };
  }

  // The request itself was malformed — wrong types, missing fields.
  if (error instanceof RequestValidationError) {
    return {
      status: 400,
      body: { error: 'invalid_request', message: error.message, problems: error.problems },
    };
  }

  // express.json() rejects malformed bodies with a SyntaxError carrying a status.
  if (isBodyParserError(error)) {
    return {
      status: 400,
      body: { error: 'invalid_json', message: 'Request body is not valid JSON' },
    };
  }

  return {
    status: 500,
    body: {
      error: 'internal_error',
      // Never leak internals in production; invaluable locally.
      message: exposeInternalErrors
        ? error instanceof Error
          ? error.message
          : String(error)
        : 'An unexpected error occurred',
    },
  };
}

function isBodyParserError(error: unknown): boolean {
  return (
    error instanceof SyntaxError &&
    'status' in error &&
    (error as { status?: unknown }).status === 400 &&
    'body' in error
  );
}

/** Terminal 404 for anything no router matched. */
export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({
    error: 'not_found',
    message: `No route for ${req.method} ${req.originalUrl}`,
  });
};
