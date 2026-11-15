import {
  type Store,
  type StoredResource,
  type JournalEntry,
  type CommitResult,
  assertValidCommit,
  MAX_CLOCK,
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
type VersionGuard = { kind: 'version'; id: string; expected: number | null };
const MAX_ATTEMPTS = 3;
// Counts what goes on the wire once: SQL text, string args by UTF-8 length, other args as 8 bytes.
function batchBytes(statements: readonly SqlStatement[]): number {
  let bytes = 0;
  for (const { sql, args } of statements) {
    bytes += utf8Length(sql);
    for (const arg of args) bytes += typeof arg === 'string' ? utf8Length(arg) : 8;
  }
  return bytes;
}
/** Matches TextEncoder's output length without allocating a copy of the string. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
export type SqliteStoreOptions = { createSchema?: boolean };
export async function createSqliteStore(client: BatchClient, options: SqliteStoreOptions = {}): Promise<Store> {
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
      assertValidCommit(commit);
      const statements: SqlStatement[] = [];
      const conflicts = new Map<number, VersionGuard | { kind: 'idempotency'; key: string }>();
      // Every precondition becomes a CommitGuard insert, so only a guard's CHECK failure means a conflict.
      const guard = (conflict: VersionGuard | { kind: 'idempotency'; key: string }) => {
        conflicts.set(statements.length, conflict);
        statements.push({ sql: 'insert into "CommitGuard" (ok) select 0 where changes() = 0', args: [] });
      };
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
        if (expectedVersion === null)
          statements.push({
            sql: `insert into "Resources" (${columns}) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (id) do nothing`,
            args,
          });
        else
          statements.push({
            sql: 'update "Resources" set owner_id=?, version=?, deleted=?, action=?, created_at=?, updated_at=?, updated_by=?, impersonated_by=?, resource=? where id=? and version=?',
            args: [...args.slice(1), id, expectedVersion],
          });
        guard({ kind: 'version', id, expected: expectedVersion });
      }
      if (commit.idempotency) {
        const k = commit.idempotency;
        const e = commit.entries.find((e) => e.resource.id === k.id)!;
        statements.push({
          sql: 'insert into "IdempotentResources" (idempotency_key, resource_id, owner_id, request_hash, created_at) values (?, ?, ?, ?, ?) on conflict do nothing',
          args: [k.key, k.id, k.ownerId, k.requestHash, e.createdAt],
        });
        guard({ kind: 'idempotency', key: k.key });
      }
      // Checked inside the batch, against the clock the journal inserts will actually build on.
      const clocksGuard = statements.length;
      statements.push({
        sql: 'insert into "CommitGuard" (ok) select 0 where (select coalesce(max(clock), 0) from "Journal") > cast(? as integer)',
        args: [(MAX_CLOCK - BigInt(commit.entries.length)).toString()],
      });
      const journalStart = statements.length;
      for (const e of commit.entries)
        statements.push({
          sql: 'insert into "Journal" (clock, created_at, resource, meta) select coalesce(max(clock), 0) + 1, ?, ?, ? from "Journal" returning cast(clock as text) as clock',
          args: [e.createdAt, JSON.stringify(e.resource), JSON.stringify(e.meta)],
        });
      if (client.maxBatchBytes !== undefined && batchBytes(statements) > client.maxBatchBytes) {
        throw new CommitTooLargeError(`Commit exceeds the ${client.maxBatchBytes}-byte batch limit`);
      }
      for (let attempt = 1; ; attempt++) {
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
          if (error.statementIndex === clocksGuard) throw new StoreError('The journal has run out of clocks');
          const conflict = conflicts.get(error.statementIndex);
          if (!conflict) throw error.cause ?? error;
          if (conflict.kind === 'idempotency') return { ok: false, conflict };
          // The version is read after the batch rolled back, so a concurrent writer may already have made
          // the precondition true. Nothing was applied, so sending the batch again is safe.
          const [r] = await query('select version from "Resources" where id = ?', [conflict.id]);
          const actual = r ? Number(r.version) : null;
          if (actual === conflict.expected && attempt < MAX_ATTEMPTS) continue;
          return { ok: false, conflict: { kind: 'version', id: conflict.id, actual } };
        }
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
