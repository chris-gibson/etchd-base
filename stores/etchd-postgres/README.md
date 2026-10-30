# etchd-postgres

The Postgres store for etchd-base. It depends on no Postgres driver: it talks to a small `SqlClient`
interface, and `fromPg` adapts a node-postgres `Pool` to it.

```ts
import pg from 'pg';
import { createNounService } from 'etchd-base';
import { createPostgresStore, fromPg } from 'etchd-postgres';

const store = createPostgresStore(fromPg(new pg.Pool({ connectionString })));
const profiles = createNounService({ store, resource: profile });
```

## Schema

Run `sql/schema.sql` once on a new database. Every statement is `IF NOT EXISTS` or idempotent, so it
is safe to run again.

## How it meets the store contract

- **Atomicity.** Each commit is one transaction: resource writes, the idempotency record, then the
  journal entries.
- **Visible prefix.** Clocks come from the single `etchd_clock` row, updated as the last step before
  `COMMIT`. Its row lock makes the next commit wait, so commit order is clock order and a reader can
  never see a clock before a lower one.
- **Code point order.** `etchd_resources.id` uses `COLLATE "C"`, so `listByOwner` pages in the same
  order as every other store.

## Other drivers

Write an adapter that satisfies `SqlClient`: `query(sql, params)` returns rows, and
`transaction(fn)` commits when `fn` resolves and rolls back when it throws.

## Tests

```sh
npm test
```

The test run starts a throwaway Postgres 17 container on a free port, runs every test file against it,
then removes it, even when tests fail. Docker must be running. Set `ETCHD_TEST_DATABASE_URL` to test
against an existing database instead; the tests drop and recreate the etchd tables in it.
