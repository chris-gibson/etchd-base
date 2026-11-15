import { describe, expect, it } from 'vitest';
import { assertValidCommit } from '../src/commit.ts';
import { MalformedCommitError } from '../src/errors.ts';
import type { Commit, StoredResource } from '../src/types.ts';

const stored = (resource: unknown): StoredResource => ({
  id: 'a',
  ownerId: 'owner',
  version: 1,
  deleted: false,
  action: 'CREATED',
  createdAt: 'time',
  updatedAt: 'time',
  updatedBy: 'actor',
  resource,
});

const commitOf = (entry: StoredResource, next: StoredResource): Commit => ({
  resources: [{ id: 'a', expectedVersion: null, next }],
  entries: [{ createdAt: 'time', resource: entry, meta: { commitId: 'c' } }],
});

describe('assertValidCommit', () => {
  it('accepts a write that equals its last entry with keys in another order', () => {
    expect(() => assertValidCommit(commitOf(stored({ a: 1, b: [2] }), stored({ b: [2], a: 1 })))).not.toThrow();
  });

  it('rejects a write whose body differs from its last entry while the metadata matches', () => {
    expect(() => assertValidCommit(commitOf(stored({ a: 1 }), stored({ a: 2 })))).toThrow(MalformedCommitError);
  });
});
