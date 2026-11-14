# etchd-sqlite

A local SQLite store for etchd-base, using either Node's built-in SQLite or Bun's SQLite. The package has no driver dependency and imports neither driver. Use a dedicated connection for each store.

Node 26:

```ts
import { DatabaseSync } from 'node:sqlite';
import { createSqliteStore, fromNodeSqlite } from 'etchd-sqlite';

const db = new DatabaseSync('profiles.db');
db.exec('pragma journal_mode = WAL; pragma busy_timeout = 5000');
const store = await createSqliteStore(fromNodeSqlite(db));
console.log(await store.maxClock());
// Close the connection after the service stops.
db.close();
```

Bun:

```ts
import { Database } from 'bun:sqlite';
import { createSqliteStore, fromBunSqlite } from 'etchd-sqlite';

const db = new Database('profiles.db');
db.exec('pragma journal_mode = WAL; pragma busy_timeout = 5000');
const store = await createSqliteStore(fromBunSqlite(db));
console.log(await store.maxClock());
db.close();
```

Pass `store` to `createNounService` from etchd-base. The service owns connection settings and lifecycle. WAL allows readers alongside a writer; `busy_timeout` lets writers wait when other processes hold the write lock. If the timeout expires, SQLite throws a database-locked error, which the service reports as `StoreError`.

Startup creates missing tables by default. Pass `{ createSchema: false }` when migrations own the schema. `schemaSql`, `schemaStatements` and `createSchemaIfMissing` are exported. The source is `sql/schema.sql`; regenerate its embedded copy with `npm run generate` or `bun run generate`.

The STRICT tables `Resources`, `Journal` and `IdempotentResources` store JSON and ISO times as text, deleted flags as integers, and clocks as signed 64-bit integers. Resource IDs use binary collation for code point ordering. A commit holds one `begin immediate` transaction with no asynchronous work inside it: resource preconditions, idempotency keys and journal entries either all apply or all roll back. Clocks follow commit order and round-trip as bigint, including values above JavaScript's safe integer range. Node prepared statements are cached; Bun's query cache is reused. `getMany` uses a JSON array parameter to avoid SQLite's bind-parameter limit.

Version conflicts take precedence over reused keys. A key naming no journaled resource throws `StoreError`, as in the reference store. No practical per-commit size limit is imposed; signed 64-bit clock exhaustion remains a database error. Async drivers, D1, libSQL and connection sharing with unrelated transactions are unsupported. libSQL has its own store package.

Run `npm test` for Node conformance, schema, WAL visibility, service and precision tests; `bun run test:bun` for Bun conformance and precision. `npm run build` / `bun run build` and `npm run typecheck` / `bun run typecheck` work with either runtime.
