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
  createdAt: '2026-01-02T03:04:05.678Z',
  updatedAt: '2026-01-02T03:04:05.678Z',
  updatedBy: 'actor',
  resource,
});

const commitOf = (entry: StoredResource, next: StoredResource): Commit => ({
  resources: [{ id: 'a', expectedVersion: null, next }],
  entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource: entry, meta: { commitId: 'c' } }],
});

describe('assertValidCommit', () => {
  it('accepts a write that equals its last entry with keys in another order', () => {
    expect(() => assertValidCommit(commitOf(stored({ a: 1, b: [2] }), stored({ b: [2], a: 1 })))).not.toThrow();
  });

  it('rejects a write whose body differs from its last entry while the metadata matches', () => {
    expect(() => assertValidCommit(commitOf(stored({ a: 1 }), stored({ a: 2 })))).toThrow(MalformedCommitError);
  });

  it('rejects an expected version whose arithmetic would leave the safe integers', () => {
    const at = (version: number) => ({ ...stored({}), version });
    const updating = (expectedVersion: number, version: number): Commit => ({
      resources: [{ id: 'a', expectedVersion, next: at(version) }],
      entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource: at(version), meta: { commitId: 'c' } }],
    });
    expect(() => assertValidCommit(updating(2 ** 53, 2 ** 53))).toThrow(MalformedCommitError);
    expect(() => assertValidCommit(updating(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))).toThrow(MalformedCommitError);
    expect(() => assertValidCommit(updating(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER))).not.toThrow();
  });
});
