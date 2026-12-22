import { jsonEqual } from './canonical.ts';
import { MalformedCommitError, StoreError } from './errors.ts';
import { identifierProblem, isStorableTime, jsonTextProblem, textProblem } from './storable.ts';
import type { Commit, StoredResource, UnclockedJournalEntry } from './types.ts';

/** The largest clock any store hands out, so every backend can hold it as a signed 64-bit integer. */
export const MAX_CLOCK = 2n ** 63n - 1n;

/**
 * A store calls this with the clock it would start after, or makes the same check atomically with its
 * journal insert and throws the same StoreError, so running out fails the same way everywhere.
 */
export function assertClocksAvailable(lastClock: bigint, count: number): void {
  if (lastClock + BigInt(count) > MAX_CLOCK) throw outOfClocksError();
}

/** For a store that checks the clock limit inside its own journal insert rather than through assertClocksAvailable. */
export function outOfClocksError(): StoreError {
  return new StoreError('The journal has run out of clocks');
}

/**
 * The one definition of a valid journal read, shared by NounService.readJournal (RangeError) and the
 * journal handler (400). Returns why the read is invalid, or undefined.
 */
export function journalReadProblem(afterClock: unknown, limit: unknown): string | undefined {
  if (typeof afterClock !== 'bigint') return `afterClock must be a bigint, got ${typeof afterClock}`;
  if (afterClock < 0n || afterClock > MAX_CLOCK) return `clock must be an integer from 0 to ${MAX_CLOCK}, got ${afterClock}`;
  return limitProblem(limit);
}

/**
 * The one rule for a page or journal limit, shared by every read the core checks. Kept below
 * MAX_SAFE_INTEGER so the core's limit + 1 lookahead stays exact and every backend can bind it.
 */
export function limitProblem(limit: unknown): string | undefined {
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) >= Number.MAX_SAFE_INTEGER) {
    return `limit must be a positive integer below ${Number.MAX_SAFE_INTEGER}, got ${String(limit)}`;
  }
  return undefined;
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

// Copies of one object stringify identically, so the native JSON.stringify settles the usual case and the
// key-order-insensitive canonical comparison only runs when the key order differs.
function sameResource(a: StoredResource, b: StoredResource): boolean {
  if (!META_FIELDS.every((field) => a[field] === b[field])) return false;
  return JSON.stringify(a.resource) === JSON.stringify(b.resource) || jsonEqual(a.resource, b.resource);
}

function assertStorable(entry: UnclockedJournalEntry): void {
  const { resource, meta } = entry;
  const reject = (what: string, problem: string | undefined) => {
    if (problem !== undefined) throw new MalformedCommitError(`The journal entry for resource ${resource.id}: ${what} ${problem}`);
  };
  reject('id', identifierProblem(resource.id));
  reject('ownerId', identifierProblem(resource.ownerId));
  reject('action', textProblem(resource.action));
  reject('updatedBy', textProblem(resource.updatedBy));
  reject('commitId', textProblem(meta.commitId));
  const optional = {
    impersonatedBy: resource.impersonatedBy,
    actor: meta.actor,
    correlationId: meta.correlationId,
    idempotencyKey: meta.idempotencyKey,
  };
  for (const [name, value] of Object.entries(optional)) reject(name, value === undefined ? undefined : textProblem(value));
  for (const [name, value] of [
    ['createdAt', entry.createdAt],
    ['resource createdAt', resource.createdAt],
    ['resource updatedAt', resource.updatedAt],
  ] as const) {
    reject(name, isStorableTime(value) ? undefined : `must be a time as Date.toISOString writes it, got ${String(value)}`);
  }

  let json: string | undefined;
  try {
    json = JSON.stringify(resource.resource);
  } catch (error) {
    reject('body', `cannot be written as JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (json === undefined) return reject('body', 'must be a JSON value');
  const problem = jsonTextProblem(json);
  if (problem !== undefined) reject(`body text at /${problem.path.join('/')}`, problem.message);
}

/**
 * Every store calls this before touching storage, so a malformed commit fails with the same
 * MalformedCommitError on every backend, including the memory store tests run against.
 */
export function assertValidCommit(commit: Commit): void {
  if (commit.entries.length === 0) throw new MalformedCommitError('A commit needs at least one journal entry');

  const journal = new Map<string, UnclockedJournalEntry[]>();
  for (const entry of commit.entries) {
    assertStorable(entry);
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

    const entries = journal.get(id);
    if (entries === undefined) throw new MalformedCommitError(`The commit writes resource ${id} without a journal entry`);
    // Safe integers only, through the last entry's version, so the version arithmetic below stays exact.
    if (
      expectedVersion !== null &&
      (!Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1 ||
        expectedVersion > Number.MAX_SAFE_INTEGER - entries.length)
    ) {
      throw new MalformedCommitError(
        `The write for resource ${id} expects version ${expectedVersion}, not null or a positive safe integer`,
      );
    }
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
  const keyProblem = identifierProblem(keyed.key) ?? textProblem(keyed.requestHash);
  if (keyProblem !== undefined) throw new MalformedCommitError(`The idempotency record's key or hash ${keyProblem}`);
  const created = commit.resources.find((write) => write.id === keyed.id && write.expectedVersion === null);
  if (created === undefined) {
    throw new MalformedCommitError(`Idempotency key ${keyed.key} names resource ${keyed.id}, which the commit does not create`);
  }
  if (journal.get(keyed.id)![0]!.resource.ownerId !== keyed.ownerId) {
    throw new MalformedCommitError(`Idempotency key ${keyed.key} records an owner the created resource does not have`);
  }
}
