# etchd-base
A typescript implementation of a journaled microservice framework

```sh
npm install etchd-base
```

Needs Node 26 or later.

Service code writes resources. Every write appends a journal entry in the same atomic commit, so no
endpoint ever writes a journal entry by hand, and other services read the journal at their own pace.

```ts
import { createMemoryStore, createNounService, defineResource, writeContext } from 'etchd-base';

const profile = defineResource<Profile>({
  ownerId: (p) => p.identityId,
  schema: ProfileSchema, // optional, any Standard Schema validator
  actions: ['EMAIL_UPDATED'],
});

const profiles = createNounService({ store: createMemoryStore(), resource: profile });

// once per request: who is writing
app.use((req, res, next) => writeContext.run({ actor: req.user.id }, next));

const created = await profiles.create(body, { idempotencyKey: req.header('Idempotency-Key') });
await profiles.update(ownerId, created.id, {
  expectedVersion: Number(req.header('If-Match')),
  action: 'EMAIL_UPDATED',
  mutate: (current) => ({ ...current, email: body.email }),
});
```

Writes return the stored resource.

`create` generates a UUIDv7 id unless you pass one, for a resource that shares its id with something else:

```ts
await profiles.create(body, { id: identityId });
```

An id follows the same rules as an owner id. Creating one that is taken throws `VersionConflictError`, whoever owns
it and even if it was deleted, so choose the id in the service rather than accepting any id a client sends.

## Owners and authorization

etchd-base never sees tokens: the app authenticates the caller and decides which owner a request acts for.
`get`, `listByOwner`, `update` and `delete` take that `ownerId`, and treat another owner's resource as
missing (404), so a user request cannot reach someone else's data.

`getById(id)` and `getMany(ids)` ignore the owner. They are for machine-level authorization only, such as a
service or admin token allowed to read every owner's data, or an app that applies its own sharing rules and
answers 403 itself. Check the caller before calling them. Each result carries its `ownerId`, so a machine
can read by id and then update or delete with that owner. Reading every change across owners goes through
the journal instead.

`listByOwner(ownerId, { limit, after })` returns a page and a `next` cursor, which is null on the last page. `limit`
is required. Pass `limit: 'all'` to load everything an owner has at once, where you know that stays small.

