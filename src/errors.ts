import type { StandardSchemaV1 } from './standard-schema.ts';

export class EtchdError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class VersionConflictError extends EtchdError {
  readonly type: string;
  readonly id: string;
  readonly expected: number | null;
  readonly actual: number | null;

  constructor(type: string, id: string, expected: number | null, actual: number | null) {
    super(
      expected === null
        ? `${type} ${id} already exists`
        : `${type} ${id} is at version ${actual ?? 'none'}, not ${expected}`,
    );
    this.type = type;
    this.id = id;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Thrown for a missing resource, a soft-deleted one, or one that belongs to another owner. */
export class NotFoundError extends EtchdError {
  readonly type: string;
  readonly id: string;

  constructor(type: string, id: string) {
    super(`${type} ${id} not found`);
    this.type = type;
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
  readonly type: string;
  readonly key: string;

  constructor(type: string, key: string) {
    super(`Idempotency key ${key} was already used for a different ${type} request`);
    this.type = type;
    this.key = key;
  }
}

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

/** The store failed. Nothing was committed. */
export class StoreError extends EtchdError {}

/** A write ran outside writeContext.run, so there is no actor to record. */
export class MissingWriteContextError extends EtchdError {
  constructor() {
    super('Writes must run inside writeContext.run so the actor can be recorded');
  }
}
