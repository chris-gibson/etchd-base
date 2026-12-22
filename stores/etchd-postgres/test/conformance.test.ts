import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { runStoreConformance } from 'etchd-base/conformance';
import { fromPg } from '../src/client.ts';
import { createPostgresStore } from '../src/store.ts';

const pool = new pg.Pool({ connectionString: inject('databaseUrl'), max: 20 });
const client = fromPg(pool);

const dropTables = () => pool.query('drop table if exists "Resources", "Journal", "IdempotentResources"');
const tablesExist = async () =>
  (
    await pool.query(
      `select to_regclass('"Resources"') is not null and to_regclass('"Journal"') is not null
         and to_regclass('"IdempotentResources"') is not null as exists`,
    )
  ).rows[0].exists;

beforeAll(dropTables);
afterAll(() => pool.end());

async function freshStore() {
  const store = await createPostgresStore(client);
  await pool.query('truncate "Resources", "Journal", "IdempotentResources"');
  return store;
}

async function storeAtClock(lastClock: bigint) {
  const store = await freshStore();
  await pool.query(`insert into "Journal" (clock, created_at, resource, meta) values ($1, now(), '{}', '{}')`, [
    lastClock.toString(),
  ]);
  return store;
}

runStoreConformance({ name: 'postgres store', create: freshStore, createAtClock: storeAtClock, describe, it });

describe('postgres schema', () => {
  it('is created when the store is created', async () => {
    await dropTables();
    const store = await createPostgresStore(client);
    expect(await tablesExist()).toBe(true);
    expect(await store.get('missing')).toBeNull();
  });

  it('is created once when several stores start at the same time', async () => {
    await dropTables();
    await Promise.all(Array.from({ length: 8 }, () => createPostgresStore(client)));
    expect(await tablesExist()).toBe(true);
  });

  it('creates the IdempotentResources table when only the other two exist', async () => {
    await dropTables();
    await createPostgresStore(client);
    await pool.query('drop table "IdempotentResources"');
    expect(await tablesExist()).toBe(false);

    const store = await createPostgresStore(client);
    expect(await tablesExist()).toBe(true);
    expect(await store.getIdempotency('missing')).toBeNull();
  });

  it('leaves existing tables and their rows alone', async () => {
    await freshStore();
    await pool.query(
      `insert into "Journal" (clock, created_at, resource, meta) values (1, now(), '{}', '{}')`,
    );
    expect(await (await createPostgresStore(client)).maxClock()).toBe(1n);
  });

  it('is left to the caller when createSchema is false', async () => {
    await dropTables();
    const store = await createPostgresStore(client, { createSchema: false });
    await expect(store.maxClock()).rejects.toThrow(/does not exist/);
    expect(await tablesExist()).toBe(false);
  });
});
