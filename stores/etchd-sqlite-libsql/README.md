# etchd-sqlite-libsql

SQLite and libSQL stores for etchd-base. One store implementation runs on three drivers: Node's `node:sqlite`, Bun's `bun:sqlite`, and `@libsql/client` (a local file, a libSQL server or Turso). The package imports no driver; the service creates the connection and passes it through an adapter.

`createSqliteStore(client)` is the one entry point; the adapter decides the driver.

| Driver | Adapter | Commit size limit |
| --- | --- | --- |
| `node:sqlite` | `fromNodeSqlite(db)` | None |
| `bun:sqlite` | `fromBunSqlite(db)` | None |
| `@libsql/client` | `fromLibsql(client)` | 4,000,000 bytes, set with `fromLibsql(client, { maxBatchBytes })` |

## Usage

Node 26:

```ts
import { DatabaseSync } from 'node:sqlite';
import { createSqliteStore, fromNodeSqlite } from 'etchd-sqlite-libsql';

const db = new DatabaseSync('profiles.db');
db.exec('pragma journal_mode = WAL; pragma busy_timeout = 5000');
const store = await createSqliteStore(fromNodeSqlite(db));
```

Bun:

```ts
import { Database } from 'bun:sqlite';
import { createSqliteStore, fromBunSqlite } from 'etchd-sqlite-libsql';

const db = new Database('profiles.db');
db.exec('pragma journal_mode = WAL; pragma busy_timeout = 5000');
const store = await createSqliteStore(fromBunSqlite(db));
```

libSQL, as a local file or a hosted database (only the client construction changes):

```ts
import { createClient } from '@libsql/client';
import { createSqliteStore, fromLibsql } from 'etchd-sqlite-libsql';

const client = createClient({ url: 'file:profiles.db' });
// or createClient({ url: process.env.LIBSQL_URL!, authToken: process.env.LIBSQL_AUTH_TOKEN })
const store = await createSqliteStore(fromLibsql(client));
```

Pass `store` to `createNounService` from etchd-base. The service owns the connection, its settings and its lifecycle, and gives each local store a connection of its own. With several processes on one local file, WAL lets readers run beside a writer, and `busy_timeout` lets writers wait for the lock; when it expires SQLite throws a database-locked error, which the service reports as `StoreError`. Embedded libSQL replicas and edge runtimes have not been validated.

## Schema

`sql/schema.sql` holds STRICT `Resources`, `Journal`, `IdempotentResources` and an always-empty `CommitGuard` table. Times and JSON are stored as text, deleted flags as integers, clocks as signed 64-bit integers read and bound as text so they stay exact above 2^53. Resource ids use binary collation, so pages come back in code point order. The schema is the same for every driver, so a file made through one can be opened through another.

At startup the store checks for its tables and index with a read, and only when something is missing creates it in one write batch. A read-only libSQL token therefore works against an existing schema. Pass `{ createSchema: false }` when migrations own the schema. Migrations must create all four tables, including `CommitGuard`: every commit writes to it, so without it every write fails while reads still work. A database made from an earlier etchd-sqlite schema needs `CommitGuard` added. `schemaSql`, `schemaStatements` and `createSchemaIfMissing` are exported; regenerate the embedded copy with `npm run generate` or `bun run generate`.

## How a commit works

Every commit is one batch through `BatchClient.batch`, applied all or nothing:

- On a local driver the adapter runs the batch in `begin immediate` with no `await` before `commit`, so no other request's statements can interleave.
- On libSQL it is one `batch(..., 'write')` call, so the write lock is never held across a network round trip.

Each precondition (a create, an update, the idempotency key) is followed by a `CommitGuard` insert that fails its CHECK when the statement before it changed no row. A conflict is therefore always a guard failure; any other constraint failure, such as a STRICT type error, is rethrown. Resource guards come before the key's guard, so a commit that fails both reports the version conflict. The current version is read after the rollback; if a concurrent writer has already made the rejected precondition true, the store sends the batch again, up to three attempts. If SQLite has already rolled the transaction back itself (disk full, I/O error), the original error is rethrown.

A busy libSQL server can refuse a write that waited too long for the lock (`SQLITE_BUSY`). Nothing was written, so `fromLibsql` sends it again, for up to 5 seconds before the service sees a `StoreError`. Change that with `fromLibsql(client, { busyTimeoutMs })`; 0 never resends. On the local drivers, `pragma busy_timeout` does this job.

Clocks are numbered from `max(clock) + 1` inside the write transaction, so commit order is clock order. A malformed commit, such as a key naming a resource it does not create, throws `MalformedCommitError` before anything is sent.

## Commit size

When the adapter has a `maxBatchBytes`, a commit over it throws `CommitTooLargeError` before anything is sent. The size is the UTF-8 length of each statement's SQL and string arguments plus 8 bytes per other argument. `fromLibsql` defaults to 4,000,000 bytes, below the tested server's 5,000,000-byte value limit; lower it if your host or proxy needs it, and verify the deployment's limits before raising it. No commit is split. The local adapters set no limit.

On the pinned Docker server, 10,000 statements and a 4 MiB value were accepted; a 5,000,000-byte value failed with `SQLITE_TOOBIG`. Server response limits also apply to reads (10 MB per response and 32 MB total by default).

## Running your own libSQL server

libSQL server 0.24.33 has a bug that can stop it accepting writes until it is restarted, while reads and `/health` keep working ([tursodatabase/libsql#2286](https://github.com/tursodatabase/libsql/issues/2286)). A few concurrent writers are enough to trigger it, with any client. Until a release fixes it:

- Set `SQLD_CHECKPOINT_INTERVAL_S` on the server, such as `SQLD_CHECKPOINT_INTERVAL_S=5`. It checkpoints on a timer instead of after commits, which avoided the stall in our tests. Writes that arrive during a checkpoint can be refused as busy, and `fromLibsql` sends those again.
- `@libsql/client` sets no request timeout, so a write to a stalled server waits forever. Pass `createClient` a `fetch` that times out. A timed-out write may still have landed, so give creates an idempotency key.

We have not tested whether hosted Turso is affected. A local libSQL file does not use the server.

## Tests

- `npm test`: conformance, schema, service and precision tests on `node:sqlite` and on a local libSQL file.
- `bun run test:bun`: conformance on `bun:sqlite` and on a local libSQL file under Bun.
- `npm run test:server`: the libSQL tests against a throwaway libSQL server in Docker, pinned by digest. Set `ETCHD_TEST_LIBSQL_URL` and optionally `ETCHD_TEST_LIBSQL_AUTH_TOKEN` to use an existing server instead. **These tests drop and recreate the store's tables; use a disposable database.** A hosted Turso run has not been done.

Build and typecheck work with either runtime (`npm run build` / `bun run build`). A transport error can leave a libSQL commit's outcome unknown, so use idempotency keys for creates that are retried.
