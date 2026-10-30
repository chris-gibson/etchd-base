import {
  type Commit,
  type CommitResult,
  compareIds,
  type IdempotencyConflict,
  type IdempotencyRecord,
  type JournalEntry,
  type Store,
  StoreError,
  type StoredResource,
  type VersionConflict,
} from 'etchd-base';
import type { SqlClient, SqlQueryable } from './client.ts';

// Times come back in the same ISO 8601 shape JavaScript writes, so resources round-trip unchanged.
const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const RESOURCE_COLUMNS = `type, id, owner_id, version, deleted, action,
  ${iso('created_at')} AS created_at, ${iso('updated_at')} AS updated_at,
  updated_by, impersonated_by, resource::text AS resource`;

// Ordering must use j.clock: the bare name would resolve to the text column selected here.
const JOURNAL_COLUMNS = `j.clock::text AS clock, ${iso('j.created_at')} AS created_at,
  j.resource::text AS resource, j.meta::text AS meta`;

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
    type: String(row.type),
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
  const writes = [...commit.resources].sort((a, b) => compareIds(a.type, b.type) || compareIds(a.id, b.id));
  for (const { type, id, expectedVersion, next } of writes) {
    const values = [
      type,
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
            `INSERT INTO etchd_resources
               (type, id, owner_id, version, deleted, action, created_at, updated_at, updated_by, impersonated_by, resource)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
             ON CONFLICT (type, id) DO NOTHING
             RETURNING 1`,
            values,
          )
        : await tx.query(
            `UPDATE etchd_resources
             SET owner_id = $3, version = $4, deleted = $5, action = $6, created_at = $7, updated_at = $8,
                 updated_by = $9, impersonated_by = $10, resource = $11::jsonb
             WHERE type = $1 AND id = $2 AND version = $12
             RETURNING 1`,
            [...values, expectedVersion],
          );
    if (applied.length === 0) {
      const [current] = await tx.query('SELECT version FROM etchd_resources WHERE type = $1 AND id = $2', [type, id]);
      throw new Rejected({ kind: 'version', type, id, actual: current === undefined ? null : Number(current.version) });
    }
  }
}

async function recordIdempotency(tx: SqlQueryable, record: IdempotencyRecord): Promise<void> {
  const inserted = await tx.query(
    `INSERT INTO etchd_idempotency (type, key, id, request_hash) VALUES ($1, $2, $3, $4)
     ON CONFLICT (type, key) DO NOTHING
     RETURNING 1`,
    [record.type, record.key, record.id, record.requestHash],
  );
  if (inserted.length === 0) throw new Rejected({ kind: 'idempotency', type: record.type, key: record.key });
}

async function appendJournal(tx: SqlQueryable, commit: Commit): Promise<JournalEntry[]> {
  // Taken last, so the clock row stays locked only for the journal insert and the commit itself.
  const [row] = await tx.query(
    'UPDATE etchd_clock SET last_clock = last_clock + $1 RETURNING last_clock::text AS last_clock',
    [commit.entries.length],
  );
  if (row === undefined) throw new StoreError('etchd_clock has no row; run sql/schema.sql');
  const first = BigInt(String(row.last_clock)) - BigInt(commit.entries.length) + 1n;
  const entries = commit.entries.map((entry, i) => ({ clock: first + BigInt(i), ...entry }));

  for (let start = 0; start < entries.length; start += JOURNAL_ROWS_PER_INSERT) {
    const chunk = entries.slice(start, start + JOURNAL_ROWS_PER_INSERT);
    const placeholders = chunk.map((_, i) => {
      const p = i * 5;
      return `($${p + 1}, $${p + 2}, $${p + 3}, $${p + 4}::jsonb, $${p + 5}::jsonb)`;
    });
    await tx.query(
      `INSERT INTO etchd_journal (clock, type, created_at, resource, meta) VALUES ${placeholders.join(', ')}`,
      chunk.flatMap((entry) => [
        entry.clock.toString(),
        entry.resource.type,
        entry.createdAt,
        JSON.stringify(entry.resource),
        JSON.stringify(entry.meta),
      ]),
    );
  }
  return entries;
}

export function createPostgresStore(client: SqlClient): Store {
  return {
    async get(type, id) {
      const [row] = await client.query(`SELECT ${RESOURCE_COLUMNS} FROM etchd_resources WHERE type = $1 AND id = $2`, [
        type,
        id,
      ]);
      return row === undefined ? null : toStored(row);
    },

    async getMany(type, ids) {
      if (ids.length === 0) return [];
      const rows = await client.query(
        `SELECT ${RESOURCE_COLUMNS} FROM etchd_resources WHERE type = $1 AND id = ANY($2::text[])`,
        [type, [...ids]],
      );
      return rows.map(toStored);
    },

    async listByOwner(type, ownerId, page = {}) {
      const rows = await client.query(
        `SELECT ${RESOURCE_COLUMNS} FROM etchd_resources
         WHERE type = $1 AND owner_id = $2 AND NOT deleted AND ($3::text IS NULL OR id > $3::text)
         ORDER BY id
         LIMIT $4`,
        [type, ownerId, page.after ?? null, page.limit ?? null],
      );
      return rows.map(toStored);
    },

    async getIdempotency(type, key) {
      const [row] = await client.query(
        'SELECT type, key, id, request_hash FROM etchd_idempotency WHERE type = $1 AND key = $2',
        [type, key],
      );
      return row === undefined
        ? null
        : { type: String(row.type), key: String(row.key), id: String(row.id), requestHash: String(row.request_hash) };
    },

    async commit(commit): Promise<CommitResult> {
      if (commit.entries.length === 0) throw new StoreError('A commit needs at least one journal entry');
      try {
        const entries = await client.transaction(async (tx) => {
          await applyResources(tx, commit);
          if (commit.idempotency !== undefined) await recordIdempotency(tx, commit.idempotency);
          return appendJournal(tx, commit);
        });
        return { ok: true, entries };
      } catch (error) {
        if (error instanceof Rejected) return { ok: false, conflict: error.conflict };
        throw error;
      }
    },

    async readJournal(type, afterClock, limit) {
      const rows = await client.query(
        `SELECT ${JOURNAL_COLUMNS} FROM etchd_journal j
         WHERE j.type = $1 AND j.clock > $2::bigint
         ORDER BY j.clock
         LIMIT $3`,
        [type, afterClock.toString(), limit],
      );
      return rows.map(toEntry);
    },

    async maxClock() {
      const [row] = await client.query('SELECT last_clock::text AS last_clock FROM etchd_clock');
      return row === undefined ? 0n : BigInt(String(row.last_clock));
    },
  };
}
