import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';
import { runStoreConformance } from 'etchd-base/conformance';
import { fromPg } from '../src/client.ts';
import { createPostgresStore } from '../src/store.ts';

const connectionString = inject('databaseUrl');
const schema = readFileSync(new URL('../sql/schema.sql', import.meta.url), 'utf8');
const pool = new pg.Pool({ connectionString, max: 20 });

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS etchd_resources, etchd_journal, etchd_clock, etchd_idempotency');
  await pool.query(schema);
});

afterAll(() => pool.end());

async function freshStore() {
  await pool.query('TRUNCATE etchd_resources, etchd_journal, etchd_idempotency');
  await pool.query('UPDATE etchd_clock SET last_clock = 0');
  return createPostgresStore(fromPg(pool));
}

runStoreConformance({ name: 'postgres store', create: freshStore, describe, it });

describe('postgres schema', () => {
  it('can be applied again without changing anything', async () => {
    const store = await freshStore();
    await pool.query(schema);
    expect(await store.maxClock()).toBe(0n);
  });
});
