import { createClient } from '@libsql/client';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromLibsql } from '../../src/client.ts';
import { createSqliteStore } from '../../src/store.ts';
export function database() {
  const dir = mkdtempSync(join(tmpdir(), 'etchd-libsql-'));
  const driver = createClient({
    url: process.env.ETCHD_TEST_LIBSQL_URL ?? `file:${join(dir, 'test.db')}`,
    authToken: process.env.ETCHD_TEST_LIBSQL_AUTH_TOKEN,
  });
  const client = fromLibsql(driver);
  const reset = async () => {
    await driver.batch(
      [
        'drop table if exists "Resources"',
        'drop table if exists "Journal"',
        'drop table if exists "IdempotentResources"',
        'drop table if exists "CommitGuard"',
      ],
      'write',
    );
  };
  return {
    driver,
    client,
    reset,
    async freshStore() {
      await reset();
      return createSqliteStore(client);
    },
    async storeAtClock(lastClock: bigint) {
      await reset();
      const store = await createSqliteStore(client);
      await driver.execute({
        sql: `insert into "Journal" values (cast(? as integer), 'time', '{}', '{}')`,
        args: [lastClock.toString()],
      });
      return store;
    },
    close() {
      driver.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
