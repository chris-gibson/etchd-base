import pg from 'pg';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { createNounService, defineResource, writeContext } from 'etchd-base';
import { fromPg } from '../src/client.ts';
import { createPostgresStore } from '../src/store.ts';

const connectionString = inject('databaseUrl');
const admin = new pg.Pool({ connectionString });

beforeAll(() => admin.query('drop table if exists "Resources", "Journal", "IdempotentResources"'));
afterAll(() => admin.end());

it('survives a connection dropped mid-transaction and keeps serving', async () => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  pool.on('error', () => {});
  const client = fromPg(pool);
  const dropped = client.transaction(async (tx) => {
    const [row] = await tx.query('select pg_backend_pid() as pid');
    const sleeping = tx.query('select pg_sleep(20)');
    await admin.query('select pg_terminate_backend($1)', [row!.pid]);
    await sleeping;
  });
  await expect(dropped).rejects.toThrow(/terminat/i);
  expect(await client.query('select 1 as one')).toEqual([{ one: 1 }]);
  await pool.end();
});

it('leaves no listener behind on a pooled connection', async () => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  const client = fromPg(pool);
  const listeners = async () => {
    const connection = await pool.connect();
    const count = connection.listenerCount('error');
    connection.release();
    return count;
  };
  const before = await listeners();
  for (let i = 0; i < 3; i++) await client.transaction((tx) => tx.query('select 1'));
  expect(await listeners()).toBe(before);
  await pool.end();
});

it('commits concurrently on a database that defaults to a stricter isolation level', async () => {
  const pool = new pg.Pool({ connectionString, options: '-c default_transaction_isolation=serializable' });
  const notes = createNounService({
    store: await createPostgresStore(fromPg(pool)),
    resource: defineResource<{ owner: string }>({ ownerId: (note) => note.owner }),
  });
  await writeContext.run({ actor: 'a' }, () =>
    Promise.all(Array.from({ length: 30 }, () => notes.create({ owner: 'a' }))),
  );
  expect(await notes.maxClock()).toBe(30n);
  await pool.end();
});
