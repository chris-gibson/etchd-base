import { Database } from 'bun:sqlite';
import { afterEach, describe, it, expect } from 'bun:test';
import { runStoreConformance } from 'etchd-base/conformance';
import { fromBunSqlite, createSqliteStore } from '../src/index.ts';
const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
runStoreConformance({
  name: 'bun sqlite',
  describe,
  it,
  create: () => {
    const db = new Database(':memory:');
    databases.push(db);
    return createSqliteStore(fromBunSqlite(db));
  },
  createAtClock: async (lastClock) => {
    const db = new Database(':memory:');
    databases.push(db);
    const store = await createSqliteStore(fromBunSqlite(db));
    db.run(`insert into "Journal" values (${lastClock}, 'time', '{}', '{}')`);
    return store;
  },
});

it('preserves clocks beyond safe integers on Bun', async () => {
  const db = new Database(':memory:');
  try {
    const store = await createSqliteStore(fromBunSqlite(db));
    db.run(`insert into "Journal" values (9007199254740993, 'time', '{}', '{}')`);
    const resource = {
      id: 'a',
      ownerId: 'owner',
      version: 1,
      deleted: false,
      action: 'CREATED',
      createdAt: '2026-01-02T03:04:05.678Z',
      updatedAt: '2026-01-02T03:04:05.678Z',
      updatedBy: 'actor',
      resource: {},
    };
    const result = await store.commit({
      resources: [{ id: 'a', expectedVersion: null, next: resource }],
      entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource, meta: { commitId: 'commit' } }],
    });
    expect(result.ok && result.entries[0]!.clock).toBe(9007199254740994n);
    expect(await store.maxClock()).toBe(9007199254740994n);
    expect((await store.readJournal(9007199254740993n, 10))[0]!.clock).toBe(9007199254740994n);
  } finally {
    db.close();
  }
});
