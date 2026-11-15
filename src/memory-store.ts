import { compareIds } from './canonical.ts';
import { assertClocksAvailable, assertValidCommit, MAX_CLOCK } from './commit.ts';
import type { Commit, CommitResult, IdempotencyRecord, JournalEntry, Store, StoredResource } from './types.ts';

export type MemoryStoreOptions = {
  /**
   * For tests that need a store near MAX_CLOCK: the journal starts with one placeholder entry at this
   * clock, as a database seeded with a row there would, so maxClock and readJournal agree. 0 to MAX_CLOCK.
   */
  lastClock?: bigint;
};

/**
 * A store held in process memory, for tests and local development. Each commit runs
 * without awaiting, so it applies as one step and commit order is clock order.
 */
export function createMemoryStore(options: MemoryStoreOptions = {}): Store {
  const resources = new Map<string, StoredResource>();
  const idempotency = new Map<string, IdempotencyRecord>();
  const journal: JournalEntry[] = [];
  let clock = options.lastClock ?? 0n;
  if (clock < 0n || clock > MAX_CLOCK) throw new RangeError(`lastClock must be from 0 to ${MAX_CLOCK}, got ${clock}`);
  if (clock > 0n) {
    journal.push({ clock, createdAt: new Date(0).toISOString(), resource: {} as StoredResource, meta: { commitId: 'seed' } });
  }

  function check(commit: Commit): CommitResult | undefined {
    for (const write of commit.resources) {
      const actual = resources.get(write.id)?.version ?? null;
      if (actual !== write.expectedVersion) {
        return { ok: false, conflict: { kind: 'version', id: write.id, actual } };
      }
    }
    const record = commit.idempotency;
    if (record !== undefined && idempotency.has(record.key)) {
      return { ok: false, conflict: { kind: 'idempotency', key: record.key } };
    }
    return undefined;
  }

  return {
    async get(id) {
      const stored = resources.get(id);
      return stored === undefined ? null : structuredClone(stored);
    },

    async getMany(ids) {
      return ids.flatMap((id) => {
        const stored = resources.get(id);
        return stored === undefined ? [] : [structuredClone(stored)];
      });
    },

    async listByOwner(ownerId, page = {}) {
      const matches = [...resources.values()]
        .filter(
          (stored) =>
            stored.ownerId === ownerId &&
            !stored.deleted &&
            (page.after === undefined || compareIds(stored.id, page.after) > 0),
        )
        .sort((a, b) => compareIds(a.id, b.id));
      return structuredClone(page.limit === undefined ? matches : matches.slice(0, page.limit));
    },

    async getIdempotency(key) {
      const record = idempotency.get(key);
      return record === undefined ? null : { ...record };
    },

    async commit(commit) {
      assertValidCommit(commit);
      const rejected = check(commit);
      if (rejected !== undefined) return rejected;
      assertClocksAvailable(clock, commit.entries.length);

      for (const write of commit.resources) resources.set(write.id, structuredClone(write.next));
      if (commit.idempotency !== undefined) idempotency.set(commit.idempotency.key, { ...commit.idempotency });
      const entries = commit.entries.map((entry) => ({ clock: ++clock, ...structuredClone(entry) }));
      journal.push(...entries);
      return { ok: true, entries: structuredClone(entries) };
    },

    async readJournal(afterClock, limit) {
      return structuredClone(journal.filter((entry) => entry.clock > afterClock).slice(0, limit));
    },

    async maxClock() {
      return clock;
    },
  };
}
