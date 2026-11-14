import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { generatedModule } from '../scripts/embed-sql.ts';
import { createLibsqlStore } from '../src/store.ts';
import { database } from './database.ts';
import { CommitTooLargeError, type StoredResource } from 'etchd-base';
const db = database();
afterAll(() => db.close());
describe('libSQL schema and batch behavior', () => {
  it('creates all tables, repairs a missing table, and preserves rows', async () => {
    const store = await db.freshStore();
    await db.driver.execute(`insert into "Journal" values (1, 'now', '{}', '{}')`);
    await db.driver.execute('drop table "IdempotentResources"');
    await createLibsqlStore(db.client);
    expect(await store.getIdempotency('missing')).toBeNull();
    expect(await store.maxClock()).toBe(1n);
    const { rows } = await db.driver.execute(`select name from sqlite_master where type='table'`);
    expect(rows.map((r) => r.name).sort()).toEqual(['CommitGuard', 'IdempotentResources', 'Journal', 'Resources']);
  });
  it('leaves schema management to the caller', async () => {
    await db.reset();
    const store = await createLibsqlStore(db.client, { createSchema: false });
    await expect(store.maxClock()).rejects.toThrow();
  });
  it('embeds the checked in SQL exactly', () => {
    const sql = readFileSync(new URL('../sql/schema.sql', import.meta.url), 'utf8');
    expect(readFileSync(new URL('../src/schema.generated.ts', import.meta.url), 'utf8')).toBe(generatedModule(sql));
  });
  it('rolls the entire batch back on both primary-key and guard failures', async () => {
    await db.freshStore();
    await db.driver.execute(`insert into "CommitGuard" select 1 where 0`);
    for (const sql of [
      'insert into "CommitGuard" values (0)',
      'update "Resources" set version=2 where id=\'missing\';',
    ]) {
      const statements = [
        {
          sql: `insert into "Journal" values (1, 'now', '{}', '{}')`,
          args: [],
        },
        { sql, args: [] },
      ];
      if (sql.startsWith('update'))
        statements.push({
          sql: 'insert into "CommitGuard" select 0 where changes()=0',
          args: [],
        });
      await expect(db.client.batch(statements)).rejects.toMatchObject({
        statementIndex: sql.startsWith('update') ? 2 : 1,
      });
      expect((await db.driver.execute('select * from "Journal"')).rows).toHaveLength(0);
      expect((await db.driver.execute('select * from "CommitGuard"')).rows).toHaveLength(0);
    }
  });
  it('keeps clocks exact beyond the JavaScript safe integer', async () => {
    const store = await db.freshStore();
    await db.driver.execute({
      sql: `insert into "Journal" values (cast(? as integer), 'now', '{}', '{}')`,
      args: ['9007199254740993'],
    });
    expect(await store.maxClock()).toBe(9007199254740993n);
    expect((await store.readJournal(9007199254740992n, 1))[0]!.clock).toBe(9007199254740993n);
  });
  it('rejects oversized batches before sending any statement', async () => {
    await db.freshStore();
    let sent = false;
    const store = await createLibsqlStore(
      {
        ...db.client,
        async batch(statements) {
          sent = true;
          return db.client.batch(statements);
        },
      },
      { createSchema: false, maxBatchBytes: 1 },
    );
    const resource: StoredResource = {
      id: 'large',
      ownerId: 'owner',
      version: 1,
      deleted: false,
      action: 'CREATED',
      createdAt: 'now',
      updatedAt: 'now',
      updatedBy: 'actor',
      resource: {},
    };
    await expect(
      store.commit({
        resources: [{ id: resource.id, expectedVersion: null, next: resource }],
        entries: [{ createdAt: 'now', resource, meta: { commitId: 'large' } }],
      }),
    ).rejects.toBeInstanceOf(CommitTooLargeError);
    expect(sent).toBe(false);
    expect(await store.maxClock()).toBe(0n);
  });
});
