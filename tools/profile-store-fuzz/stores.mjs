import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const { STORE, STORE_URL, RUN_DIR } = process.env;

export async function openStore() {
  let store,
    closeDatabase = () => {},
    version;
  if (STORE === 'memory') {
    store = (await import('etchd-base')).createMemoryStore();
    version = 'in-process';
  } else if (STORE.startsWith('pg')) {
    const { default: pg } = await import('pg');
    const { fromPg, createPostgresStore } = await import('etchd-postgres');
    const pool = new pg.Pool({ connectionString: STORE_URL });
    version = (await pool.query('show server_version')).rows[0].server_version;
    if (!version.startsWith(STORE.slice(2) + '.')) throw new Error('Unexpected Postgres version: ' + version);
    store = await createPostgresStore(fromPg(pool));
    closeDatabase = () => pool.end();
  } else {
    const { fromLibsql, fromNodeSqlite, fromBunSqlite, createSqliteStore } = await import('etchd-sqlite-libsql');
    const filename = join(RUN_DIR, 'profiles.sqlite');
    let client;
    if (STORE.startsWith('libsql')) {
      const { createClient } = await import('@libsql/client');
      const db = createClient({ url: STORE_URL || pathToFileURL(filename).href });
      client = fromLibsql(db);
      closeDatabase = () => db.close();
    } else {
      const bun = STORE === 'bun-sqlite';
      const Driver = bun ? (await import('bun:sqlite')).Database : (await import('node:sqlite')).DatabaseSync;
      const db = new Driver(filename);
      db.exec('pragma journal_mode=WAL; pragma busy_timeout=5000');
      client = bun ? fromBunSqlite(db) : fromNodeSqlite(db);
      closeDatabase = () => db.close();
    }
    version = (await client.query({ sql: 'select sqlite_version() as version', args: [] }))[0].version;
    store = await createSqliteStore(client);
  }
  return { store, version, closeDatabase };
}
