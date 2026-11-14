# Plan: the etchd-sqlite store

Written 2026-11-14. This file is the copy for any agent or person working in the repo. It stands alone: you do not need the conversation that produced it.

## The task

Build `etchd-sqlite`, the second store for etchd-base, in `stores/etchd-sqlite`. It must pass the store conformance suite on both Node (`node:sqlite`) and Bun (`bun:sqlite`) from one package.

It has a second purpose. One store cannot show whether the `Store` interface is general. Anything in the interface or the conformance suite that turns out to assume Postgres is a finding to report, not something to work around.

## The two planned stores

Two stores are planned and neither is built. This plan covers etchd-sqlite; the other has its own plan file.

| | etchd-sqlite | etchd-libsql |
| --- | --- | --- |
| For | A local SQLite file, through `node:sqlite` or `bun:sqlite` | libSQL: a local file, a self-hosted server, or Turso |
| Plan file | `stores/etchd-sqlite/PLAN.md` | `stores/etchd-libsql/PLAN.md` |
| Client | Synchronous | Asynchronous |
| How a commit is atomic | The whole commit runs with no `await` between `begin immediate` and `commit` | One `batch()` call per commit; a failed precondition is made into a failed statement, which rolls the batch back |
| Tables | `"Resources"`, `"Journal"`, `"IdempotentResources"` | The same three, plus an always-empty `"CommitGuard"` |
| Must pass conformance on | Node and Bun | A local file and a libSQL server in Docker, from the same code |
| Suggested order | First | Second, so the shared schema choices are settled once |

Paths are relative to the repo root, `chris-gibson/etchd-base`. As of 2026-11-14 both plan files are untracked, so they exist only in the checkout where they were written until someone commits them. Everything else you need is in the repo: the contract in `src/types.ts` and `src/conformance/index.ts`, and the reference store in `stores/etchd-postgres`.

## Where things stand

- Repo `chris-gibson/etchd-base`. Start from an up-to-date `main`; it includes the idempotency table (PR 1) and `httpStatusOf` (PR 2).
- `stores/etchd-sqlite` holds only a README. `stores/etchd-postgres` is the working reference: copy its layout, not its SQL.
- The contract is the `Store` interface in `src/types.ts` and the suite in `src/conformance/index.ts`. Read both first, then `stores/etchd-postgres/src/store.ts`.
- TypeScript, ESM only, Node 26, vitest. Imports name `.ts` files. `erasableSyntaxOnly` is on.
- Checked on 2026-11-14 on this machine: Node 26.13 bundles SQLite 3.54, Bun 1.4.3 bundles SQLite 3.53. Both support everything this plan uses (STRICT tables, `on conflict do nothing`, partial indexes, `json_each`).

## Already decided

These come from the design doc's decision log. Do not reopen them.

| Decision | Detail |
| --- | --- |
| No driver dependency | The package defines a small client interface and ships adapters `fromNodeSqlite` and `fromBunSqlite`. It imports neither `node:sqlite` nor `bun:sqlite` itself |
| Same three tables | `"Resources"`, `"Journal"`, `"IdempotentResources"`, in SQLite types |
| Clocks | Numbered from `max(clock) + 1` inside the write transaction. SQLite has one writer, so commit order is clock order with no extra lock |
| Schema on startup | `createSqliteStore` creates missing tables unless `createSchema: false`. The SQL lives in `sql/schema.sql` and is embedded by `scripts/embed-sql.ts`, as in etchd-postgres |
| Keys | Idempotency rows are written in the create's transaction. A commit that fails both checks reports the version conflict |

## Design

### A synchronous client

`node:sqlite` and `bun:sqlite` are both synchronous. The client interface should be too:

```ts
export type SqliteValue = string | number | bigint | null;

export interface SqliteClient {
  all(sql: string, params?: readonly SqliteValue[]): Record<string, unknown>[];
  run(sql: string, params?: readonly SqliteValue[]): { changes: number };
}
```

