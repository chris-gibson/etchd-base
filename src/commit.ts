import { StoreError } from './errors.ts';
import type { Commit } from './types.ts';

/** The largest clock any store hands out, so every backend can hold it as a signed 64-bit integer. */
export const MAX_CLOCK = 2n ** 63n - 1n;

/**
 * Every store calls this before touching storage, so a malformed commit fails with the same
 * StoreError on every backend, including the memory store tests run against.
 */
export function assertValidCommit(commit: Commit): void {
  if (commit.entries.length === 0) throw new StoreError('A commit needs at least one journal entry');

  const expected = new Map<string, number | null>();
  for (const write of commit.resources) {
    if (expected.has(write.id)) throw new StoreError(`The commit writes resource ${write.id} more than once`);
    if (write.next.id !== write.id) {
      throw new StoreError(`The write for resource ${write.id} holds resource ${write.next.id}`);
    }
    expected.set(write.id, write.expectedVersion);
  }

  const journaled = new Set<string>();
  for (const entry of commit.entries) {
    if (!expected.has(entry.resource.id)) {
      throw new StoreError(`A journal entry names resource ${entry.resource.id}, which the commit does not write`);
    }
    journaled.add(entry.resource.id);
  }
  for (const id of expected.keys()) {
    if (!journaled.has(id)) throw new StoreError(`The commit writes resource ${id} without a journal entry`);
  }

  const keyed = commit.idempotency;
  if (keyed !== undefined && !(expected.has(keyed.id) && expected.get(keyed.id) === null)) {
    throw new StoreError(`Idempotency key ${keyed.key} names resource ${keyed.id}, which the commit does not create`);
  }
}
