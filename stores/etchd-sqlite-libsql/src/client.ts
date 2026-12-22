export type SqlValue = string | number | bigint | null;
export type SqlStatement = { sql: string; args: readonly SqlValue[] };
export interface BatchClient {
  query(statement: SqlStatement): Promise<Record<string, unknown>[]>;
  /** Runs every statement in one write transaction, or none. Rejects with BatchRejected on a constraint failure. */
  batch(statements: readonly SqlStatement[]): Promise<Record<string, unknown>[][]>;
  /** The transport's request ceiling, so a commit too large to send fails before anything is sent. */
  readonly maxBatchBytes?: number;
}
export class BatchRejected extends Error {
  readonly statementIndex: number;
  constructor(statementIndex: number, cause: unknown) {
    super('Atomic batch rejected', { cause });
    this.statementIndex = statementIndex;
  }
}
const SQLITE_CONSTRAINT = 19;
type Statement = { all(...params: SqlValue[]): unknown[] };
type LocalDatabase = {
  statement(sql: string): Statement;
  isConstraint(error: unknown): boolean;
  inTransaction(): boolean;
};
// Local drivers are synchronous, so the whole batch runs with no await between begin and commit.
function fromLocal(db: LocalDatabase): BatchClient {
  const all = (s: SqlStatement) => db.statement(s.sql).all(...s.args) as Record<string, unknown>[];
  return {
    async query(statement) {
      return all(statement);
    },
    async batch(statements) {
      all({ sql: 'begin immediate', args: [] });
      try {
        const results = statements.map((statement, index) => {
          try {
            return all(statement);
          } catch (error) {
            throw db.isConstraint(error) ? new BatchRejected(index, error) : error;
          }
        });
        all({ sql: 'commit', args: [] });
        return results;
      } catch (error) {
        // SQLite has already rolled back after errors such as SQLITE_FULL; rolling back again would hide the real error.
        if (db.inTransaction()) {
          try {
            all({ sql: 'rollback', args: [] });
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], 'Batch failed and its rollback failed too');
          }
        }
        throw error;
      }
    },
  };
}
const extendedCode = (error: unknown, field: 'errcode' | 'errno') =>
  typeof error === 'object' && error !== null && field in error ? Number(error[field as keyof typeof error]) : NaN;
type NodeStatement = Statement & { setReadBigInts(enabled: boolean): void };
export type NodeSqliteLike = { prepare(sql: string): NodeStatement; readonly isTransaction: boolean };
export type BunSqliteLike = { query(sql: string): Statement; readonly inTransaction: boolean };
export function fromNodeSqlite(db: NodeSqliteLike): BatchClient {
  const cache = new Map<string, NodeStatement>();
  return fromLocal({
    statement(sql) {
      let prepared = cache.get(sql);
      if (prepared === undefined) {
        prepared = db.prepare(sql);
        prepared.setReadBigInts(true);
        cache.set(sql, prepared);
      }
      return prepared;
    },
    isConstraint: (error) => (extendedCode(error, 'errcode') & 0xff) === SQLITE_CONSTRAINT,
    inTransaction: () => db.isTransaction,
  });
}
export function fromBunSqlite(db: BunSqliteLike): BatchClient {
  return fromLocal({
    statement: (sql) => db.query(sql),
    isConstraint: (error) => (extendedCode(error, 'errno') & 0xff) === SQLITE_CONSTRAINT,
    inTransaction: () => db.inTransaction,
  });
}
type DriverStatement = { sql: string; args: SqlValue[] };
export type LibsqlClientLike = {
  execute(statement: DriverStatement): Promise<{ rows: Record<string, unknown>[] }>;
  batch(statements: DriverStatement[], mode: 'write'): Promise<{ rows: Record<string, unknown>[] }[]>;
};
// The tested libSQL server rejects values at 5,000,000 bytes; this leaves headroom for request overhead.
const LIBSQL_MAX_BATCH_BYTES = 4_000_000;
const LIBSQL_BUSY_TIMEOUT_MS = 5_000;
const MAX_BUSY_DELAY_MS = 500;
export type LibsqlOptions = {
  maxBatchBytes?: number;
  /** How long to keep resending while the database is locked, like SQLite's own busy_timeout. 0 never resends. */
  busyTimeoutMs?: number;
};
const isBusy = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  typeof error.code === 'string' &&
  error.code.startsWith('SQLITE_BUSY');
export function fromLibsql(client: LibsqlClientLike, options: LibsqlOptions = {}): BatchClient {
  const busyTimeoutMs = options.busyTimeoutMs ?? LIBSQL_BUSY_TIMEOUT_MS;
  // A busy error means the lock was never granted or the batch rolled back, so nothing was written and
  // sending it again cannot apply it twice.
  async function whileBusy<R>(send: () => Promise<R>): Promise<R> {
    const deadline = Date.now() + busyTimeoutMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        const delay = Math.random() * Math.min(MAX_BUSY_DELAY_MS, 25 * 2 ** attempt);
        if (!isBusy(error) || Date.now() + delay >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  return {
    maxBatchBytes: options.maxBatchBytes ?? LIBSQL_MAX_BATCH_BYTES,
    async query(statement) {
      return (await whileBusy(() => client.execute({ sql: statement.sql, args: [...statement.args] }))).rows;
    },
    async batch(statements) {
      try {
        return (
          await whileBusy(() =>
            client.batch(
              statements.map((s) => ({ sql: s.sql, args: [...s.args] })),
              'write',
            ),
          )
        ).map((r) => r.rows);
      } catch (error) {
        // HTTP errors carry no extendedCode, so only the primary code and statement index are relied on.
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'SQLITE_CONSTRAINT' &&
          'statementIndex' in error &&
          Number.isInteger(error.statementIndex)
        ) {
          throw new BatchRejected(Number(error.statementIndex), error);
        }
        throw error;
      }
    },
  };
}
