import { canonicalJson } from '../canonical.ts';
import { MAX_CLOCK } from '../commit.ts';
import { MalformedCommitError, StoreError } from '../errors.ts';
import type { Commit, CommitResult, JournalEntry, Store, StoredResource, UnclockedJournalEntry } from '../types.ts';

export type ConformanceOptions = {
  /** Returns a store over an empty database. Called once per test. */
  create: () => Store | Promise<Store>;
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void>) => void;
  name?: string;
  /**
   * Returns a store over an empty database whose journal already ends at `lastClock`. Lets the suite
   * check that a commit running past MAX_CLOCK fails with StoreError; without it that check is skipped.
   */
  createAtClock?: (lastClock: bigint) => Store | Promise<Store>;
  /** Commits fired at once in the visible-prefix test. */
  concurrentCommits?: number;
};

const CREATED_AT = '2026-03-04T05:06:07.089Z';
// Built from its code point so the file never contains the raw character, which editors flag.
const LINE_SEPARATOR = String.fromCodePoint(0x2028);

let commitSequence = 0;

function resource(id: string, ownerId: string, version = 1, body: unknown = { version }): StoredResource {
  return {
    id,
    ownerId,
    version,
    deleted: false,
    action: version === 1 ? 'CREATED' : 'UPDATED',
    createdAt: CREATED_AT,
    updatedAt: new Date(Date.parse(CREATED_AT) + version * 1000).toISOString(),
    updatedBy: 'conformance-actor',
    resource: body,
  };
}

function entryFor(next: StoredResource, commitId = `commit-${++commitSequence}`): UnclockedJournalEntry {
  return { createdAt: next.updatedAt, resource: next, meta: { commitId, actor: 'conformance-actor' } };
}

function creating(...records: StoredResource[]): Commit {
  const commitId = `commit-${++commitSequence}`;
  return {
    resources: records.map((next) => ({ id: next.id, expectedVersion: null, next })),
    entries: records.map((next) => entryFor(next, commitId)),
  };
}

