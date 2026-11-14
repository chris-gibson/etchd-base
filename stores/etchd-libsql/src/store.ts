import {
  type Store,
  type StoredResource,
  type JournalEntry,
  type CommitResult,
  StoreError,
  CommitTooLargeError,
} from 'etchd-base';
import { BatchRejected, type BatchClient, type SqlStatement } from './client.ts';
import { createSchemaIfMissing } from './schema.ts';
type Row = Record<string, unknown>;
const columns = 'id, owner_id, version, deleted, action, created_at, updated_at, updated_by, impersonated_by, resource';
function stored(r: Row): StoredResource {
  return {
    id: String(r.id),
    ownerId: String(r.owner_id),
    version: Number(r.version),
    deleted: Number(r.deleted) === 1,
    action: String(r.action),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    updatedBy: String(r.updated_by),
    ...(r.impersonated_by == null ? {} : { impersonatedBy: String(r.impersonated_by) }),
    resource: JSON.parse(String(r.resource)),
  };
}
function entry(r: Row): JournalEntry {
  return {
    clock: BigInt(String(r.clock)),
    createdAt: String(r.created_at),
    resource: JSON.parse(String(r.resource)),
    meta: JSON.parse(String(r.meta)),
  };
}
export type LibsqlStoreOptions = {
  createSchema?: boolean;
  maxBatchBytes?: number;
};
export async function createLibsqlStore(client: BatchClient, options: LibsqlStoreOptions = {}): Promise<Store> {
  if (options.createSchema !== false) await createSchemaIfMissing(client);
  const query = (sql: string, args: SqlStatement['args'] = []) => client.query({ sql, args });
  return {
    async get(id) {
      const [r] = await query(`select ${columns} from "Resources" where id = ?`, [id]);
      return r ? stored(r) : null;
    },
    async getMany(ids) {
      if (!ids.length) return [];
      return (
        await query(`select ${columns} from "Resources" where id in (select value from json_each(?))`, [
          JSON.stringify(ids),
        ])
      ).map(stored);
    },
    async listByOwner(ownerId, page = {}) {
      return (
        await query(
          `select ${columns} from "Resources" where owner_id = ? and deleted = 0 and (? is null or id > ?) order by id limit coalesce(?, -1)`,
          [ownerId, page.after ?? null, page.after ?? null, page.limit ?? null],
        )
      ).map(stored);
    },
    async getIdempotency(key) {
      const [r] = await query(
        'select resource_id, owner_id, request_hash from "IdempotentResources" where idempotency_key = ?',
        [key],
      );
      return r
        ? {
            key,
            id: String(r.resource_id),
            ownerId: String(r.owner_id),
            requestHash: String(r.request_hash),
          }
        : null;
    },
    async commit(commit): Promise<CommitResult> {
      if (!commit.entries.length) throw new StoreError('A commit needs at least one journal entry');
      const statements: SqlStatement[] = [];
      const conflicts = new Map<number, { kind: 'version'; id: string } | { kind: 'idempotency'; key: string }>();
      for (const { id, expectedVersion, next } of commit.resources) {
        const args = [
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
        if (expectedVersion === null) conflicts.set(statements.length, { kind: 'version', id });
        if (expectedVersion === null)
          statements.push({
            sql: `insert into "Resources" (${columns}) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            args,
          });
        else {
          statements.push({
            sql: 'update "Resources" set owner_id=?, version=?, deleted=?, action=?, created_at=?, updated_at=?, updated_by=?, impersonated_by=?, resource=? where id=? and version=?',
            args: [...args.slice(1), id, expectedVersion],
          });
          conflicts.set(statements.length, { kind: 'version', id });
          statements.push({
            sql: 'insert into "CommitGuard" (ok) select 0 where changes() = 0',
            args: [],
          });
        }
      }
      if (commit.idempotency) {
        const k = commit.idempotency;
        const e = commit.entries.find((e) => e.resource.id === k.id);
        if (!e)
          throw new StoreError(`Idempotency key ${k.key} names resource ${k.id}, which the commit does not write`);
        conflicts.set(statements.length, { kind: 'idempotency', key: k.key });
        statements.push({
          sql: 'insert into "IdempotentResources" (idempotency_key, resource_id, owner_id, request_hash, created_at) values (?, ?, ?, ?, ?)',
          args: [k.key, k.id, k.ownerId, k.requestHash, e.createdAt],
        });
      }
      const journalStart = statements.length;
      for (const e of commit.entries)
        statements.push({
          sql: 'insert into "Journal" (clock, created_at, resource, meta) select coalesce(max(clock), 0) + 1, ?, ?, ? from "Journal" returning cast(clock as text) as clock',
          args: [e.createdAt, JSON.stringify(e.resource), JSON.stringify(e.meta)],
        });
      const batchBytes = new TextEncoder().encode(JSON.stringify(statements)).byteLength;
      if (batchBytes > (options.maxBatchBytes ?? 4_000_000)) {
        throw new CommitTooLargeError('Commit exceeds the configured libSQL batch byte limit');
      }
      try {
        const results = await client.batch(statements);
        return {
          ok: true,
          entries: commit.entries.map((e, i) => ({
            ...e,
            clock: BigInt(String(results[journalStart + i]![0]!.clock)),
          })),
        };
      } catch (error) {
        if (!(error instanceof BatchRejected)) throw error;
        const conflict = conflicts.get(error.statementIndex);
        if (!conflict) throw error;
        if (conflict.kind === 'idempotency') return { ok: false, conflict };
        const [r] = await query('select version from "Resources" where id = ?', [conflict.id]);
        return {
          ok: false,
          conflict: { ...conflict, actual: r ? Number(r.version) : null },
        };
      }
    },
    async readJournal(afterClock, limit) {
      return (
        await query(
          'select cast(clock as text) as clock, created_at, resource, meta from "Journal" where clock > cast(? as integer) order by "Journal".clock limit ?',
          [afterClock.toString(), limit],
        )
      ).map(entry);
    },
    async maxClock() {
      const [r] = await query('select cast(coalesce(max(clock), 0) as text) as clock from "Journal"');
      return BigInt(String(r!.clock));
    },
  };
}
