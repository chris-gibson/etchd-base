import type { StandardSchemaV1 } from './standard-schema.ts';

export class EtchdError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class VersionConflictError extends EtchdError {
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
  readonly id: string;

  constructor(id: string) {
    super(`Resource ${id} not found`);
    this.id = id;
  }
}

export class ValidationError extends EtchdError {
  readonly issues: ReadonlyArray<StandardSchemaV1.Issue>;

  constructor(issues: ReadonlyArray<StandardSchemaV1.Issue>) {
    super(`Validation failed: ${issues.map((issue) => issue.message).join('; ')}`);
    this.issues = issues;
  }
}

export class IdempotencyKeyReuseError extends EtchdError {
  readonly key: string;

  constructor(key: string) {
    super(`Idempotency key ${key} was already used for a different request`);
    this.key = key;
  }
}

/** An idempotency key that is neither absent nor a well-formed string of 1 to 255 characters with no NUL. */
export class InvalidIdempotencyKeyError extends EtchdError {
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
export class ReplayedResourceGoneError extends NotFoundError {}

/** An update or delete arrived without a usable expected version, usually a request with no If-Match. */
export class PreconditionRequiredError extends EtchdError {
  readonly received: unknown;

  constructor(received: unknown) {
    super(`An expected version is required (send If-Match); got ${String(received)}`);
    this.received = received;
  }
}

/** Thrown by a store when a commit exceeds the store's own limits. Nothing was written. */
export class CommitTooLargeError extends EtchdError {}

/** The store failed. A write may or may not have been committed, since a connection can drop during commit. */
export class StoreError extends EtchdError {}

/**
 * A store was handed a commit that breaks the Commit rules. Nothing was written. It means a bug in
 * whatever built the commit, not an outage, so it maps to 500 rather than StoreError's 503.
 */
export class MalformedCommitError extends EtchdError {}

/** A write ran outside writeContext.run, so there is no actor to record. */
export class MissingWriteContextError extends EtchdError {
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
