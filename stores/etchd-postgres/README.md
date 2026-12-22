# etchd-postgres

The Postgres store for etchd-base. It depends on no Postgres driver: it talks to a small `SqlClient`
interface, and `fromPg` adapts a node-postgres `Pool` to it.

```ts
import pg from 'pg';
import { createNounService } from 'etchd-base';
import { createPostgresStore, fromPg } from 'etchd-postgres';

const store = await createPostgresStore(fromPg(new pg.Pool({ connectionString })));
const profiles = createNounService({ store, resource: profile });
```

## Schema

Three tables, `"Resources"`, `"Journal"` and `"IdempotentResources"`. `createPostgresStore` creates them before
it resolves if they don't exist yet: it checks for all three, and only when one is missing does it take
an advisory lock and run the `IF NOT EXISTS` statements, so service instances starting together don't
race. A database that is unreachable, or a user without permission to create tables, fails at startup.

The SQL lives in `sql/schema.sql`. The build embeds it in `src/schema.generated.ts`, so the store needs
no filesystem at runtime and runs on edge runtimes too. After editing the SQL, run `npm run generate`; a
test fails if the embedded copy is out of date.

When migrations own the schema, turn creation off and run `sql/schema.sql` (also exported as `schemaSql`)
yourself:

```ts
import { createPostgresStore, schemaSql } from 'etchd-postgres';

const store = await createPostgresStore(client, { createSchema: false });
// schemaSql holds the CREATE statements for your migration tool
```

## How it meets the store contract

- **Atomicity.** Each commit is one transaction: the resource writes, the idempotency record, then the
  journal entries.
- **Visible prefix.** As its last step, each commit takes a transaction advisory lock and numbers its
  entries from `max(clock) + 1`. The next commit waits for that lock, which is released only when the
  transaction commits, so commit order is clock order and a reader never sees a clock before a lower
  one. Clocks have no gaps.
- **Idempotency.** A keyed create inserts a row into `"IdempotentResources"` holding its key, the id and owner
  it created and its request fingerprint, in the same transaction as its resource and journal writes. The key is
  the primary key, so a second use inserts nothing and the commit is rejected and rolled back. The
  insert runs after the resource writes, so a commit that fails both checks reports the version conflict,
  and before the clock lock, so a commit waiting on a racing use of its key doesn't hold up other commits.
- **Code point order.** `"Resources".id` uses `COLLATE "C"`, so `listByOwner` pages in the same order as
  every other store.

## Other drivers

Write an adapter that satisfies `SqlClient`: `query(sql, params)` returns rows, and
`transaction(fn)` commits when `fn` resolves and rolls back when it throws. It must run at `READ COMMITTED`,
whatever the database's default: a commit reads the last clock after waiting for a lock, and a stricter level
would show it a stale one.

## Tests

```sh
npm test
```

The test run starts a throwaway Postgres 17 container on a free port, runs every test file against it,
then removes it, even when tests fail. Docker must be running. Set `ETCHD_TEST_DATABASE_URL` to test
against an existing database instead; the tests drop and recreate the "Resources", "Journal" and "IdempotentResources"
tables in it.
