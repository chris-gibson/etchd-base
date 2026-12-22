# Example profile service

A Hono service showing etchd-base resource writes, per-property RPC actions, optimistic versions,
create idempotency, an atomic two-write commit, and Fetch journal endpoints. Requires Node 26.

> **Before you copy this:** `POST /auth/token` is public and gives a valid token to anyone, for any identity.
> It stands in for a real login so the example runs on its own. Replace it before anyone else can reach the service.

The service has its own dependencies and is not a workspace. It uses the library from this checkout, so build
that first, then run these from this directory:

```sh
(cd ../.. && npm ci && npm run build:all)
npm ci
npm run build
npm run typecheck
npm test
npm start
```

Open [Swagger UI](http://localhost:3000/docs) to explore and call every endpoint. The root URL
redirects there. `/openapi.json` serves the OpenAPI 3.1 document. These documentation routes
are public. Use `POST /auth/token` with `{ "identityId": "example-identity" }` to mint a token.
In Swagger’s **Authorize** dialog, paste its `access_token` into BearerAuth (without the Bearer
prefix). Every API request requires `Authorization: Bearer <access_token>`.
Swagger UI assets are served locally, without a CDN. The page detects your system dark-mode
preference on load; the lightbulb button in its top bar switches between light and dark mode.

With no `DATABASE_URL`, the service uses memory: restarting loses all data. To use Postgres 17,
from this directory:

```sh
docker compose up -d --wait
DATABASE_URL=postgres://etchd:etchd@localhost:5432/profiles npm start
```

The store creates its tables at startup. Compose keeps data in a volume; `docker compose down`
stops the database. `PORT` defaults to 3000. `JOURNAL_TOKEN`, when nonempty, requires
`X-Journal-Token: <token>` in addition to the bearer JWT on the journal routes. When unset,
any valid JWT can read the journal. The journal spans all owners.

JWTs are signed with HS256 and verified for signature, algorithm, issuer, audience, subject, and expiry.
They expire after one hour. Set `JWT_SECRET` to a random secret of at least 32 bytes to keep tokens
valid across restarts or service instances. When unset, a random key is generated per app instance;
restarting invalidates its tokens. `sub` supplies the profile owner and write actor. The old
`X-Identity-Id` header is ignored.

**The public token-minting endpoint is for development only.** It accepts any identity without
checking credentials, so anyone who can reach it can mint tokens for that identity. Replace it with
a trusted authentication provider before using this as a real authentication boundary.
A profile's ID is its identity's ID, so each identity has one profile. A second create returns 409 unless
it replays the first one's idempotency key.

## Walk-through

With the memory service running and `JOURNAL_TOKEN` unset, run these commands in another shell.
They require curl and Node 26. The same commands work on the Postgres service.

```sh
base=http://localhost:3000
identity=example-identity
token=$(curl --fail-with-body -sS "$base/auth/token" \
  -H 'Content-Type: application/json' -d '{"identityId":"example-identity"}' \
  | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).access_token)')

created=$(curl --fail-with-body -sS "$base/profiles" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-create-1' \
  -d '{"firstName":"Ada","lastName":"Lovelace","email":"ada@example.com"}')
printf '%s\n' "$created"
id=$(printf '%s' "$created" | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).id)')

curl --fail-with-body -sS -i "$base/profiles/$id" -H "Authorization: Bearer $token"

curl --fail-with-body -sS -i "$base/profiles/$id/updateEmail" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  -H 'If-Match: "1"' -d '{"email":"ada.updated@example.com"}'

curl --fail-with-body -sS "$base/internal/v1/maxClock" -H "Authorization: Bearer $token"
curl --fail-with-body -sS "$base/internal/v1/journal?clock=0" -H "Authorization: Bearer $token"
```

Use a fresh identity and idempotency key for a new walk-through against an existing database. Replaying the same
key and create body returns the existing resource with 201, even if it has since been updated.
The update above then needs its current ETag. Reusing the key with a different body returns 422.

## Endpoints

All paths start at the server root. Writes return the stored resource wrapper (including `resource`,
`id`, `version`, and audit metadata). Create and individual reads and updates return a quoted version ETag.
`ownerId` and the write actor come from the verified JWT `sub`, overriding any create body identity.
The library derives ownership from the resource, so the stored profile holds `identityId` too.
The service passes the same `sub` to `create` as the profile's `id`.

| Method and path | Body or query |
| --- | --- |
| `POST /auth/token` | `{ "identityId": "example-identity" }`; public development token minting |
| `POST /profiles` | Required `firstName`, `lastName`, `email`; optional `phoneNumber`, `age`, `heightCm` |
| `GET /profiles/:id` | No body; another owner's profile returns 404 |
| `GET /profiles` | Optional `after` and positive integer `limit` (default 100); returns `{ items, next }` |
| `POST /profiles/:id/updateFirstName` | `{ "firstName": "Grace" }` |
| `POST /profiles/:id/updateLastName` | `{ "lastName": "Hopper" }` |
| `POST /profiles/:id/updateEmail` | `{ "email": "grace@example.com" }` |
| `POST /profiles/:id/updatePhoneNumber` | `{ "phoneNumber": "+15551234567" }` or null to clear |
| `POST /profiles/:id/updateAge` | `{ "age": 85 }` or null to clear |
| `POST /profiles/:id/updateHeight` | `{ "heightCm": 170.5 }` or null to clear |
| `POST /profiles/:id/updateName` | Both `firstName` and `lastName`; two actions in one atomic commit |
| `GET /internal/v1/maxClock` | Largest safe journal clock, as a string |
| `GET /internal/v1/journal` | Exclusive `clock` (default 0), `limit` (default 100, maximum 1000) |

Names are 1–100 characters; email must be valid; phone numbers use E.164 syntax; age is an integer
0–150; height in centimeters is greater than 0 and at most 300. Optional properties are absent after
clearing. An RPC body must name its property; unrelated fields are ignored. `X-Correlation-Id` is
passed into write context. Mutators are synchronous.

Every update requires `If-Match`, using the last ETag (quoted or numeric). Missing or unusable versions
return 428; stale versions return 409. Retrying an update that landed returns 409: read the profile
again. A no-op returns 200 without changing its version or journal. `updateName` advances the version
once per changed name, up to twice. Creates alone accept `Idempotency-Key`.

The app has one error handler using `httpStatusOf`; `ValidationError` responses include `issues`.
`src/app.ts` accepts a store, JWT signing secret, and journal options, independent of environment variables and listening;
`src/main.ts` selects the store and starts the Node adapter. Tests call the app directly with a memory
store and need no Docker. `tools/profile-store-fuzz` runs this service against every store.

## API observations

- `updateName`: transaction writes do not return intermediate versions during recording. The endpoint
  must read the current profile and calculate whether the first name changes, then supply either the
  original version or original + 1 to the second write. The first write still guards against races.
- Optional-field RPCs: the resource schema permits missing optional fields, so validating only the final
  resource would allow an empty update body. The route validates the named field separately and removes
  it explicitly for null. Schema constraints are reused from `ProfileSchema`.
- Lists: invalid `limit` values throw a plain `RangeError` in the library, which `httpStatusOf` maps to
  500. The endpoint validates that query parameter and raises `ValidationError` (422).
- Hono requires a status-code union for `c.json`, while `httpStatusOf` returns `number`; the single error
  handler needs a `ContentfulStatusCode` assertion.
