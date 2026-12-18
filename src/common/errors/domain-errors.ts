/** Base class so the exception filter can recognise our own errors. */
export abstract class DomainError extends Error {
  abstract readonly code: string;
  abstract readonly httpStatus: number;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }

  /** Extra fields merged into the JSON error body. */
  details(): Record<string, unknown> {
    return {};
  }
}

/** No usable session on a Management API request. */
export class UnauthorizedError extends DomainError {
  readonly code = 'unauthorized';
  readonly httpStatus = 401;
}

/** Wrong email or password. One message for both, so it does not say which emails exist. */
export class InvalidCredentialsError extends DomainError {
  readonly code = 'invalid_credentials';
  readonly httpStatus = 401;

  constructor() {
    super('Incorrect email or password');
  }
}

/** Too many wrong passwords from one email or address; the caller waits. */
export class TooManyAttemptsError extends DomainError {
  readonly code = 'too_many_attempts';
  readonly httpStatus = 429;

  constructor() {
    super('Too many failed sign-in attempts. Wait a few minutes and try again.');
  }
}

/** Authenticated, but not permitted. Reserved for P4 RBAC. */
export class ForbiddenError extends DomainError {
  readonly code = 'forbidden';
  readonly httpStatus = 403;
}

export class NotFoundError extends DomainError {
  readonly code = 'not_found';
  readonly httpStatus = 404;

  constructor(entity: string, identifier: string) {
    super(`${entity} "${identifier}" not found`);
  }
}

export class ConflictError extends DomainError {
  readonly code = 'conflict';
  readonly httpStatus = 409;

  constructor(message: string) {
    super(message);
  }
}
