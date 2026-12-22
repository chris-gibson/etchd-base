import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'vitest';
import { runStoreConformance } from 'etchd-base/conformance';
import { fromNodeSqlite, createSqliteStore } from '../src/index.ts';
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
runStoreConformance({
  name: 'node sqlite',
  describe,
  it,
  create: () => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    return createSqliteStore(fromNodeSqlite(db));
  },
  createAtClock: async (lastClock) => {
    const db = new DatabaseSync(':memory:');
    databases.push(db);
    const store = await createSqliteStore(fromNodeSqlite(db));
    db.exec(`insert into "Journal" values (${lastClock}, 'time', '{}', '{}')`);
    return store;
  },
});
