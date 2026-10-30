import { canonicalJson } from '../canonical.ts';
import type {
  Commit,
  CommitResult,
  JournalEntry,
  Store,
  StoredResource,
  UnclockedJournalEntry,
} from '../types.ts';

export type ConformanceOptions = {
  /** Returns a store over an empty database. Called once per test. */
  create: () => Store | Promise<Store>;
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>) => void;
  name?: string;
  /** Commits fired at once in the visible-prefix test. */
  concurrentCommits?: number;
};

const TYPE = 'conformance';
const OTHER_TYPE = 'conformance-other';
const CREATED_AT = '2026-03-04T05:06:07.089Z';

let commitSequence = 0;

function resource(
  id: string,
  ownerId: string,
  version = 1,
  body: unknown = { version },
  type = TYPE,
): StoredResource {
  return {
    id,
    ownerId,
    version,
    deleted: false,
    action: version === 1 ? 'CREATED' : 'UPDATED',
    createdAt: CREATED_AT,
    updatedAt: new Date(Date.parse(CREATED_AT) + version * 1000).toISOString(),
    updatedBy: 'conformance-actor',
    type,
    resource: body,
  };
}

function entryFor(next: StoredResource, commitId = `commit-${++commitSequence}`): UnclockedJournalEntry {
  return { createdAt: next.updatedAt, resource: next, meta: { commitId, actor: 'conformance-actor' } };
}

function creating(...stored: StoredResource[]): Commit {
  const commitId = `commit-${++commitSequence}`;
  return {
    resources: stored.map((next) => ({ type: next.type, id: next.id, expectedVersion: null, next })),
    entries: stored.map((next) => entryFor(next, commitId)),
  };
}

function updating(current: StoredResource, next: StoredResource): Commit {
  return {
    resources: [{ type: next.type, id: next.id, expectedVersion: current.version, next }],
    entries: [entryFor(next)],
  };
}

function fail(message: string): never {
  throw new Error(`Store conformance: ${message}`);
}

const stable = (value: unknown) =>
  canonicalJson(JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `${v}n` : v))));

function same(actual: unknown, expected: unknown, what: string): void {
  const a = stable(actual);
  const b = stable(expected);
  if (a !== b) fail(`${what}\n  expected: ${b.slice(0, 500)}\n  actual:   ${a.slice(0, 500)}`);
}

function committed(result: CommitResult, what: string): JournalEntry[] {
  if (!result.ok) fail(`${what} was rejected with ${stable(result.conflict)}`);
  return result.entries;
}

async function readAll(store: Store, type = TYPE): Promise<JournalEntry[]> {
  const all: JournalEntry[] = [];
  for (let after = 0n; ; ) {
    const batch = await store.readJournal(type, after, 100);
    if (batch.length === 0) return all;
    all.push(...batch);
    after = batch.at(-1)!.clock;
  }
}

function increasing(clocks: bigint[], what: string): void {
  clocks.forEach((clock, i) => {
    if (clock <= (i === 0 ? 0n : clocks[i - 1]!)) fail(`${what}: clocks ${clocks.join(', ')} do not strictly increase from 1 or more`);
  });
}

