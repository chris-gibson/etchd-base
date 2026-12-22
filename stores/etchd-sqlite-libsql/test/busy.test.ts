import { describe, expect, it } from 'vitest';
import { fromLibsql, type LibsqlClientLike } from '../src/client.ts';

const busy = (code = 'SQLITE_BUSY') => Object.assign(new Error('database is locked'), { code });

function failing(times: number, error: Error) {
  const calls = { execute: 0, batch: 0 };
  const client: LibsqlClientLike = {
    async execute() {
      if (++calls.execute <= times) throw error;
      return { rows: [{ n: 1 }] };
    },
    async batch(statements) {
      if (++calls.batch <= times) throw error;
      return statements.map(() => ({ rows: [{ n: 1 }] }));
    },
  };
  return { calls, client };
}

const statement = { sql: 'select 1 as n', args: [] };

describe('fromLibsql on a locked database', () => {
  it('sends reads and batches again until the lock is free', async () => {
    for (const error of [busy(), busy('SQLITE_BUSY_SNAPSHOT')]) {
      const { calls, client } = failing(2, error);
      const db = fromLibsql(client);
      expect(await db.query(statement)).toEqual([{ n: 1 }]);
      expect(await db.batch([statement])).toEqual([[{ n: 1 }]]);
      expect(calls).toEqual({ execute: 3, batch: 3 });
    }
  });

  it('gives up with the real error after busyTimeoutMs', async () => {
    const error = busy();
    const { calls, client } = failing(Infinity, error);
    await expect(fromLibsql(client, { busyTimeoutMs: 60 }).batch([statement])).rejects.toBe(error);
    expect(calls.batch).toBeGreaterThan(1);

    const never = failing(Infinity, error);
    await expect(fromLibsql(never.client, { busyTimeoutMs: 0 }).batch([statement])).rejects.toBe(error);
    expect(never.calls.batch).toBe(1);
  });

  it('never resends after any other error, since the write may have landed', async () => {
    const error = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const { calls, client } = failing(1, error);
    await expect(fromLibsql(client).batch([statement])).rejects.toBe(error);
    expect(calls.batch).toBe(1);
  });
});
