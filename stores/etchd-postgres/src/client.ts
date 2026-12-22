/** Runs one statement and returns its rows. */
export interface SqlQueryable {
  query(sql: string, params?: readonly unknown[]): Promise<Record<string, unknown>[]>;
}

/**
 * The client the Postgres store needs. Adapt any Postgres driver to it; fromPg covers node-postgres.
 * transaction must commit when fn resolves and roll back when it throws, and must run at READ COMMITTED:
 * a commit reads the last clock after waiting for a lock, and a stricter level would show it a stale one.
 */
export interface SqlClient extends SqlQueryable {
  transaction<R>(fn: (tx: SqlQueryable) => Promise<R>): Promise<R>;
}

type PgQueryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

/** The parts of a node-postgres Pool the adapter uses. */
export type PgPoolLike = PgQueryable & {
  connect(): Promise<
    PgQueryable & {
      release(destroy?: boolean | Error): void;
      on(event: 'error', listener: (error: Error) => void): unknown;
      removeListener(event: 'error', listener: (error: Error) => void): unknown;
    }
  >;
};

const queryable = (target: PgQueryable): SqlQueryable => ({
  async query(sql, params) {
    return (await target.query(sql, params === undefined ? undefined : [...params])).rows;
  },
});

export function fromPg(pool: PgPoolLike): SqlClient {
  return {
    ...queryable(pool),
    async transaction(fn) {
      const connection = await pool.connect();
      let broken = false;
      // The pool stops listening while a connection is checked out, and an unheard 'error' ends the
      // process. The running query rejects too, so there is nothing more to report here.
      const onError = () => {
        broken = true;
      };
      connection.on('error', onError);
      try {
        await connection.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        const result = await fn(queryable(connection));
        await connection.query('COMMIT');
        return result;
      } catch (error) {
        await connection.query('ROLLBACK').catch(() => {
          broken = true;
        });
        throw error;
      } finally {
        if (!broken) connection.removeListener('error', onError);
        connection.release(broken);
      }
    },
  };
}