The store runs a whole commit with no `await` between `begin immediate` and `commit`. That is what makes it atomic on one connection: an `await` inside the transaction would let another request's statements run inside it. The memory store relies on the same property.

The store issues `begin immediate`, `commit` and `rollback` itself through `run`, so the interface needs no `transaction` method. The service must give the store a connection of its own.

This rules out clients that are only asynchronous, such as Cloudflare D1 and libSQL over HTTP. D1 has no interactive transactions at all, so it would need a differently shaped store. See Open decisions.

### Schema

```sql
create table if not exists "Resources" (
	id text collate binary not null primary key, -- byte order, the same order as every other store
	owner_id text not null,
	version integer not null,
	deleted integer not null default 0,
	action text not null,
	created_at text not null, -- ISO 8601 exactly as JavaScript wrote it
	updated_at text not null,
	updated_by text not null,
	impersonated_by text null,
	resource text not null -- JSON
) strict;

create index if not exists "IX_Resources_OwnerId" on "Resources" (owner_id, id) where deleted = 0;

create table if not exists "Journal" (
	clock integer not null primary key, -- assigned by etchd in commit order
	created_at text not null,
	resource text not null,
	meta text not null
) strict;

create table if not exists "IdempotentResources" (
	idempotency_key text not null primary key,
	resource_id text not null,
	owner_id text not null,
	request_hash text not null,
	created_at text not null
) strict;
```

- Times and JSON are stored as the text the core produced, so they round-trip without conversion.
- `collate binary` on UTF-8 text sorts in code point order, which `listByOwner` requires. Verified: ids `B, a, b, z, é` come back in that order.

### Commit

1. `begin immediate`, which takes the write lock up front.
2. For each resource write: an insert with `on conflict (id) do nothing` when `expectedVersion` is null, otherwise an update `where id = ? and version = ?`. If `changes` is 0, read the current version, roll back and return the version conflict.
3. If the commit carries a key: check it names a resource the commit writes (throw `StoreError` otherwise, as etchd-postgres does), then insert with `on conflict do nothing`. If `changes` is 0, roll back and return the idempotency conflict.
4. Read `max(clock)`, insert one journal row per entry, `commit`, return the entries with their clocks.
5. Any thrown error rolls back and is rethrown.

### Things that will bite

- **Clocks are 64-bit.** Read them as `cast(clock as text)` and bind them as text with `cast(? as integer)`, the way etchd-postgres uses `clock::text`. On Node, `run()` also returns `lastInsertRowid`, and it throws once a clock passes 2^53 unless the statement has `setReadBigInts(true)`. The Node adapter should set it and convert `changes` to a number. Verified on Node 26.13.
- **`getMany` with many ids.** Use `where id in (select value from json_each(?))` with the ids as one JSON parameter, so there is no parameter-count limit.
- **`listByOwner` with no limit.** `limit coalesce(?, -1)`; -1 means no limit in SQLite.
- **`deleted`** is 0 or 1 in the table and a boolean in the resource.
- **Prepared statements.** Adapters should reuse them: cache `db.prepare(sql)` by SQL text on Node; `db.query(sql)` already caches on Bun.
- **`CommitTooLargeError`.** SQLite has no practical commit limit, so this store never throws it.

### Pragmas

The store does not change connection settings. The README tells the service to set `journal_mode = WAL` and a `busy_timeout`, and says why: with several processes on one file, a writer that cannot get the lock in time fails with "database is locked", which the core reports as `StoreError`.

## Steps

