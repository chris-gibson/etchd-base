import type { StandardSchemaV1 } from './standard-schema.ts';

// Symbol.for, so errors from another copy of etchd-base (two installs, or a bundled store) still match.
const BRAND = Symbol.for('etchd-base.error');

type ErrorClass = { readonly code?: string };

// Error.isError also recognises errors from another realm; instanceof Error is the fallback where it is missing.
const isError = (value: unknown): boolean =>
  typeof (Error as { isError?: (v: unknown) => boolean }).isError === 'function'
    ? (Error as unknown as { isError: (v: unknown) => boolean }).isError(value)
    : value instanceof Error;

/**
 * instanceof matches by `code` rather than by prototype, so it works across copies of etchd-base and
 * survives minification, which renames classes. `name` stays the class name, for messages and logs
 * only; never branch on it. A subclass without its own code still matches its
 * parents but is checked by prototype for itself.
 *
 * The code is the error's identity: a class that sets a built-in code (such as 'StoreError') is that
 * error, and httpStatusOf treats it so. Subclasses that add a code of their own should prefix it
 * (such as 'pg.PoolExhausted'); the unprefixed names are reserved for etchd-base.
 */
export class EtchdError extends Error {
  static readonly code: string = 'EtchdError';

  static override [Symbol.hasInstance](value: unknown): boolean {
    const codes = (value as { [BRAND]?: unknown } | null | undefined)?.[BRAND];
    if (Object.hasOwn(this, 'code') && Array.isArray(codes) && isError(value)) return codes.includes(this.code);
    return Function.prototype[Symbol.hasInstance].call(this, value);
  }

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    const codes: string[] = [];
    for (let type: unknown = new.target; type !== Error && typeof type === 'function'; type = Object.getPrototypeOf(type)) {
      if (Object.hasOwn(type, 'code')) codes.push((type as ErrorClass).code!);
    }
    Object.defineProperty(this, BRAND, { value: Object.freeze(codes) });
    this.name = new.target.name;
  }
}

export class VersionConflictError extends EtchdError {
  static override readonly code: string = 'VersionConflictError';
  readonly id: string;
  readonly expected: number | null;
  readonly actual: number | null;

  constructor(id: string, expected: number | null, actual: number | null) {
    super(
      expected === null
        ? `Resource ${id} already exists`
        : `Resource ${id} is at version ${actual ?? 'none'}, not ${expected}`,
    );
    this.id = id;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Thrown for a missing resource, a soft-deleted one, or one that belongs to another owner. */
export class NotFoundError extends EtchdError {
  static override readonly code: string = 'NotFoundError';
  readonly id: string;

  constructor(id: string) {
    super(`Resource ${id} not found`);
    this.id = id;
  }
}

export class ValidationError extends EtchdError {
  static override readonly code: string = 'ValidationError';
  readonly issues: ReadonlyArray<StandardSchemaV1.Issue>;

  constructor(issues: ReadonlyArray<StandardSchemaV1.Issue>) {
    super(`Validation failed: ${issues.map((issue) => issue.message).join('; ')}`);
    this.issues = issues;
  }
}

export class IdempotencyKeyReuseError extends EtchdError {
  static override readonly code: string = 'IdempotencyKeyReuseError';
  readonly key: string;

  constructor(key: string) {
    super(`Idempotency key ${key} was already used for a different request`);
    this.key = key;
  }
}

/** An idempotency key that is neither absent nor a well-formed string of 1 to 255 characters with no NUL. */
export class InvalidIdempotencyKeyError extends EtchdError {
  static override readonly code: string = 'InvalidIdempotencyKeyError';
  readonly received: unknown;

  constructor(received: unknown) {
    super(
      `An idempotency key must be a well-formed string of 1 to 255 characters with no NUL; got ${
        typeof received === 'string' ? `${received.length} characters` : typeof received
      }`,
    );
    this.received = received;
  }
}

/** A replayed idempotency key points at a resource that is now deleted or belongs to another owner. */
export class ReplayedResourceGoneError extends NotFoundError {
  static override readonly code: string = 'ReplayedResourceGoneError';
}

/** An update or delete arrived without a usable expected version, usually a request with no If-Match. */
export class PreconditionRequiredError extends EtchdError {
  static override readonly code: string = 'PreconditionRequiredError';
  readonly received: unknown;

  constructor(received: unknown) {
    super(`An expected version is required (send If-Match); got ${String(received)}`);
    this.received = received;
  }
}

/** Thrown by a store when a commit exceeds the store's own limits. Nothing was written. */
export class CommitTooLargeError extends EtchdError {
  static override readonly code: string = 'CommitTooLargeError';
}

/** The store failed. A write may or may not have been committed, since a connection can drop during commit. */
export class StoreError extends EtchdError {
  static override readonly code: string = 'StoreError';
}

/**
 * A store was handed a commit that breaks the Commit rules. Nothing was written. It means a bug in
 * whatever built the commit, not an outage, so it maps to 500 rather than StoreError's 503.
 */
export class MalformedCommitError extends EtchdError {
  static override readonly code: string = 'MalformedCommitError';
}

/** A write ran outside writeContext.run, so there is no actor to record. */
export class MissingWriteContextError extends EtchdError {
  static override readonly code: string = 'MissingWriteContextError';
  constructor() {
    super('Writes must run inside writeContext.run so the actor can be recorded');
  }
}

const HTTP_STATUSES: ReadonlyArray<[new (...args: never[]) => EtchdError, number]> = [
  [VersionConflictError, 409],
  [PreconditionRequiredError, 428],
  [NotFoundError, 404],
  [ValidationError, 422],
  [InvalidIdempotencyKeyError, 400],
  [IdempotencyKeyReuseError, 422],
  [CommitTooLargeError, 413],
  // 503 rather than 500: the write may have landed, and a client retrying with its key finds out.
  [StoreError, 503],
];

/** The status an HTTP endpoint should answer with. Anything unrecognized is the service's own fault, so 500. */
export function httpStatusOf(error: unknown): number {
  return HTTP_STATUSES.find(([type]) => error instanceof type)?.[1] ?? 500;
}
