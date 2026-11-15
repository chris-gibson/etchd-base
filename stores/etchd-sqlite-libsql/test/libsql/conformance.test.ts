import { afterAll, describe, it } from 'vitest';
import { runStoreConformance } from 'etchd-base/conformance';
import { database } from './database.ts';
const db = database();
afterAll(() => db.close());
runStoreConformance({
  name: 'libSQL store',
  create: db.freshStore,
  createAtClock: db.storeAtClock,
  describe,
  it,
});