/** Registers the store contract's tests with the caller's test runner. */
export function runStoreConformance(options: ConformanceOptions): void {
  const { create, describe, it } = options;
  const concurrentCommits = options.concurrentCommits ?? 200;

  describe(`${options.name ?? 'store'} conformance`, () => {
    it('starts empty', async () => {
      const store = await create();
      same(await store.maxClock(), 0n, 'maxClock of an empty store');
      same(await store.readJournal(TYPE, 0n, 10), [], 'journal of an empty store');
      same(await store.get(TYPE, 'missing'), null, 'get of a missing resource');
      same(await store.getIdempotency(TYPE, 'missing'), null, 'getIdempotency of a missing key');
    });

    it('commits a create with its journal entry and idempotency record', async () => {
      const store = await create();
      const next = resource('one', 'owner-a');
      const record = { key: 'key-1', type: TYPE, id: 'one', requestHash: 'hash-1' };
      const entries = committed(await store.commit({ ...creating(next), idempotency: record }), 'a create');

      same(entries.length, 1, 'entries returned');
      same({ ...entries[0], clock: undefined }, { ...entryFor(next, entries[0]!.meta.commitId), clock: undefined }, 'returned entry');
      same(await store.get(TYPE, 'one'), next, 'stored resource');
      same(await readAll(store), entries, 'journal');
      same(await store.getIdempotency(TYPE, 'key-1'), record, 'idempotency record');
      same(await store.maxClock(), entries[0]!.clock, 'maxClock after one commit');
    });

    it('writes nothing when any precondition fails', async () => {
      const store = await create();
      const first = resource('first', 'owner-a');
      committed(await store.commit(creating(first)), 'the seed');

      const result = await store.commit({
        resources: [
          { type: TYPE, id: 'second', expectedVersion: null, next: resource('second', 'owner-a') },
          { type: TYPE, id: 'first', expectedVersion: 7, next: resource('first', 'owner-a', 8) },
        ],
        entries: [entryFor(resource('second', 'owner-a')), entryFor(resource('first', 'owner-a', 8))],
        idempotency: { key: 'atomic', type: TYPE, id: 'second', requestHash: 'h' },
      });

      same(result, { ok: false, conflict: { kind: 'version', type: TYPE, id: 'first', actual: 1 } }, 'conflict');
      same(await store.get(TYPE, 'second'), null, 'resource from the rejected commit');
      same(await store.get(TYPE, 'first'), first, 'resource the rejected commit tried to update');
      same((await readAll(store)).length, 1, 'journal entries after the rejected commit');
      same(await store.getIdempotency(TYPE, 'atomic'), null, 'idempotency record from the rejected commit');
    });

    it('rejects a create on an existing id', async () => {
      const store = await create();
      committed(await store.commit(creating(resource('taken', 'owner-a'))), 'the seed');
      same(
        await store.commit(creating(resource('taken', 'owner-b'))),
        { ok: false, conflict: { kind: 'version', type: TYPE, id: 'taken', actual: 1 } },
        'second create',
      );
    });

    it('rejects an update to a resource that does not exist', async () => {
      const store = await create();
      same(
        await store.commit(updating(resource('ghost', 'owner-a'), resource('ghost', 'owner-a', 2))),
        { ok: false, conflict: { kind: 'version', type: TYPE, id: 'ghost', actual: null } },
        'update of a missing resource',
      );
      same((await readAll(store)).length, 0, 'journal entries');
    });

    it('rejects a reused idempotency key and writes nothing', async () => {
      const store = await create();
      const record = { key: 'once', type: TYPE, id: 'a', requestHash: 'h' };
      committed(await store.commit({ ...creating(resource('a', 'owner-a')), idempotency: record }), 'the seed');

      const result = await store.commit({ ...creating(resource('b', 'owner-a')), idempotency: { ...record, id: 'b' } });
      same(result, { ok: false, conflict: { kind: 'idempotency', type: TYPE, key: 'once' } }, 'conflict');
      same(await store.get(TYPE, 'b'), null, 'resource from the rejected commit');
      same(await store.getIdempotency(TYPE, 'once'), record, 'original idempotency record');
    });

    it('scopes idempotency keys by type', async () => {
      const store = await create();
      committed(
        await store.commit({ ...creating(resource('a', 'owner-a')), idempotency: { key: 'k', type: TYPE, id: 'a', requestHash: 'h' } }),
        'first type',
      );
      committed(
        await store.commit({
          ...creating(resource('a', 'owner-a', 1, {}, OTHER_TYPE)),
          idempotency: { key: 'k', type: OTHER_TYPE, id: 'a', requestHash: 'h' },
        }),
        'same key and id under another type',
      );
    });

    it('applies several journal entries for one resource write, in order', async () => {
      const store = await create();
      const v1 = resource('chain', 'owner-a');
      committed(await store.commit(creating(v1)), 'the seed');

      const versions = [2, 3, 4].map((version) => resource('chain', 'owner-a', version, { version }));
      const entries = committed(
        await store.commit({
          resources: [{ type: TYPE, id: 'chain', expectedVersion: 1, next: versions.at(-1)! }],
          entries: versions.map((next) => entryFor(next, 'chained')),
        }),
        'a chained commit',
      );

      increasing(entries.map((entry) => entry.clock), 'chained entries');
      same(entries.map((entry) => entry.resource.version), [2, 3, 4], 'versions in entry order');
      same(await store.get(TYPE, 'chain'), versions.at(-1), 'stored resource');
      same((await readAll(store)).slice(1), entries, 'journal');
    });

    it('hands out increasing clocks across commits and keeps types apart', async () => {
      const store = await create();
      const clocks: bigint[] = [];
      for (const id of ['a', 'b', 'c']) {
        clocks.push(...committed(await store.commit(creating(resource(id, 'owner-a'))), id).map((entry) => entry.clock));
        committed(await store.commit(creating(resource(id, 'owner-a', 1, {}, OTHER_TYPE))), `${id} of another type`);
      }
      increasing(clocks, 'clocks across commits');
      same((await readAll(store)).map((entry) => entry.clock), clocks, 'journal of one type');
      same((await store.readJournal(TYPE, clocks[0]!, 1)).map((entry) => entry.clock), [clocks[1]], 'a page after the first clock');
      same(await store.maxClock(), (await readAll(store, OTHER_TYPE)).at(-1)!.clock, 'maxClock across types');
    });

    it('never lets a polling reader skip an entry while commits run concurrently', async () => {
      const store = await create();
      let writing = true;
      const seen: bigint[] = [];
      const reader = (async () => {
        for (let after = 0n; ; ) {
          const finalPass = !writing;
          const batch = await store.readJournal(TYPE, after, 50);
          for (const entry of batch) {
            if (entry.clock <= after) fail(`reader got clock ${entry.clock} after already reading ${after}`);
            seen.push(entry.clock);
            after = entry.clock;
          }
          if (batch.length === 0) {
            if (finalPass) return;
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        }
      })();

      const commits = await Promise.allSettled(
        Array.from({ length: concurrentCommits }, async (_, i) =>
          committed(await store.commit(creating(resource(`concurrent-${i}`, `owner-${i % 7}`))), `concurrent commit ${i}`),
        ),
      );
      writing = false;
      await reader;
      const failed = commits.find((outcome) => outcome.status === 'rejected');
      if (failed !== undefined) throw failed.reason;

      const journal = (await readAll(store)).map((entry) => entry.clock);
      same(journal.length, concurrentCommits, 'journal entries');
      same(seen, journal, 'clocks the polling reader saw, compared with the final journal');
    });

    it('never changes committed entries', async () => {
      const store = await create();
      for (let i = 0; i < 5; i++) committed(await store.commit(creating(resource(`early-${i}`, 'owner-a'))), 'early');
      const before = await readAll(store);
      for (let i = 0; i < 5; i++) {
        const current = resource(`early-${i}`, 'owner-a');
        committed(await store.commit(updating(current, resource(`early-${i}`, 'owner-a', 2))), 'later');
      }
      same((await readAll(store)).slice(0, before.length), before, 'earlier entries after more commits');
    });

    it('reads by id, by ids and by owner', async () => {
      const store = await create();
      const ids = ['b', 'a', 'é', 'B', 'z', 'gone'];
      committed(await store.commit(creating(...ids.map((id) => resource(id, 'owner-a')), resource('other', 'owner-b'))), 'the seed');
      const gone = resource('gone', 'owner-a');
      committed(await store.commit(updating(gone, { ...resource('gone', 'owner-a', 2), deleted: true, action: 'DELETED' })), 'a delete');

      same((await store.get(TYPE, 'gone'))?.deleted, true, 'get of a soft-deleted resource');
      same(
        (await store.getMany(TYPE, ['a', 'missing', 'other'])).map((stored) => stored.id).sort(),
        ['a', 'other'],
        'getMany',
      );

      const ownerA = (page?: { after?: string; limit?: number }) =>
        store.listByOwner(TYPE, 'owner-a', page).then((rows) => rows.map((stored) => stored.id));
      same(await ownerA(), ['B', 'a', 'b', 'z', 'é'], 'listByOwner in code point order, without deleted resources');
      same(await ownerA({ limit: 2 }), ['B', 'a'], 'listByOwner with a limit');
      same(await ownerA({ after: 'a', limit: 2 }), ['b', 'z'], 'listByOwner after an id');
      same(await ownerA({ after: 'é' }), [], 'listByOwner after the last id');

      const z = resource('z', 'owner-a');
      committed(await store.commit(updating(z, resource('z', 'owner-b', 2))), 'an owner change');
      same(await ownerA(), ['B', 'a', 'b', 'é'], 'listByOwner of the previous owner');
      same((await store.listByOwner(TYPE, 'owner-b')).map((stored) => stored.id), ['other', 'z'], 'listByOwner of the new owner');
      same(await store.listByOwner(OTHER_TYPE, 'owner-a'), [], 'listByOwner of another type');
    });

    it('round-trips large and unusual resources unchanged', async () => {
      const store = await create();
      const body = {
        text: 'héllo wörld 😀 日本語 \u2028 "quoted" \\ backslash \t tab',
        large: 'x'.repeat(512 * 1024),
        nested: { list: [1, 2.5, -3, true, null, { key: 'value' }], empty: {}, emptyList: [] },
        numbers: { big: 1e21, small: -0.000123, max: Number.MAX_SAFE_INTEGER },
        'ключ': 'unicode key',
      };
      const next = { ...resource('unusual', 'owner-ü'), impersonatedBy: 'support-agent', resource: body };
      const entries = committed(await store.commit(creating(next)), 'an unusual resource');

      same(await store.get(TYPE, 'unusual'), next, 'stored resource');
      same((await readAll(store))[0], entries[0], 'journal entry');
    });
  });
}
