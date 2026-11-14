# Plan: the etchd-libsql store

Written 2026-11-14. This file is the copy for any agent or person working in the repo. It stands alone: you do not need the conversation that produced it.

## The task

Build `etchd-libsql`, a store for etchd-base that talks to libSQL (a local file, a self-hosted libSQL server, or Turso) through `@libsql/client`. It lives in `stores/etchd-libsql` and must pass the store conformance suite against a local file and against a real libSQL server over HTTP.

Like every new store, it also tests whether the `Store` interface is general. Report anything in the interface or the suite that fights this design.

## The two planned stores

Two stores are planned and neither is built. This plan covers etchd-libsql; the other has its own plan file.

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

## Where it must run

This is a requirement from the owner: one store, with no code path of its own per mode, must work in both of these.

| Mode | How the service connects | How it is proven |
| --- | --- | --- |
| A local file | `createClient({ url: 'file:profiles.db' })` | The conformance suite on a local database, on Node and on Bun |
| Turso, or a similar hosted or self-hosted libSQL server | `createClient({ url: 'libsql://...', authToken })`, or an `http(s)://` URL | The conformance suite against a libSQL server in Docker, which speaks the same protocol, plus an optional run against a real hosted database |

The store never sees the URL. The service builds the client and passes it to `fromLibsql`, so the mode is the service's choice and changing it is a one-line change in the service. Nothing in the store may branch on the mode, and nothing may rely on behavior only one mode has, such as a local file's lack of latency or a server's request limits.

The hosted run is optional because it needs an account: when `ETCHD_TEST_LIBSQL_URL` and `ETCHD_TEST_LIBSQL_AUTH_TOKEN` are set, the server tests use that database instead of Docker. Say in the report whether it was run. Never put a token in the repo, a test file or a log.

## Where things stand

- Repo `chris-gibson/etchd-base`. Start from an up-to-date `main`.
- `stores/etchd-postgres` is the working reference for package layout. `stores/etchd-sqlite/PLAN.md` is the plan for the SQLite store, which may or may not be built when you start.
- The contract is the `Store` interface in `src/types.ts` and the suite in `src/conformance/index.ts`. Read both first.
- TypeScript, ESM only, Node 26, vitest. Imports name `.ts` files. `erasableSyntaxOnly` is on.

## Why this is not the SQLite store with another adapter

The SQLite plan uses a synchronous client and runs a commit with no `await` inside the transaction. libSQL's client is asynchronous, and usually remote, so that design cannot be reused.

The obvious alternative is an interactive transaction, as etchd-postgres does. That is the wrong shape here. SQLite has one writer, so an interactive transaction holds the database's only write lock across a network round trip per statement. Every other commit waits, and hosted servers put a time limit on open transactions.

## Design: one atomic batch per commit

`client.batch(statements, 'write')` sends every statement in one request and runs them in one write transaction. If any statement fails, the whole batch is rolled back. A commit becomes one round trip, and the write lock is never held across the network.

A batch cannot branch, so the store makes a failed precondition into a failed statement:

| Step | Statement | Fails when |
| --- | --- | --- |
| Create a resource | plain `insert into "Resources"` | The id exists (primary key) |
| Update a resource | `update "Resources" ... where id = ? and version = ?`, then `insert into "CommitGuard" (ok) select 0 where changes() = 0` | The update matched no row (check constraint) |
| Record the key | plain `insert into "IdempotentResources"` | The key exists (primary key) |
| Append each entry | `insert into "Journal" (clock, ...) select coalesce(max(clock), 0) + 1, ... from "Journal" returning cast(clock as text) as clock` | Never |

`"CommitGuard"` is a fourth table that is always empty: `create table "CommitGuard" (ok integer not null check (ok = 1)) strict`. Its insert either selects no rows, or selects a 0 that the check rejects.

The thrown error names the statement that failed (`statementIndex`) and that it was a constraint (`code` is `SQLITE_CONSTRAINT`). The store maps the index back to the step:

- A resource statement or its guard: a version conflict for that id. Read the resource's current version afterwards to fill in `actual`.
- The key insert: an idempotency conflict.
- Anything that is not a constraint failure is rethrown.

Put the key insert after every resource statement, so a commit that fails both checks reports the version conflict, as the other stores do.

Clocks are numbered inside the write transaction, so commit order is clock order with no extra lock.

### What was checked, and what was not

Checked on 2026-11-14 with `@libsql/client` 0.18.0 on Node 26.13, against a local file:

- A failed create, a stale update and a reused key each reject the batch and leave no rows behind, including in `"CommitGuard"`.
- The error carries `code`, `extendedCode` (`SQLITE_CONSTRAINT_PRIMARYKEY` or `SQLITE_CONSTRAINT_CHECK`) and `statementIndex`.
- `changes()` in a guard sees the update that ran just before it in the same batch.
- 200 commits fired at once all succeed, with clocks 1 to 200 and no gaps.
- A `:memory:` database survives across batches, so tests can use one.

Not checked, and the first things to prove:

- The same behavior against a libSQL server over HTTP, in particular `changes()` across statements of a batch and `statementIndex` on the error.
- Request size and statement count limits on a server. A commit cannot be split and stay atomic, so a commit over a known limit must throw `CommitTooLargeError` before it is sent.
- Embedded replicas (a local file synced from a remote). The contract needs a read straight after a commit to see it.
- `@libsql/client/web` on an edge runtime, and Bun.

