import { describe, expect, it } from 'vitest';
import {
  CommitTooLargeError,
  httpStatusOf,
  IdempotencyKeyReuseError,
  InvalidIdempotencyKeyError,
  MissingWriteContextError,
  NotFoundError,
  PreconditionRequiredError,
  ReplayedResourceGoneError,
  MalformedCommitError,
  StoreError,
  ValidationError,
  VersionConflictError,
} from '../src/errors.ts';

describe('httpStatusOf', () => {
  it.each([
    [new VersionConflictError('a', 1, 2), 409],
    [new PreconditionRequiredError(undefined), 428],
    [new NotFoundError('a'), 404],
    [new ReplayedResourceGoneError('a'), 404],
    [new ValidationError([{ message: 'bad' }]), 422],
    [new InvalidIdempotencyKeyError(''), 400],
    [new IdempotencyKeyReuseError('k'), 422],
    [new CommitTooLargeError('too large'), 413],
    [new StoreError('down'), 503],
    [new MalformedCommitError('bug'), 500],
    [new MissingWriteContextError(), 500],
    [new Error('anything else'), 500],
    ['not an error', 500],
  ])('maps %o to %i', (error, status) => {
    expect(httpStatusOf(error)).toBe(status);
  });
});
