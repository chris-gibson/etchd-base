# etchd-libsql

An asynchronous libSQL store for etchd-base. The same store supports a local file and an HTTP/libSQL server through a structural client adapter. The package has no driver dependency; install `@libsql/client` in the service.

```ts
import { createClient } from '@libsql/client';
import { createLibsqlStore, fromLibsql } from 'etchd-libsql';

const client = createClient({ url: 'file:profiles.db' });
const store = await createLibsqlStore(fromLibsql(client));
console.log(await store.maxClock()); // 0n on a new database
client.close();
```

For a hosted database, change only the client construction:

```ts
const client = createClient({
  url: process.env.LIBSQL_URL!,
  authToken: process.env.LIBSQL_AUTH_TOKEN,
});
```

The service owns and closes its client. Embedded replicas and edge runtimes have not been validated and are unsupported for now. Bun local-file conformance is tested.

`createLibsqlStore` checks for its tables and index with a read and, only when something is missing, creates it in one write batch, so a read-only token works against an existing schema. Pass `{ createSchema: false }` when migrations manage the schema. The schema is in [sql/schema.sql](sql/schema.sql): STRICT `Resources`, `Journal`, `IdempotentResources`, and an always-empty `CommitGuard` table. Times and JSON remain text, deleted flags use integers, and resource ids use binary collation for code point pagination. Clock queries use text casts to preserve signed 64-bit precision.

Every commit makes one atomic `batch(..., 'write')` call. Resource preconditions run before the idempotency insert. Each precondition (a create, an update, the key) is followed by a `CommitGuard` insert that fails its CHECK when the statement before it changed no row, so a conflict is always a guard failure and any other constraint failure, such as a STRICT type error, is rethrown. The driver exposes the failed statement index, letting the store return a conflict after rollback. The current version is read after the rollback; if a concurrent writer has already made the precondition true, the store sends the batch again, up to three attempts. Unexpected driver errors are rethrown. No transaction remains open across client round trips.

Commits exceeding `maxBatchBytes` throw `CommitTooLargeError` before sending anything. The default is 4,000,000 bytes, measured as the UTF-8 length of each statement's SQL and string arguments, plus 8 bytes per other argument, including the duplication between resource and journal writes. This is a conservative store limit, not the exact HTTP wire size. It leaves headroom below the tested server's 5,000,000-byte scalar/row ceiling. Configure a smaller limit if your host or proxy requires it; increasing it requires verifying that deployment's limits. No commit is split. The pinned Docker server accepted 10,000 statements and a 4 MiB scalar; a 5,000,000-byte scalar failed with `SQLITE_TOOBIG` and 5,000,001 bytes failed with `ARGS_INVALID`. Server response limits also apply to reads (the tested server defaults to 10 MB per response and 32 MB total).

Run `npm run build`, `npm run typecheck`, and `npm test` in this package, or the equivalent `bun run` commands. `test:bun` runs local conformance with Bun's runner. `test:server` runs the identical Vitest tests against a throwaway Docker libSQL server pinned by image digest. Set `ETCHD_TEST_LIBSQL_URL` and optionally `ETCHD_TEST_LIBSQL_AUTH_TOKEN` to use an existing server instead. **These tests drop and recreate all four store tables; supply a disposable database.** Hosted-account testing is optional and has not been run. `generate` embeds schema SQL and runs through either package runner.

The suites cover local and HTTP conformance, noun-service keyed-create races, schema repair, exact clocks above 2^53, and batch rollback. HTTP errors lack `extendedCode`; both transports provide `code` and `statementIndex`, which the adapter normalizes. Transport errors can leave the commit outcome unknown; callers should use idempotency keys for retryable creates.