function updating(current: StoredResource, next: StoredResource): Commit {
  return {
    resources: [{ id: next.id, expectedVersion: current.version, next }],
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

async function rejectsAsMalformed(store: Store, commit: Commit, what: string): Promise<void> {
  let thrown: unknown;
  try {
    await store.commit(commit);
  } catch (error) {
    thrown = error;
  }
  // instanceof matches by error code, so a subclass, or a store built against another copy of etchd-base, passes.
  if (!(thrown instanceof MalformedCommitError)) {
    fail(`${what} should throw MalformedCommitError, got ${thrown === undefined ? 'a result' : String(thrown)}`);
  }
}

async function readAll(store: Store): Promise<JournalEntry[]> {
  const all: JournalEntry[] = [];
  for (let after = 0n; ; ) {
    const batch = await store.readJournal(after, 100);
    if (batch.length === 0) return all;
    all.push(...batch);
    after = batch.at(-1)!.clock;
  }
}

function increasing(clocks: bigint[], what: string): void {
  clocks.forEach((clock, i) => {
    if (clock <= (i === 0 ? 0n : clocks[i - 1]!)) {
      fail(`${what}: clocks ${clocks.join(', ')} do not strictly increase from 1 or more`);
    }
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
      same(await store.readJournal(0n, 10), [], 'journal of an empty store');
      same(await store.get('missing'), null, 'get of a missing resource');
      same(await store.getIdempotency('missing'), null, 'getIdempotency of a missing key');
    });

    it('commits a create with its journal entry and idempotency record', async () => {
      const store = await create();
      const next = resource('one', 'owner-a');
      const record = { key: 'key-1', id: 'one', ownerId: 'owner-a', requestHash: 'hash-1' };
      const entries = committed(await store.commit({ ...creating(next), idempotency: record }), 'a create');

      same(entries.length, 1, 'entries returned');
      same(
        { ...entries[0], clock: undefined },
        { ...entryFor(next, entries[0]!.meta.commitId), clock: undefined },
        'returned entry',
      );
      same(await store.get('one'), next, 'stored resource');
      same(await readAll(store), entries, 'journal');
      same(await store.getIdempotency('key-1'), record, 'idempotency record');
      same(await store.maxClock(), entries[0]!.clock, 'maxClock after one commit');
    });

    it('writes nothing when any precondition fails', async () => {
      const store = await create();
      const first = resource('first', 'owner-a');
      committed(await store.commit(creating(first)), 'the seed');

      const result = await store.commit({
        resources: [
          { id: 'second', expectedVersion: null, next: resource('second', 'owner-a') },
          { id: 'first', expectedVersion: 7, next: resource('first', 'owner-a', 8) },
        ],
        entries: [entryFor(resource('second', 'owner-a')), entryFor(resource('first', 'owner-a', 8))],
        idempotency: { key: 'atomic', id: 'second', ownerId: 'owner-a', requestHash: 'h' },
      });

      same(result, { ok: false, conflict: { kind: 'version', id: 'first', actual: 1 } }, 'conflict');
      same(await store.get('second'), null, 'resource from the rejected commit');
      same(await store.get('first'), first, 'resource the rejected commit tried to update');
      same((await readAll(store)).length, 1, 'journal entries after the rejected commit');
      same(await store.getIdempotency('atomic'), null, 'idempotency record from the rejected commit');
    });

    it('rejects a create on an existing id', async () => {
      const store = await create();
      committed(await store.commit(creating(resource('taken', 'owner-a'))), 'the seed');
      same(
        await store.commit(creating(resource('taken', 'owner-b'))),
        { ok: false, conflict: { kind: 'version', id: 'taken', actual: 1 } },
        'second create',
      );
    });

    it('rejects an update to a resource that does not exist', async () => {
      const store = await create();
      same(
        await store.commit(updating(resource('ghost', 'owner-a'), resource('ghost', 'owner-a', 2))),
        { ok: false, conflict: { kind: 'version', id: 'ghost', actual: null } },
        'update of a missing resource',
      );
      same((await readAll(store)).length, 0, 'journal entries');
    });

    it('rejects a reused idempotency key and writes nothing', async () => {
      const store = await create();
      const record = { key: 'once', id: 'a', ownerId: 'owner-a', requestHash: 'h' };
      committed(await store.commit({ ...creating(resource('a', 'owner-a')), idempotency: record }), 'the seed');

      const result = await store.commit({ ...creating(resource('b', 'owner-a')), idempotency: { ...record, id: 'b' } });
      same(result, { ok: false, conflict: { kind: 'idempotency', key: 'once' } }, 'conflict');
      same(await store.get('b'), null, 'resource from the rejected commit');
      same(await store.getIdempotency('once'), record, 'original idempotency record');
    });

    it('reports a version conflict before an idempotency conflict', async () => {
      const store = await create();
      const record = { key: 'both', id: 'kept', ownerId: 'owner-a', requestHash: 'h' };
      committed(await store.commit({ ...creating(resource('kept', 'owner-a')), idempotency: record }), 'the seed');

      same(
        await store.commit({ ...creating(resource('kept', 'owner-a')), idempotency: record }),
        { ok: false, conflict: { kind: 'version', id: 'kept', actual: 1 } },
        'a commit failing both checks',
      );
    });

    it('reports one of the stale writes when several fail', async () => {
      const store = await create();
      committed(await store.commit(creating(resource('left', 'owner-a'), resource('right', 'owner-a'))), 'the seed');

      const result = await store.commit({
        resources: [
          { id: 'right', expectedVersion: 5, next: resource('right', 'owner-a', 6) },
          { id: 'left', expectedVersion: 5, next: resource('left', 'owner-a', 6) },
        ],
        entries: [entryFor(resource('right', 'owner-a', 6)), entryFor(resource('left', 'owner-a', 6))],
      });
      if (result.ok || result.conflict.kind !== 'version' || !['left', 'right'].includes(result.conflict.id)) {
        fail(`a commit with two stale writes should report either one, got ${stable(result)}`);
      }
      same(result.conflict.actual, 1, 'actual version of the reported write');
      same((await readAll(store)).length, 2, 'journal entries after the rejected commit');
    });

    it('rejects a malformed commit with MalformedCommitError and writes nothing', async () => {
      const store = await create();
      committed(await store.commit(creating(resource('existing', 'owner-a'))), 'the seed');
      const fresh = resource('fresh', 'owner-a');
      const key = { key: 'malformed', id: 'fresh', ownerId: 'owner-a', requestHash: 'h' };

      await rejectsAsMalformed(store, { resources: [], entries: [] }, 'a commit with no entries');
      await rejectsAsMalformed(
        store,
        { resources: [{ id: 'fresh', expectedVersion: null, next: fresh }], entries: [] },
        'a resource write with no journal entry',
      );
      await rejectsAsMalformed(
        store,
        {
          resources: [
            { id: 'fresh', expectedVersion: null, next: fresh },
            { id: 'fresh', expectedVersion: null, next: fresh },
          ],
          entries: [entryFor(fresh)],
        },
        'two writes to one resource',
      );
      await rejectsAsMalformed(
        store,
        { resources: [{ id: 'fresh', expectedVersion: null, next: resource('other', 'owner-a') }], entries: [entryFor(fresh)] },
        'a write whose resource has another id',
      );
      await rejectsAsMalformed(
        store,
        { ...creating(fresh), entries: [entryFor(fresh), entryFor(resource('stray', 'owner-a'))] },
        'a journal entry with no resource write',
      );
      await rejectsAsMalformed(store, { ...creating(fresh), idempotency: { ...key, id: 'elsewhere' } }, 'a key naming an unwritten resource');
      await rejectsAsMalformed(
        store,
        { ...updating(resource('existing', 'owner-a'), resource('existing', 'owner-a', 2)), idempotency: { ...key, id: 'existing' } },
        'a key naming a resource the commit updates',
      );
      await rejectsAsMalformed(store, { ...creating(fresh), idempotency: { ...key, ownerId: 'owner-b' } }, 'a key recording another owner');
      await rejectsAsMalformed(
        store,
        { resources: [{ id: 'fresh', expectedVersion: 0, next: fresh }], entries: [entryFor(fresh)] },
        'a write expecting version 0',
      );
      const fractional = resource('fresh', 'owner-a', 1.5);
      await rejectsAsMalformed(
        store,
        { resources: [{ id: 'fresh', expectedVersion: 0.5, next: fractional }], entries: [entryFor(fractional)] },
        'a write expecting a fractional version',
      );
      await rejectsAsMalformed(
        store,
        updating(resource('existing', 'owner-a', 5), resource('existing', 'owner-a', 3)),
        'a write whose version does not follow its expected version',
      );
      await rejectsAsMalformed(
        store,
        { resources: [{ id: 'fresh', expectedVersion: null, next: fresh }], entries: [entryFor(resource('fresh', 'owner-b'))] },
        'a last journal entry that differs from its write',
      );

      const bodies: [string, unknown][] = [
        ['a NUL in the body', { nested: ['a\0b'] }],
        ['a NUL in a body key', { 'a\0b': 1 }],
        ['a lone surrogate in the body', { text: 'a\ud800b' }],
        ['a body that is not JSON', { big: 1n }],
      ];
      for (const [what, body] of bodies) await rejectsAsMalformed(store, creating(resource('fresh', 'owner-a', 1, body)), what);
      await rejectsAsMalformed(store, creating({ ...fresh, resource: undefined }), 'no body');
      const fields: [string, Partial<StoredResource>][] = [
        ['a NUL in the owner', { ownerId: 'a\0b' }],
        ['an empty owner', { ownerId: '' }],
        ['an owner too long to index', { ownerId: 'o'.repeat(256) }],
        ['a lone surrogate in updatedBy', { updatedBy: '\udc00' }],
        ['a time that is not ISO 8601 UTC with milliseconds', { updatedAt: '2026-03-04T05:06:07Z' }],
      ];
      for (const [what, change] of fields) await rejectsAsMalformed(store, creating({ ...fresh, ...change }), what);
      await rejectsAsMalformed(
        store,
        { ...creating(fresh), entries: [{ ...entryFor(fresh), meta: { commitId: 'c', correlationId: 'a\0b' } }] },
        'a NUL in the journal meta',
      );
      await rejectsAsMalformed(store, { ...creating(fresh), idempotency: { ...key, key: 'a\0b' } }, 'a NUL in the key');

      same(await store.get('fresh'), null, 'resource from the malformed commits');
      same((await store.get('existing'))?.version, 1, 'resource a malformed commit tried to update');
      same((await readAll(store)).length, 1, 'journal entries after the malformed commits');
      same(await store.getIdempotency('malformed'), null, 'idempotency record from the malformed commits');
    });

    it('applies several journal entries for one resource write, in order', async () => {
      const store = await create();
      committed(await store.commit(creating(resource('chain', 'owner-a'))), 'the seed');

      const versions = [2, 3, 4].map((version) => resource('chain', 'owner-a', version, { version }));
      const entries = committed(
        await store.commit({
          resources: [{ id: 'chain', expectedVersion: 1, next: versions.at(-1)! }],
          entries: versions.map((next) => entryFor(next, 'chained')),
        }),
        'a chained commit',
      );

      increasing(entries.map((entry) => entry.clock), 'chained entries');
      same(entries.map((entry) => entry.resource.version), [2, 3, 4], 'versions in entry order');
      same(await store.get('chain'), versions.at(-1), 'stored resource');
      same((await readAll(store)).slice(1), entries, 'journal');
    });

    it('hands out increasing clocks across commits', async () => {
      const store = await create();
      const clocks: bigint[] = [];
      for (const id of ['a', 'b', 'c']) {
        clocks.push(...committed(await store.commit(creating(resource(id, 'owner-a'))), id).map((entry) => entry.clock));
      }
      increasing(clocks, 'clocks across commits');
      same((await readAll(store)).map((entry) => entry.clock), clocks, 'journal');
      same((await store.readJournal(clocks[0]!, 1)).map((entry) => entry.clock), [clocks[1]], 'a page after the first clock');
      same(await store.maxClock(), clocks.at(-1), 'maxClock');
    });

    it('never lets a polling reader skip an entry while commits run concurrently', async () => {
      const store = await create();
      let writing = true;
      const seen: bigint[] = [];
      const reader = (async () => {
        for (let after = 0n; ; ) {
          const finalPass = !writing;
          const batch = await store.readJournal(after, 50);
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

    const { createAtClock } = options;
    if (createAtClock !== undefined) {
      it('fails a commit that would run past MAX_CLOCK with StoreError and writes nothing', async () => {
        const store = await createAtClock(MAX_CLOCK - 1n);
        same(await store.maxClock(), MAX_CLOCK - 1n, 'maxClock of a store created near the limit');

        let thrown: unknown;
        try {
          await store.commit(creating(resource('first', 'owner-a'), resource('second', 'owner-a')));
        } catch (error) {
          thrown = error;
        }
        if (!(thrown instanceof StoreError)) {
          fail(`a commit past MAX_CLOCK should throw StoreError, got ${thrown === undefined ? 'a result' : String(thrown)}`);
        }
        same(await store.get('first'), null, 'first resource from the commit past MAX_CLOCK');
        same(await store.get('second'), null, 'second resource from the commit past MAX_CLOCK');
        same(await store.maxClock(), MAX_CLOCK - 1n, 'maxClock after the commit past MAX_CLOCK');

        const last = committed(await store.commit(creating(resource('last', 'owner-a'))), 'the commit ending at MAX_CLOCK');
        same(last[0]!.clock, MAX_CLOCK, 'clock of the last commit');
        same(await store.maxClock(), MAX_CLOCK, 'maxClock at the limit');
      });
    }

    it('reads by id, by ids and by owner', async () => {
      const store = await create();
      const ids = ['b', 'a', 'é', 'B', 'z', 'gone'];
      committed(
        await store.commit(creating(...ids.map((id) => resource(id, 'owner-a')), resource('other', 'owner-b'))),
        'the seed',
      );
      const gone = resource('gone', 'owner-a');
      committed(
        await store.commit(updating(gone, { ...resource('gone', 'owner-a', 2), deleted: true, action: 'DELETED' })),
        'a delete',
      );

      same((await store.get('gone'))?.deleted, true, 'get of a soft-deleted resource');
      same(
        (await store.getMany(['a', 'missing', 'other'])).map((stored) => stored.id).sort(),
        ['a', 'other'],
        'getMany',
      );

      const ownerA = (page?: { after?: string; limit?: number }) =>
        store.listByOwner('owner-a', page).then((rows) => rows.map((stored) => stored.id));
      same(await ownerA(), ['B', 'a', 'b', 'z', 'é'], 'listByOwner in code point order, without deleted resources');
      same(await ownerA({ limit: 2 }), ['B', 'a'], 'listByOwner with a limit');
      same(await ownerA({ after: 'a', limit: 2 }), ['b', 'z'], 'listByOwner after an id');
      same(await ownerA({ after: 'é' }), [], 'listByOwner after the last id');

      const z = resource('z', 'owner-a');
      committed(await store.commit(updating(z, resource('z', 'owner-b', 2))), 'an owner change');
      same(await ownerA(), ['B', 'a', 'b', 'é'], 'listByOwner of the previous owner');
      same(
        (await store.listByOwner('owner-b')).map((stored) => stored.id),
        ['other', 'z'],
        'listByOwner of the new owner',
      );
    });

    it('keeps bodies as JSON', async () => {
      const store = await create();
      const body = { at: new Date(CREATED_AT), dropped: undefined, literal: '\\u0000 \\ud800' };
      committed(await store.commit(creating(resource('json', 'owner-a', 1, body))), 'a body holding a Date');
      for (const stored of [await store.get('json'), (await readAll(store))[0]!.resource]) {
        const { at } = stored!.resource as { at: unknown };
        if (typeof at !== 'string') fail(`a Date in a body should come back as a string, got ${typeof at}`);
        same(stored!.resource, { at: CREATED_AT, literal: body.literal }, 'body');
      }
    });

    it('round-trips large and unusual resources unchanged', async () => {
      const store = await create();
      const body = {
        text: `héllo wörld 😀 日本語 ${LINE_SEPARATOR} "quoted" \\ backslash \t tab`,
        large: 'x'.repeat(512 * 1024),
        nested: { list: [1, 2.5, -3, true, null, { key: 'value' }], empty: {}, emptyList: [] },
        numbers: { big: 1e21, small: -0.000123, max: Number.MAX_SAFE_INTEGER },
        'ключ': 'unicode key',
      };
      const next = { ...resource('unusual', 'owner-ü'), impersonatedBy: 'support-agent', resource: body };
      const entries = committed(await store.commit(creating(next)), 'an unusual resource');

      same(await store.get('unusual'), next, 'stored resource');
      same((await readAll(store))[0], entries[0], 'journal entry');
    });
  });
}
