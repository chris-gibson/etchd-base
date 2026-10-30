import { compareIds } from './canonical.ts';
import type {
  Commit,
  CommitResult,
  IdempotencyRecord,
  JournalEntry,
  Store,
  StoredResource,
} from './types.ts';

const keyOf = (type: string, id: string) => `${type}\u0000${id}`;

/**
 * A store held in process memory, for tests and local development. Each commit runs
 * without awaiting, so it applies as one step and commit order is clock order.
 */
export function createMemoryStore(): Store {
  const resources = new Map<string, StoredResource>();
  const idempotency = new Map<string, IdempotencyRecord>();
  const journal: JournalEntry[] = [];
  let clock = 0n;

  function check(commit: Commit): CommitResult | undefined {
    for (const write of commit.resources) {
      const actual = resources.get(keyOf(write.type, write.id))?.version ?? null;
      if (actual !== write.expectedVersion) {
        return { ok: false, conflict: { kind: 'version', type: write.type, id: write.id, actual } };
      }
    }
    const record = commit.idempotency;
    if (record !== undefined && idempotency.has(keyOf(record.type, record.key))) {
      return { ok: false, conflict: { kind: 'idempotency', type: record.type, key: record.key } };
    }
    return undefined;
  }

  return {
    async get(type, id) {
      const stored = resources.get(keyOf(type, id));
      return stored === undefined ? null : structuredClone(stored);
    },

    async getMany(type, ids) {
      return ids.flatMap((id) => {
        const stored = resources.get(keyOf(type, id));
        return stored === undefined ? [] : [structuredClone(stored)];
      });
    },

    async listByOwner(type, ownerId, page = {}) {
      const matches = [...resources.values()]
        .filter(
          (stored) =>
            stored.type === type &&
            stored.ownerId === ownerId &&
            !stored.deleted &&
            (page.after === undefined || compareIds(stored.id, page.after) > 0),
        )
        .sort((a, b) => compareIds(a.id, b.id));
      return structuredClone(page.limit === undefined ? matches : matches.slice(0, page.limit));
    },

    async getIdempotency(type, key) {
      const record = idempotency.get(keyOf(type, key));
      return record === undefined ? null : { ...record };
    },

    async commit(commit) {
      const rejected = check(commit);
      if (rejected !== undefined) return rejected;

      for (const write of commit.resources) {
        resources.set(keyOf(write.type, write.id), structuredClone(write.next));
      }
      if (commit.idempotency !== undefined) {
        idempotency.set(keyOf(commit.idempotency.type, commit.idempotency.key), { ...commit.idempotency });
      }
      const entries = commit.entries.map((entry) => ({ clock: ++clock, ...structuredClone(entry) }));
      journal.push(...entries);
      return { ok: true, entries: structuredClone(entries) };
    },

    async readJournal(type, afterClock, limit) {
      const start = journal.findIndex((entry) => entry.clock > afterClock);
      if (start === -1) return [];
      const found: JournalEntry[] = [];
      for (let i = start; i < journal.length && found.length < limit; i++) {
        if (journal[i]!.resource.type === type) found.push(journal[i]!);
      }
      return structuredClone(found);
    },

    async maxClock() {
      return clock;
    },
  };
}
