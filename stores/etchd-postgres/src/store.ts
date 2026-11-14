import {
  type Commit,
  type CommitResult,
  compareIds,
  type IdempotencyConflict,
  type JournalEntry,
  type Store,
  StoreError,
  type StoredResource,
  type VersionConflict,
} from 'etchd-base';
import type { SqlClient, SqlQueryable } from './client.ts';
import { createSchemaIfMissing } from './schema.ts';

// Times come back in the same ISO 8601 shape JavaScript writes, so resources round-trip unchanged.
const iso = (column: string) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const RESOURCE_COLUMNS = `id, owner_id, version, deleted, action,
  ${iso('created_at')} as created_at, ${iso('updated_at')} as updated_at,
  updated_by, impersonated_by, resource::text as resource`;

// Ordering must use j.clock: the bare name would resolve to the text column selected here.
const JOURNAL_COLUMNS = `j.clock::text as clock, ${iso('j.created_at')} as created_at,
  j.resource::text as resource, j.meta::text as meta`;

// Any fixed key works; it only has to be the same for every commit to this database.
const CLOCK_LOCK = `hashtext('etchd.journal.clock')`;

const JOURNAL_ROWS_PER_INSERT = 1000;

type Row = Record<string, unknown>;

function toStored(row: Row): StoredResource {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    version: Number(row.version),
    deleted: row.deleted === true,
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

class Rejected extends Error {
  readonly conflict: VersionConflict | IdempotencyConflict;

  constructor(conflict: VersionConflict | IdempotencyConflict) {
    super('commit rejected');
    this.conflict = conflict;
  }
}

async function applyResources(tx: SqlQueryable, commit: Commit): Promise<void> {
  // A fixed order keeps two commits touching the same resources from deadlocking each other.
  const writes = [...commit.resources].sort((a, b) => compareIds(a.id, b.id));
  for (const { id, expectedVersion, next } of writes) {
    const values = [
      id,
      next.ownerId,
      next.version,
      next.deleted,
      next.action,
      next.createdAt,
      next.updatedAt,
      next.updatedBy,
      next.impersonatedBy ?? null,
      JSON.stringify(next.resource),
    ];
    const applied =
      expectedVersion === null
        ? await tx.query(
            `insert into "Resources"
               (id, owner_id, version, deleted, action, created_at, updated_at, updated_by, impersonated_by, resource)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
             on conflict (id) do nothing
             returning 1`,
            values,
          )
        : await tx.query(
            `update "Resources"
             set owner_id = $2, version = $3, deleted = $4, action = $5, created_at = $6, updated_at = $7,
                 updated_by = $8, impersonated_by = $9, resource = $10::jsonb
             where id = $1 and version = $11
             returning 1`,
            [...values, expectedVersion],
          );
    if (applied.length === 0) {
      const [current] = await tx.query('select version from "Resources" where id = $1', [id]);
      throw new Rejected({ kind: 'version', id, actual: current === undefined ? null : Number(current.version) });
    }
  }
}

// After the resource writes, so a commit that fails both checks reports the version conflict, as
// the memory store does. Before the clock lock, so a commit waiting on another's use of the same
// key holds up nobody else.
async function recordIdempotency(tx: SqlQueryable, commit: Commit): Promise<void> {
  const keyed = commit.idempotency;
  if (keyed === undefined) return;
  const entry = commit.entries.find((candidate) => candidate.resource.id === keyed.id);
  if (entry === undefined) {
    throw new StoreError(`Idempotency key ${keyed.key} names resource ${keyed.id}, which the commit does not write`);
  }
  const inserted = await tx.query(
    `insert into "IdempotentResources" (idempotency_key, resource_id, owner_id, request_hash, created_at)
     values ($1, $2, $3, $4, $5)
     on conflict (idempotency_key) do nothing
     returning 1`,
    [keyed.key, keyed.id, keyed.ownerId, keyed.requestHash, entry.createdAt],
  );
  if (inserted.length === 0) throw new Rejected({ kind: 'idempotency', key: keyed.key });
}

/**
 * Taken last, so commits queue only for the journal insert and the commit itself. The lock is
 * held until commit, and the next commit reads max(clock) only after acquiring it, so commit
 * order is clock order and a reader never sees a clock before a lower one.
 */
async function appendJournal(tx: SqlQueryable, commit: Commit): Promise<JournalEntry[]> {
  await tx.query(`select pg_advisory_xact_lock(${CLOCK_LOCK})`);
  const [row] = await tx.query('select coalesce(max(clock), 0)::text as clock from "Journal"');
  const first = BigInt(String(row!.clock)) + 1n;
  const entries = commit.entries.map((entry, i) => ({ clock: first + BigInt(i), ...entry }));

  for (let start = 0; start < entries.length; start += JOURNAL_ROWS_PER_INSERT) {
    const chunk = entries.slice(start, start + JOURNAL_ROWS_PER_INSERT);
    const placeholders = chunk.map((_, i) => {
      const p = i * 4;
      return `($${p + 1}, $${p + 2}, $${p + 3}::jsonb, $${p + 4}::jsonb)`;
    });
    await tx.query(
      `insert into "Journal" (clock, created_at, resource, meta) values ${placeholders.join(', ')}`,
      chunk.flatMap((entry) => [
        entry.clock.toString(),
        entry.createdAt,
        JSON.stringify(entry.resource),
        JSON.stringify(entry.meta),
      ]),
    );
  }
  return entries;
}

export type PostgresStoreOptions = {
  /** Create the tables if they don't exist. Turn off when migrations own the schema. */
  createSchema?: boolean;
};

/** Connects and creates any missing tables before resolving, so a bad database fails at startup. */
export async function createPostgresStore(client: SqlClient, options: PostgresStoreOptions = {}): Promise<Store> {
  if (options.createSchema !== false) await createSchemaIfMissing(client);

  return {
    async get(id) {
      const [row] = await client.query(`select ${RESOURCE_COLUMNS} from "Resources" where id = $1`, [id]);
      return row === undefined ? null : toStored(row);
    },

    async getMany(ids) {
      if (ids.length === 0) return [];
      const rows = await client.query(`select ${RESOURCE_COLUMNS} from "Resources" where id = any($1::text[])`, [
        [...ids],
      ]);
      return rows.map(toStored);
    },

    async listByOwner(ownerId, page = {}) {
      const rows = await client.query(
        `select ${RESOURCE_COLUMNS} from "Resources"
         where owner_id = $1 and not deleted and ($2::text is null or id > $2::text)
         order by id
         limit $3`,
        [ownerId, page.after ?? null, page.limit ?? null],
      );
      return rows.map(toStored);
    },

    async getIdempotency(key) {
      const [row] = await client.query(
        'select resource_id, owner_id, request_hash from "IdempotentResources" where idempotency_key = $1',
        [key],
      );
      if (row === undefined) return null;
      return {
        key,
        id: String(row.resource_id),
        ownerId: String(row.owner_id),
        requestHash: String(row.request_hash),
      };
    },

    async commit(commit): Promise<CommitResult> {
      if (commit.entries.length === 0) throw new StoreError('A commit needs at least one journal entry');
      try {
        const entries = await client.transaction(async (tx) => {
          await applyResources(tx, commit);
          await recordIdempotency(tx, commit);
          return appendJournal(tx, commit);
        });
        return { ok: true, entries };
      } catch (error) {
        if (error instanceof Rejected) return { ok: false, conflict: error.conflict };
        throw error;
      }
    },

    async readJournal(afterClock, limit) {
      const rows = await client.query(
        `select ${JOURNAL_COLUMNS} from "Journal" j
         where j.clock > $1::bigint
         order by j.clock
         limit $2`,
        [afterClock.toString(), limit],
      );
      return rows.map(toEntry);
    },

    async maxClock() {
      const [row] = await client.query('select coalesce(max(clock), 0)::text as clock from "Journal"');
      return BigInt(String(row!.clock));
    },
  };
}