If the first item fails, stop and report. The fallback is an interactive transaction, and that changes the plan.

### The client interface

The store depends on no driver. It defines the smallest interface the design needs and ships `fromLibsql`:

```ts
export type SqlStatement = { sql: string; args: readonly (string | number | bigint | null)[] };

export interface BatchClient {
  query(statement: SqlStatement): Promise<Record<string, unknown>[]>;
  /** Runs every statement in one write transaction, or none. Rejects with BatchRejected on a constraint failure. */
  batch(statements: readonly SqlStatement[]): Promise<Record<string, unknown>[][]>;
}
```

`fromLibsql` types the client and its error structurally, as `PgPoolLike` does, so the package does not import `@libsql/client`. Cloudflare D1's `batch()` is also all-or-nothing, so a `fromD1` adapter may fit this interface later. That has not been checked and is out of scope.

### Schema

The same three tables as the SQLite plan, in the same SQLite types (`text` for ids, times and JSON; `integer` for versions, clocks and the deleted flag; `strict`; `collate binary` on `"Resources".id`), plus `"CommitGuard"`. Create missing tables in one batch on startup unless `createSchema: false`. Keep the SQL in `sql/schema.sql` and embed it with `scripts/embed-sql.ts`, as etchd-postgres does.

The details carry over from the SQLite plan: read and bind clocks as text with casts, `getMany` through `json_each(?)`, and `limit coalesce(?, -1)` for an unlimited page.

## Steps

1. **Prove the batch design over HTTP.** Start a libSQL server in Docker and repeat the checks listed above against it, before writing the package.
2. **Package skeleton**, copied from etchd-postgres. Depend on `etchd-base` by `"file:../.."`. `@libsql/client` is a dev dependency only.
3. **Schema**: `sql/schema.sql`, the embed script, `createSchemaIfMissing`.
4. **Client**: `BatchClient`, `BatchRejected`, `fromLibsql`. The adapter must behave the same for a `file:` client and a remote one; if their errors differ in shape, hide the difference here.
5. **Store**: `createLibsqlStore(client, { createSchema })`, building one batch per commit and mapping a rejection to a conflict.
6. **Conformance on a local database** under vitest, with a fresh database per test.
7. **Conformance against a server.** A vitest global setup that starts a throwaway libSQL server in Docker, the way `stores/etchd-postgres/test/global-setup.ts` starts Postgres. `ETCHD_TEST_LIBSQL_URL` and `ETCHD_TEST_LIBSQL_AUTH_TOKEN` point the same tests at an existing server or a hosted database instead. Run the identical test file in both modes, so a difference between them shows up as a failure.
8. **Other tests**: schema creation, the service on the store including the concurrent keyed-create test, and a commit over the size limit if step 1 found one.
9. **README** for the package, with a connection example for a local file and one for a hosted database, and a row in the root README's Layout table.

## Building with Bun or Node

The owner requires that either Bun or Node can build these packages. No script in the new package may name `npm` or `node`. Run the local conformance tests under `bun test` as well, in a separate test file, since the suite takes the caller's `describe` and `it`.

## Open decisions

Each has a recommended default. Build with the default unless the owner says otherwise.

| Question | Default | The alternative |
| --- | --- | --- |
| Its own package, or part of etchd-sqlite? | Its own package, `etchd-libsql` | One SQLite package with a batch-shaped client and adapters for every driver. Simpler to maintain, but it forces the guard-table design onto local drivers that do not need it |
| Batch or interactive transaction? | Batch | An interactive transaction, only if step 1 shows the batch design does not hold over HTTP |
| How does a guard fail? | A `"CommitGuard"` table with a check constraint | A statement that errors without a table, such as a deliberate integer overflow. No fourth table, but harder to read and to tell apart from a real error |
| Build order | After etchd-sqlite, so the shared schema choices are settled once | Before or alongside it; nothing in the code depends on it |
| Embedded replicas | Not supported until step 1 shows a read after a commit sees it | Supported from the start |

## Out of scope

- A D1 adapter, and creating or configuring a Turso account. The owner supplies a hosted database if they want that run.
- Changes to `src/`, etchd-postgres or etchd-sqlite. If the interface or the suite needs a change, stop and report it.
- Moving stores to their own repos, publishing, and CI.

## Done when

- `npm run build:all`, `npm run typecheck:all` and `npm run test:all` pass from the root.
- The conformance suite passes against a local file and against a libSQL server in Docker, from the same store code with no mode-specific branch.
- `bun run build` and `bun run typecheck` pass in `stores/etchd-libsql`, and the local conformance tests pass under `bun test`.

## Report back

1. What was built and how it was verified, including anything not run.
2. The result of each unchecked item above, and whether the tests were also run against a real hosted database.
3. Each default you changed, and why.
4. Every place the `Store` interface or the conformance suite got in the way of a one-round-trip commit.
5. Whether this store and etchd-sqlite should stay separate packages.

## Rules of the repo

- Comments state intent, and only where it is not obvious. Never a comment that says what the code does.
- Work on a branch off `main`. Commit and open a pull request only when the owner asks. End commit messages with a `Co-Authored-By:` trailer naming your tool.
- Keep the owner's name, email and project details out of requests to outside services.
