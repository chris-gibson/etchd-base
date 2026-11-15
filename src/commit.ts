import { jsonEqual } from './canonical.ts';
import { MalformedCommitError, StoreError } from './errors.ts';
import type { Commit, StoredResource, UnclockedJournalEntry } from './types.ts';

/** The largest clock any store hands out, so every backend can hold it as a signed 64-bit integer. */
export const MAX_CLOCK = 2n ** 63n - 1n;

/**
 * A store calls this with the clock it would start after, or makes the same check atomically with its
 * journal insert and throws the same StoreError, so running out fails the same way everywhere.
 */
export function assertClocksAvailable(lastClock: bigint, count: number): void {
  if (lastClock + BigInt(count) > MAX_CLOCK) throw new StoreError('The journal has run out of clocks');
}

const META_FIELDS = [
  'id',
  'ownerId',
  'version',
  'deleted',
  'action',
  'createdAt',
  'updatedAt',
  'updatedBy',
  'impersonatedBy',
] as const;

// The core hands over the same object for both, so the deep comparison only runs for other callers.
function sameResource(a: StoredResource, b: StoredResource): boolean {
  if (a === b) return true;
  return META_FIELDS.every((field) => a[field] === b[field]) && (a.resource === b.resource || jsonEqual(a.resource, b.resource));
}

/**
 * Every store calls this before touching storage, so a malformed commit fails with the same
 * MalformedCommitError on every backend, including the memory store tests run against.
 */
export function assertValidCommit(commit: Commit): void {
  if (commit.entries.length === 0) throw new MalformedCommitError('A commit needs at least one journal entry');

  const journal = new Map<string, UnclockedJournalEntry[]>();
  for (const entry of commit.entries) {
    const entries = journal.get(entry.resource.id);
    if (entries === undefined) journal.set(entry.resource.id, [entry]);
    else entries.push(entry);
  }

  const written = new Set<string>();
  for (const write of commit.resources) {
    const { id, expectedVersion, next } = write;
    if (written.has(id)) throw new MalformedCommitError(`The commit writes resource ${id} more than once`);
    written.add(id);
    if (next.id !== id) throw new MalformedCommitError(`The write for resource ${id} holds resource ${next.id}`);

    if (expectedVersion !== null && (!Number.isInteger(expectedVersion) || expectedVersion < 1)) {
      throw new MalformedCommitError(`The write for resource ${id} expects version ${expectedVersion}, not null or a positive integer`);
    }

    const entries = journal.get(id);
    if (entries === undefined) throw new MalformedCommitError(`The commit writes resource ${id} without a journal entry`);
    // Each entry is one write, so versions climb by one from the expected version and end at next.
    const base = expectedVersion ?? 0;
    entries.forEach((entry, i) => {
      if (entry.resource.version !== base + i + 1) {
        throw new MalformedCommitError(
          `Journal entry ${i + 1} for resource ${id} is at version ${entry.resource.version}, not ${base + i + 1}`,
        );
      }
    });
    if (!sameResource(entries.at(-1)!.resource, next)) {
      throw new MalformedCommitError(`The last journal entry for resource ${id} does not match its write`);
    }
  }

  for (const id of journal.keys()) {
    if (!written.has(id)) {
      throw new MalformedCommitError(`A journal entry names resource ${id}, which the commit does not write`);
    }
  }

  const keyed = commit.idempotency;
  if (keyed === undefined) return;
  const created = commit.resources.find((write) => write.id === keyed.id && write.expectedVersion === null);
  if (created === undefined) {
    throw new MalformedCommitError(`Idempotency key ${keyed.key} names resource ${keyed.id}, which the commit does not create`);
  }
  if (journal.get(keyed.id)![0]!.resource.ownerId !== keyed.ownerId) {
    throw new MalformedCommitError(`Idempotency key ${keyed.key} records an owner the created resource does not have`);
  }
}
