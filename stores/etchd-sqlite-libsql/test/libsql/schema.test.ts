import { readFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { generatedModule } from '../../scripts/embed-sql.ts';
import { createSqliteStore } from '../../src/store.ts';
import { BatchRejected, fromLibsql } from '../../src/client.ts';
import { database } from './database.ts';
import { CommitTooLargeError, type StoredResource } from 'etchd-base';
const db = database();
afterAll(() => db.close());
describe('libSQL schema and batch behavior', () => {
  it('creates all tables, repairs a missing table, and preserves rows', async () => {
    const store = await db.freshStore();
    await db.driver.execute(`insert into "Journal" values (1, 'now', '{}', '{}')`);
    await db.driver.execute('drop table "IdempotentResources"');
    await createSqliteStore(db.client);
    expect(await store.getIdempotency('missing')).toBeNull();
    expect(await store.maxClock()).toBe(1n);
    const { rows } = await db.driver.execute(`select name from sqlite_master where type='table'`);
    expect(rows.map((r) => r.name).sort()).toEqual(['CommitGuard', 'IdempotentResources', 'Journal', 'Resources']);
  });
  it('adds a missing owner index and sends no write when the schema is complete', async () => {
    await db.freshStore();
    await db.driver.execute('drop index "IX_Resources_OwnerId"');
    await createSqliteStore(db.client);
    const { rows } = await db.driver.execute(`select name from sqlite_master where name = 'IX_Resources_OwnerId'`);
    expect(rows).toHaveLength(1);
    await createSqliteStore({
      ...db.client,
      batch: () => Promise.reject(new Error('unexpected schema write')),
    });
  });
  it('leaves schema management to the caller', async () => {
    await db.reset();
    const store = await createSqliteStore(db.client, { createSchema: false });
    await expect(store.maxClock()).rejects.toThrow();
  });
  it('embeds the checked in SQL exactly', () => {
    const sql = readFileSync(new URL('../../sql/schema.sql', import.meta.url), 'utf8');
    expect(readFileSync(new URL('../../src/schema.generated.ts', import.meta.url), 'utf8')).toBe(generatedModule(sql));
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
    const store = await createSqliteStore(
      {
        ...db.client,
        maxBatchBytes: 1,
        async batch(statements) {
          sent = true;
          return db.client.batch(statements);
        },
      },
      { createSchema: false },
    );
    const resource: StoredResource = {
      id: 'large',
      ownerId: 'owner',
      version: 1,
      deleted: false,
      action: 'CREATED',
      createdAt: '2026-01-02T03:04:05.678Z',
      updatedAt: '2026-01-02T03:04:05.678Z',
      updatedBy: 'actor',
      resource: {},
    };
    await expect(
      store.commit({
        resources: [{ id: resource.id, expectedVersion: null, next: resource }],
        entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource, meta: { commitId: 'large' } }],
      }),
    ).rejects.toBeInstanceOf(CommitTooLargeError);
    expect(sent).toBe(false);
    expect(await store.maxClock()).toBe(0n);
  });
  it('takes the size limit from the libSQL adapter', () => {
    expect(fromLibsql(db.driver).maxBatchBytes).toBe(4_000_000);
    expect(fromLibsql(db.driver, { maxBatchBytes: undefined }).maxBatchBytes).toBe(4_000_000);
    expect(fromLibsql(db.driver, { maxBatchBytes: 1_000 }).maxBatchBytes).toBe(1_000);
  });
  it('measures string arguments once, without JSON escaping', async () => {
    await db.freshStore();
    const resource = { ...sample('quotes'), resource: { fields: Array.from({ length: 2000 }, (_, i) => `"${i}"`) } };
    const size = JSON.stringify(resource).length;
    const store = await createSqliteStore({ ...db.client, maxBatchBytes: 3 * size }, { createSchema: false });
    const result = await store.commit({
      resources: [{ id: resource.id, expectedVersion: null, next: resource }],
      entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource, meta: { commitId: 'quotes' } }],
    });
    expect(result.ok).toBe(true);
  });
  it('rethrows a constraint failure that is not a precondition', async () => {
    const store = await db.freshStore();
    await db.driver.execute(`create trigger refuse before insert on "Journal" begin select raise(abort, 'refused by trigger'); end`);
    const resource = sample('bad');
    await expect(
      store.commit({
        resources: [{ id: resource.id, expectedVersion: null, next: resource }],
        entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource, meta: { commitId: 'bad' } }],
      }),
    ).rejects.toThrow(/refused by trigger/);
    await expect(
      store.commit({
        resources: [{ id: resource.id, expectedVersion: null, next: resource }],
        entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource, meta: { commitId: 'bad' } }],
      }),
    ).rejects.not.toBeInstanceOf(BatchRejected);
    expect(await store.get('bad')).toBeNull();
  });
  it('sends the batch again when a concurrent write already satisfied the rejected precondition', async () => {
    await db.freshStore();
    const existing = sample('raced');
    let calls = 0;
    const store = await createSqliteStore(
      {
        ...db.client,
        async batch(statements) {
          calls++;
          try {
            return await db.client.batch(statements);
          } catch (error) {
            if (calls === 1)
              await db.driver.execute({
                sql: `insert into "Resources" (id, owner_id, version, action, created_at, updated_at, updated_by, resource) values (?, 'owner', 1, 'CREATED', 'now', 'now', 'actor', '{}')`,
                args: [existing.id],
              });
            throw error;
          }
        },
      },
      { createSchema: false },
    );
    const next = { ...existing, version: 2, action: 'UPDATED' };
    const result = await store.commit({
      resources: [{ id: existing.id, expectedVersion: 1, next }],
      entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource: next, meta: { commitId: 'raced' } }],
    });
    expect(result.ok).toBe(true);
    expect(calls).toBe(2);
    expect((await store.get(existing.id))?.version).toBe(2);
  });
});
function sample(id: string): StoredResource {
  return {
    id,
    ownerId: 'owner',
    version: 1,
    deleted: false,
    action: 'CREATED',
    createdAt: '2026-01-02T03:04:05.678Z',
    updatedAt: '2026-01-02T03:04:05.678Z',
    updatedBy: 'actor',
    resource: {},
  };
}