1. **Package skeleton.** `package.json`, both tsconfigs and `vitest.config.ts`, copied from etchd-postgres. Depend on `etchd-base` by `"file:../.."`. No runtime dependencies.
2. **Schema.** `sql/schema.sql` as above, `scripts/embed-sql.ts`, `src/schema.generated.ts`, and `src/schema.ts` with `createSchemaIfMissing` (check `sqlite_master` for the three tables; create inside `begin immediate`).
3. **Client and adapters.** `src/client.ts` with `SqliteClient`, `fromNodeSqlite` and `fromBunSqlite`. Type the driver objects structurally, as `PgPoolLike` does, so neither driver is imported.
4. **Store.** `src/store.ts` with `createSqliteStore(client, { createSchema })`, following the commit steps above.
5. **Conformance on Node.** `test/conformance.test.ts` runs `runStoreConformance` under vitest with a fresh `:memory:` database per test.
6. **Tests the suite does not cover.**
   - Schema: created on startup, left alone when present, the missing third table added, `createSchema: false`, and the embedded SQL matches the file.
   - Two connections on one file in WAL mode: an entry committed on one is read on the other, and a rejected commit leaves nothing behind.
   - The service on the store: `test/service.test.ts`, as in etchd-postgres, including the concurrent keyed-create test.
7. **Conformance on Bun.** A second test file run by `bun test`, using `bun:sqlite` and `bun:test`. The suite takes the caller's `describe` and `it`, so it needs no change. Keep it out of the vitest include and out of `tsc`, or add `@types/bun` for it.
8. **README** for the package: usage on each runtime, the schema, the pragmas, how it meets the contract, and what it does not support. Update the root README's Layout table.

Do step 5 before step 6. If vitest cannot load `node:sqlite`, find out then.

## Building with Bun or Node

The owner requires that either Bun or Node can build these packages. Today both can: `bun run build`, `bun run typecheck` and `bun run test` work at the root and in etchd-postgres. Keep it that way in the new package:

- No script may name `npm` or `node`. Use `tsc`, `vitest run`, and a script path that either runtime can run.
- `scripts/embed-sql.ts` must run under both (`import.meta.main` works in both).
- `npm test` runs the Node tests and `test:bun` runs the Bun tests. Both must pass before the work is done.

Two existing scripts break this rule and are outside this task: the root `*:all` scripts call `npm`, and etchd-postgres's `generate` calls `node`. Report them; do not fix them here.

## Open decisions

Each has a recommended default. Build with the default unless the owner says otherwise.

| Question | Default | The alternative |
| --- | --- | --- |
| Is the client synchronous only? | Yes | Allow promises too, which reopens the interleaving problem and needs a queue. D1 and libSQL would be their own packages later |
| JSON as `text` or SQLite `jsonb`? | `text` | `jsonb` is smaller and faster to query, but nothing queries inside the JSON today |
| Who sets WAL and `busy_timeout`? | The service; the README says how | A `createSqliteStore` option that sets them |
| Does `test:all` at the root run the Bun tests? | No; they run by `test:bun` and are part of done | Yes, which makes Bun a requirement for every contributor |

## Out of scope

- D1, libSQL, Turso and Durable Objects adapters.
- `better-sqlite3`. A team that wants it writes a short adapter.
- Changes to `src/` or to etchd-postgres. If the interface or the suite needs a change, stop and report it.
- Moving stores to their own repos, publishing, and CI.

## Done when

- `npm run build:all`, `npm run typecheck:all` and `npm run test:all` pass from the root.
- The conformance suite passes on Node and on Bun.
- `bun run build` and `bun run typecheck` pass in `stores/etchd-sqlite`.
- The package README's example runs as written on both runtimes.

## Report back

1. What was built and how it was verified, including anything not run.
2. Each default above that you changed, and why.
3. Every place the `Store` interface or the conformance suite assumed Postgres, was unclear, or let two stores behave differently. Two are already known and unpinned: the order of conflicts when a commit fails both checks, and what a store does with a key that names a resource the commit does not write.
4. Whether the interface now looks final. That answer decides when the stores move to their own repos and when the packages are first published.

## Rules of the repo

- Comments state intent, and only where it is not obvious. Never a comment that says what the code does.
- Work on a branch off `main`. Commit and open a pull request only when the owner asks. End commit messages with a `Co-Authored-By:` trailer naming your tool.
- Keep the owner's name, email and project details out of requests to outside services.