| Error | When | `httpStatusOf` |
| --- | --- | --- |
| `VersionConflictError` | The expected version is stale, the resource changed since it was read, or a create names an id that is taken | 409 |
| `PreconditionRequiredError` | An update or delete has no usable expected version, such as a request without `If-Match` | 428 |
| `NotFoundError` | The resource is missing, soft-deleted or belongs to another owner | 404 |
| `ReplayedResourceGoneError` | A replayed idempotency key points at a resource that is now deleted or belongs to another owner; a `NotFoundError` | 404 |
| `ValidationError` | The resource fails its schema, or it, its id, its owner id or a list cursor breaks the rules under [What a resource may hold](#what-a-resource-may-hold) | 422 |
| `InvalidIdempotencyKeyError` | An idempotency key is not a well-formed string of 1 to 255 characters with no NUL; `null` and `undefined` mean no key | 400 |
| `IdempotencyKeyReuseError` | An idempotency key is reused with a different body, action or id | 422 |
| `CommitTooLargeError` | The commit exceeds the store's limits; nothing was written | 413 |
| `StoreError` | The store failed; the write may or may not have been committed | 503 |
| `MissingWriteContextError` | A write ran outside `writeContext.run` | 500 |
| `MalformedCommitError` | A store was handed a commit that breaks the `Commit` rules, which means a bug in the code that built it; nothing was written | 500 |

`httpStatusOf(error)` returns the status in the last column, and 500 for anything else, so an endpoint
needs one catch:

```ts
try {
  return Response.json(await profiles.create(body, { idempotencyKey }), { status: 201 });
} catch (error) {
  return Response.json({ error: error instanceof EtchdError ? error.message : 'internal error' }, {
    status: httpStatusOf(error),
  });
}
```

## What a resource may hold

The same rules apply on every store, so data that works on one works on all of them:

- A resource is a JSON document. It is converted before it is stored, so a write returns exactly what a later
  read will: a `Date` becomes a string and `undefined` properties are dropped. Use string dates in the type.
- No text may contain a NUL character or a lone surrogate, object keys included.
- An id or owner id is a string of 1 to 255 characters.
- The schema runs on every write, so an update validates an already stored resource again. It must accept its
  own output, and a transform must leave a transformed value alone; hash a password before the write, not in the schema.
- `actor` in the write context is required. A bad `actor`, `impersonatedBy` or `correlationId` throws a
  `TypeError` (500), since the app sets them.

One store holds one kind of resource. Give each noun service its own database, or on Postgres its own schema through
`search_path`; two sharing the same tables would read each other's resources and share a journal.

Idempotency keys are shared by everyone using the service. If clients choose their own keys, prefix them with
the caller's id, or two callers picking the same key collide and the second gets a 422. The prefix counts toward
the 255 characters.

## Journal endpoints

`createJournalHandler(profiles, options?)` serves the journal to readers over Fetch `Request`/`Response`, so it
mounts in any framework that can hand over a `Request`:

| Endpoint | Returns |
| --- | --- |
| `GET /v1/maxClock` | `{ "maxClock": "1042" }`: the largest clock a reader can safely read up to |
| `GET /v1/journal?clock=<c>&limit=<n>` | `{ "entries": [...] }`: entries with a clock greater than `c`, oldest first |

- `clock` is exclusive and defaults to 0, so a reader passes the last clock it processed. Clocks are strings in JSON
  and never exceed 2^63 − 1 (`MAX_CLOCK`), so every store can hold them as signed 64-bit integers.
- `limit` defaults to 100 (`defaultLimit`). A larger request is lowered to 1000 (`maxLimit`), not rejected. Both options
  must be positive integers, checked when the handler is created; there is no unlimited setting.
- Bad `clock` or `limit` answers 400, an unknown path 404, a method other than GET or HEAD 405,
  and `authorize` returning false 401. A store failure answers 500.
- `basePath` mounts the endpoints under a prefix, such as `/internal`.

## Layout

| Path | Package | Holds |
| --- | --- | --- |
| `.` | `etchd-base` | Types, the core, the memory store, the journal handler, and the conformance suite (`etchd-base/conformance`) |
| `stores/etchd-postgres` | `etchd-postgres` | The Postgres store |
| `stores/etchd-sqlite-libsql` | `etchd-sqlite-libsql` | The SQLite and libSQL stores: `node:sqlite`, `bun:sqlite`, libSQL files, libSQL servers and Turso |
| `examples/profile-service` | Not published | A Hono service built on the library |
| `tools/profile-store-fuzz` | Not published | A fuzzer that runs the example service against every store |

The store packages live in this repo only during early development, so a change to the store interface
and the matching store fixes land together. Once the interface is final, each store moves to its own
repo and this repo keeps only `etchd-base`.

## Development

Targets Node 26, the current LTS (Bun works too). The Postgres and libSQL server tests need Docker.

```sh
npm install
npm test            # etchd-base only
npm run test:all    # build, then test every package
npm run test:packages    # install the packed packages into an empty project and test them there
```

CI also runs the Bun and libSQL server tests, the example service, and a short fuzz of every store.

The `etchd-postgres` tests start a throwaway Postgres 17 container, run against it and remove it, even
when tests fail. Set `ETCHD_TEST_DATABASE_URL` to use an existing database instead; the tests drop and
recreate the "Resources", "Journal" and "IdempotentResources" tables in it.

Imports name `.ts` files directly. `tsc` rewrites them to `.js` in `dist`, and Node and Bun can run the
sources as they are.

## Releasing

1. In a PR, set the new version with `npm version <version> --no-git-tag-version`, and merge it.
2. Tag that commit on `main` as `v<version>` and push the tag. CI runs again, then the package is staged on npm.
3. Approve the staged version on npmjs.com. Nothing is public until then.

For a prerelease, use a version such as `0.2.0-beta.1`. It is staged under the `next` tag, so only people who run
`npm install etchd-base@next` get it.

GitHub signs in to npm as a trusted publisher, so there is no npm token to store.

## Writing a store

Implement the `Store` interface, call `assertValidCommit` first in `commit`, and run the conformance suite against a real backend:

```ts
import { runStoreConformance } from 'etchd-base/conformance';
import { describe, it } from 'vitest'; // or bun:test, node:test

runStoreConformance({ name: 'my store', create: () => createMyStore(freshDatabase()), describe, it });
```

## License

[MIT](LICENSE)
