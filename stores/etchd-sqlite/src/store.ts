import {
  type CommitResult,
  type Store,
  type StoredResource,
  type JournalEntry,
  StoreError,
} from 'etchd-base';
import type { SqliteClient } from './client.ts';
import { createSchemaIfMissing } from './schema.ts';
type Row = Record<string, unknown>;
const RESOURCE_COLUMNS =
  'id, owner_id, version, deleted, action, created_at, updated_at, updated_by, impersonated_by, resource';
function toStored(row: Row): StoredResource {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    version: Number(row.version),
    deleted: Number(row.deleted) === 1,
    action: String(row.action),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    updatedBy: String(row.updated_by),
    ...(row.impersonated_by != null && { impersonatedBy: String(row.impersonated_by) }),
    resource: JSON.parse(String(row.resource)),
  };
}

function toEntry(row: Row): JournalEntry {
  return {
    clock: BigInt(String(row.clock)),
    createdAt: String(row.created_at),
    resource: JSON.parse(String(row.resource)),
    meta: JSON.parse(String(row.meta)),
  };
}

export type SqliteStoreOptions = { createSchema?: boolean };
export async function createSqliteStore(
  client: SqliteClient,
  options: SqliteStoreOptions = {},
): Promise<Store> {
  if (options.createSchema !== false) createSchemaIfMissing(client);
  return {
    async get(id) {
      const [row] = client.all(`select ${RESOURCE_COLUMNS} from "Resources" where id = ?`, [id]);
      return row === undefined ? null : toStored(row);
    },
    async getMany(ids) {
      if (ids.length === 0) return [];
      return client
        .all(`select ${RESOURCE_COLUMNS} from "Resources" where id in (select value from json_each(?))`, [
          JSON.stringify(ids),
        ])
        .map(toStored);
    },
    async listByOwner(ownerId, page = {}) {
      return client
        .all(
          `select ${RESOURCE_COLUMNS} from "Resources" where owner_id = ? and deleted = 0 and (? is null or id > ?) order by id limit coalesce(?, -1)`,
          [ownerId, page.after ?? null, page.after ?? null, page.limit ?? null],
        )
        .map(toStored);
    },
    async getIdempotency(key) {
      const [row] = client.all(
        'select resource_id, owner_id, request_hash from "IdempotentResources" where idempotency_key = ?',
        [key],
      );
      return row === undefined
        ? null
        : {
            key,
            id: String(row.resource_id),
            ownerId: String(row.owner_id),
            requestHash: String(row.request_hash),
          };
    },
    async commit(commit): Promise<CommitResult> {
      if (commit.entries.length === 0) throw new StoreError('A commit needs at least one journal entry');
      // Keep the connection private and this transaction synchronous to prevent request interleaving.
      client.run('begin immediate');
      try {
        for (const { id, expectedVersion, next } of commit.resources) {
          const values = [
            id,
            next.ownerId,
            next.version,
            Number(next.deleted),
            next.action,
            next.createdAt,
            next.updatedAt,
            next.updatedBy,
            next.impersonatedBy ?? null,
            JSON.stringify(next.resource),
          ];
          const result =
            expectedVersion === null
              ? client.run(
                  `insert into "Resources" (${RESOURCE_COLUMNS}) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (id) do nothing`,
                  values,
                )
              : client.run(
                  `update "Resources" set owner_id = ?, version = ?, deleted = ?, action = ?, created_at = ?, updated_at = ?, updated_by = ?, impersonated_by = ?, resource = ? where id = ? and version = ?`,
                  [...values.slice(1), id, expectedVersion],
                );
          if (result.changes === 0) {
            const [row] = client.all('select version from "Resources" where id = ?', [id]);
            client.run('rollback');
            return {
              ok: false,
              conflict: { kind: 'version', id, actual: row === undefined ? null : Number(row.version) },
            };
          }
        }
        const key = commit.idempotency;
        if (key !== undefined) {
          const entry = commit.entries.find((e) => e.resource.id === key.id);
          if (entry === undefined)
            throw new StoreError(
              `Idempotency key ${key.key} names resource ${key.id}, which the commit does not write`,
            );
          const result = client.run(
            'insert into "IdempotentResources" (idempotency_key, resource_id, owner_id, request_hash, created_at) values (?, ?, ?, ?, ?) on conflict do nothing',
            [key.key, key.id, key.ownerId, key.requestHash, entry.createdAt],
          );
          if (result.changes === 0) {
            client.run('rollback');
            return { ok: false, conflict: { kind: 'idempotency', key: key.key } };
          }
        }
        const [row] = client.all('select cast(coalesce(max(clock), 0) as text) as clock from "Journal"');
        const first = BigInt(String(row!.clock)) + 1n;
        const entries = commit.entries.map((e, i) => ({ ...e, clock: first + BigInt(i) }));
        for (const entry of entries)
          client.run(
            'insert into "Journal" (clock, created_at, resource, meta) values (cast(? as integer), ?, ?, ?)',
            [
              entry.clock.toString(),
              entry.createdAt,
              JSON.stringify(entry.resource),
              JSON.stringify(entry.meta),
            ],
          );
        client.run('commit');
        return { ok: true, entries };
      } catch (error) {
        client.run('rollback');
        throw error;
      }
    },
    async readJournal(afterClock, limit) {
      return client
        .all(
          'select cast(clock as text) as clock, created_at, resource, meta from "Journal" where clock > cast(? as integer) order by "Journal".clock limit ?',
          [afterClock.toString(), limit],
        )
        .map(toEntry);
    },
    async maxClock() {
      const [row] = client.all('select cast(coalesce(max(clock), 0) as text) as clock from "Journal"');
      return BigInt(String(row!.clock));
    },
  };
}
