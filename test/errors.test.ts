import { describe, expect, it } from 'vitest';
import {
  CommitTooLargeError,
  EtchdError,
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

describe('error identity', () => {
  // Stands in for the same classes loaded from a second copy of etchd-base.
  function foreign(codes: string[]): Error {
    const error = new Error('from another copy');
    Object.defineProperty(error, Symbol.for('etchd-base.error'), { value: codes });
    return error;
  }

  it('matches errors from another copy of etchd-base by code', () => {
    const malformed = foreign(['MalformedCommitError', 'EtchdError']);
    expect(malformed).toBeInstanceOf(MalformedCommitError);
    expect(malformed).toBeInstanceOf(EtchdError);
    expect(malformed).not.toBeInstanceOf(StoreError);
    expect(httpStatusOf(malformed)).toBe(500);
    expect(httpStatusOf(foreign(['StoreError', 'EtchdError']))).toBe(503);
    const notAnError = { [Symbol.for('etchd-base.error')]: ['VersionConflictError', 'EtchdError'] };
    expect(notAnError).not.toBeInstanceOf(VersionConflictError);
    expect(httpStatusOf(notAnError)).toBe(500);
  });

  it('matches a subclass as its parent, and by prototype as itself', () => {
    class PgStoreError extends StoreError {}
    const error = new PgStoreError('pg down');
    expect(error).toBeInstanceOf(StoreError);
    expect(error).toBeInstanceOf(EtchdError);
    expect(new StoreError('down')).not.toBeInstanceOf(PgStoreError);
    expect(httpStatusOf(error)).toBe(503);
  });

  it('names errors by class, whatever their code', () => {
    expect(new MalformedCommitError('bug').name).toBe('MalformedCommitError');
    class GoneForGood extends NotFoundError {}
    expect(new GoneForGood('a').name).toBe('GoneForGood');
    class PoolExhaustedError extends StoreError {
      static override readonly code: string = 'pg.PoolExhausted';
    }
    expect(new PoolExhaustedError('pool').name).toBe('PoolExhaustedError');
    expect(new PoolExhaustedError('pool')).toBeInstanceOf(StoreError);
  });
});
