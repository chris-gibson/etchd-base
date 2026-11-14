import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { createSqliteStore, fromNodeSqlite, schemaSql } from '../src/index.ts';
import { generatedModule } from '../scripts/embed-sql.ts';

describe('schema and connection behavior', () => {
  it('creates missing tables, preserves existing rows and repairs a missing idempotency table', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const client = fromNodeSqlite(db);
      const store = await createSqliteStore(client);
      expect(await store.maxClock()).toBe(0n);
      client.run(`insert into "Journal" values (1, 'time', '{}', '{}')`);
      client.run('drop table "IdempotentResources"');
      expect(await (await createSqliteStore(client)).maxClock()).toBe(1n);
      expect(await store.getIdempotency('missing')).toBeNull();
      const checking = {
        ...client,
        run: () => {
          throw new Error('unexpected schema write');
        },
      };
      await createSqliteStore(checking);
    } finally {
      db.close();
    }
  });
  it('adds a missing owner index to an existing database', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const client = fromNodeSqlite(db);
      await createSqliteStore(client);
      client.run('drop index "IX_Resources_OwnerId"');
      await createSqliteStore(client);
      expect(client.all(`select name from sqlite_master where name = 'IX_Resources_OwnerId'`)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
  it('reports the real error when SQLite has already rolled the commit back', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = await createSqliteStore(fromNodeSqlite(db));
      db.exec('pragma max_page_count = 20');
      const next = {
        id: 'big',
        ownerId: 'owner',
        version: 1,
        deleted: false,
        action: 'CREATED',
        createdAt: 'time',
        updatedAt: 'time',
        updatedBy: 'actor',
        resource: { blob: 'x'.repeat(200_000) },
      };
      await expect(
        store.commit({
          resources: [{ id: 'big', expectedVersion: null, next }],
          entries: [{ createdAt: 'time', resource: next, meta: { commitId: 'commit' } }],
        }),
      ).rejects.toThrow(/full/);
      expect(await store.get('big')).toBeNull();
    } finally {
      db.close();
    }
  });
  it('leaves schema creation to migrations when disabled', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = await createSqliteStore(fromNodeSqlite(db), { createSchema: false });
      await expect(store.maxClock()).rejects.toThrow(/no such table/);
    } finally {
      db.close();
    }
  });
  it('embeds exactly the source SQL', () => {
    const sql = readFileSync(new URL('../sql/schema.sql', import.meta.url), 'utf8');
    expect(schemaSql).toBe(sql);
    expect(readFileSync(new URL('../src/schema.generated.ts', import.meta.url), 'utf8')).toBe(
      generatedModule(sql),
    );
  });
  it('shares committed state and rolls back a failed commit across WAL connections', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'etchd-sqlite-'));
    const a = new DatabaseSync(join(directory, 'store.db'));
    const b = new DatabaseSync(join(directory, 'store.db'));
    try {
      a.exec('pragma journal_mode = WAL; pragma busy_timeout = 5000');
      b.exec('pragma busy_timeout = 5000');
      const first = await createSqliteStore(fromNodeSqlite(a));
      const second = await createSqliteStore(fromNodeSqlite(b));
      const next = {
        id: 'a',
        ownerId: 'owner',
        version: 1,
        deleted: false,
        action: 'CREATED',
        createdAt: 'time',
        updatedAt: 'time',
        updatedBy: 'actor',
        resource: {},
      };
      const entry = { createdAt: 'time', resource: next, meta: { commitId: 'commit' } };
      expect(
        (await first.commit({ resources: [{ id: 'a', expectedVersion: null, next }], entries: [entry] })).ok,
      ).toBe(true);
      expect(await second.get('a')).toEqual(next);
      expect(
        (
          await second.commit({
            resources: [
              { id: 'b', expectedVersion: null, next: { ...next, id: 'b' } },
              { id: 'a', expectedVersion: 9, next },
            ],
            entries: [entry],
          })
        ).ok,
      ).toBe(false);
      expect(await first.get('b')).toBeNull();
      expect(await first.maxClock()).toBe(1n);
    } finally {
      a.close();
      b.close();
      rmSync(directory, { recursive: true });
    }
  });
  it('preserves clocks beyond JavaScript safe integers', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const client = fromNodeSqlite(db);
      const store = await createSqliteStore(client);
      client.run(`insert into "Journal" values (9007199254740993, 'time', '{}', '{}')`);
      const resource = {
        id: 'a',
        ownerId: 'owner',
        version: 1,
        deleted: false,
        action: 'CREATED',
        createdAt: 'time',
        updatedAt: 'time',
        updatedBy: 'actor',
        resource: {},
      };
      const result = await store.commit({
        resources: [{ id: 'a', expectedVersion: null, next: resource }],
        entries: [{ createdAt: 'time', resource, meta: { commitId: 'commit' } }],
      });
      expect(result.ok && result.entries[0]!.clock).toBe(9007199254740994n);
      expect(await store.maxClock()).toBe(9007199254740994n);
      expect((await store.readJournal(9007199254740993n, 10))[0]!.clock).toBe(9007199254740994n);
    } finally {
      db.close();
    }
  });
});
