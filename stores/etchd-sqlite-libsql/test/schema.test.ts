import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { createSqliteStore, fromNodeSqlite, schemaSql } from '../src/index.ts';
import { StoreError } from 'etchd-base';
import { generatedModule } from '../scripts/embed-sql.ts';
import { utf8Length } from '../src/store.ts';

describe('schema and connection behavior', () => {
  it('creates missing tables, preserves existing rows and repairs a missing idempotency table', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const client = fromNodeSqlite(db);
      const store = await createSqliteStore(client);
      expect(await store.maxClock()).toBe(0n);
      db.exec(`insert into "Journal" values (1, 'time', '{}', '{}'); drop table "IdempotentResources"`);
      expect(await (await createSqliteStore(client)).maxClock()).toBe(1n);
      expect(await store.getIdempotency('missing')).toBeNull();
      await createSqliteStore({ ...client, batch: () => Promise.reject(new Error('unexpected schema write')) });
    } finally {
      db.close();
    }
  });
  it('adds a missing owner index to an existing database', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const client = fromNodeSqlite(db);
      await createSqliteStore(client);
      db.exec('drop index "IX_Resources_OwnerId"');
      await createSqliteStore(client);
      expect(db.prepare(`select name from sqlite_master where name = 'IX_Resources_OwnerId'`).all()).toHaveLength(1);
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
        createdAt: '2026-01-02T03:04:05.678Z',
        updatedAt: '2026-01-02T03:04:05.678Z',
        updatedBy: 'actor',
        resource: { blob: 'x'.repeat(200_000) },
      };
      await expect(
        store.commit({
          resources: [{ id: 'big', expectedVersion: null, next }],
          entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource: next, meta: { commitId: 'commit' } }],
        }),
      ).rejects.toThrow(/full/);
      expect(await store.get('big')).toBeNull();
    } finally {
      db.close();
    }
  });
  it('rethrows the SQLite error for a constraint failure that is not a conflict', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = await createSqliteStore(fromNodeSqlite(db));
      db.exec(`create trigger refuse before insert on "Journal" begin select raise(abort, 'refused by trigger'); end`);
      const next = {
        id: 'bad',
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
          resources: [{ id: 'bad', expectedVersion: null, next }],
          entries: [{ createdAt: '2026-01-02T03:04:05.678Z', resource: next, meta: { commitId: 'commit' } }],
        }),
      ).rejects.toThrow(/refused by trigger/);
    } finally {
      db.close();
    }
  });
  it('reports a failed rollback instead of leaving the transaction open silently', async () => {
    const statement = (fail?: string) => ({
      all: () => {
        if (fail) throw new Error(fail);
        return [];
      },
      setReadBigInts: () => {},
    });
    const client = fromNodeSqlite({
      isTransaction: true,
      prepare: (sql) => statement(sql === 'rollback' ? 'rollback failed' : sql === 'boom' ? 'boom' : undefined),
    });
    const error = await client.batch([{ sql: 'boom', args: [] }]).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map((e: Error) => e.message)).toEqual(['boom', 'rollback failed']);
  });
  it('counts UTF-8 bytes exactly as TextEncoder does', () => {
    const encoder = new TextEncoder();
    for (const text of ['', 'ascii', 'é', '€', '😀', 'a😀b', '\ud800', '\udc00x', 'x\ud800', '"quoted"'])
      expect(utf8Length(text)).toBe(encoder.encode(text).byteLength);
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
        createdAt: '2026-01-02T03:04:05.678Z',
        updatedAt: '2026-01-02T03:04:05.678Z',
        updatedBy: 'actor',
        resource: {},
      };
      const entry = { createdAt: '2026-01-02T03:04:05.678Z', resource: next, meta: { commitId: 'commit' } };
      expect(
        (await first.commit({ resources: [{ id: 'a', expectedVersion: null, next }], entries: [entry] })).ok,
      ).toBe(true);
      expect(await second.get('a')).toEqual(next);
      expect(
        (
          await second.commit({
            resources: [
              { id: 'b', expectedVersion: null, next: { ...next, id: 'b' } },
              { id: 'a', expectedVersion: 9, next: { ...next, version: 10 } },
            ],
            entries: [{ ...entry, resource: { ...next, id: 'b' } }, { ...entry, resource: { ...next, version: 10 } }],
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
  it('fails with StoreError, writing nothing, when the journal runs out of clocks', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = await createSqliteStore(fromNodeSqlite(db));
      db.exec(`insert into "Journal" values (9223372036854775806, 'time', '{}', '{}')`);
      const resource = (id: string) => ({
        id,
        ownerId: 'owner',
        version: 1,
        deleted: false,
        action: 'CREATED',
        createdAt: '2026-01-02T03:04:05.678Z',
        updatedAt: '2026-01-02T03:04:05.678Z',
        updatedBy: 'actor',
        resource: {},
      });
      const creating = (...ids: string[]) => ({
        resources: ids.map((id) => ({ id, expectedVersion: null, next: resource(id) })),
        entries: ids.map((id) => ({ createdAt: '2026-01-02T03:04:05.678Z', resource: resource(id), meta: { commitId: 'commit' } })),
      });
      await expect(store.commit(creating('a', 'b'))).rejects.toThrow(StoreError);
      expect(await store.get('a')).toBeNull();
      expect((await store.commit(creating('c'))).ok).toBe(true);
      expect(await store.maxClock()).toBe(9223372036854775807n);
      await expect(store.commit(creating('d'))).rejects.toThrow('run out of clocks');
    } finally {
      db.close();
    }
  });
  it('preserves clocks beyond JavaScript safe integers', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const store = await createSqliteStore(fromNodeSqlite(db));
      db.exec(`insert into "Journal" values (9007199254740993, 'time', '{}', '{}')`);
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
});
