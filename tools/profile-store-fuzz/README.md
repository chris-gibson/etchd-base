# Profile service store fuzzer

Run the example profile service on loopback and send real HTTP requests. A seeded client models the expected profiles and journal in memory. A second fuzzer submits multi-resource commits directly to the store. Both exit nonzero on a mismatch.

## Run

Use Node 26 and Python 3. The fuzzer and `examples/profile-service` both use `etchd-base` from this checkout, which must be built, and the stores come from npm. Bun is needed for `bun-sqlite`. Docker is needed for PostgreSQL and the libSQL server. Each run gets fresh local files and disposable containers. The runner prints the result for each configuration and retains evidence in a new output directory.

```sh
npm ci
npm run build
(cd examples/profile-service && npm ci)
(cd tools/profile-store-fuzz && npm ci)
python3 tools/profile-store-fuzz/run.py --output /tmp/profile-fuzz-001
```

Defaults use one backend at a time, two HTTP workers, 20 requests per second, two contenders per race, and up to five direct-store proposals per second. The full matrix covers memory, PostgreSQL 17 and 18, Node SQLite, Bun SQLite, a local libSQL file and the pinned libSQL HTTP server. Use `--service` to run another copy of the service. The manifest fingerprints the actual JS build and the service source. Per-store results include runtime and database versions and the Docker image ID where applicable.

To exercise the large workload used for the initial verification:

```sh
python3 tools/profile-store-fuzz/run.py --output /tmp/profile-fuzz-large \
  --seed 19770329 --profiles 4096 --rounds 8 --concurrency 16 --race-width 8 --rate 0 --jobs 3
```

To narrow a failure, keep the seed, profile count, rounds, rate, race width and concurrency, then select a backend with `--stores libsql-server` or `--stores pg17 pg18`. The seed controls the generated values, operation mix and per-profile history. Database IDs, timestamps, interleaving, and which contender wins a race can vary. The HTTP deadline is 30 seconds. A timeout fails the run and the harness does not replay that write automatically.

To test an unreleased store, run `npm pack` in its repo, then install the tarball here with `npm install --no-save <tarball>`. A linked checkout won't work, because it would load its own copy of `etchd-base`.

## Verification

- **HTTP workload.** Each profile has a deterministic stream of edits across all six fields, two-action renames, reads, retries, no-ops, invalid payloads, version failures and cross-owner access attempts. The client derives expected bodies, actions, ETags and versions from the requests it generated. Each profile has its own identity, whose ID must also be the profile's ID. It accepts server-generated creation times only after checking their format.
- **Contention.** For each of up to 32 additional profiles, concurrent requests race to create the same profile with the same key. All contenders must receive the same resource. The same number of writers then race on one ETag. Exactly one must change the row, and the journal must contain that winner's submitted value.
- **Readback.** The harness restarts the service process for persistent stores, reconnects with the same credentials, and walks every page of the journal and every owner's sorted list. It checks actors, correlation IDs, per-version payloads, clocks, idempotency keys, and adjacent snapshots in a two-change rename. Every final row must equal its last journal snapshot. It retries a sample of the create keys after reopening, and checks that a second create for those identities is refused. Each identity has one profile, so multi-row owner lists are covered by the store contract, not over HTTP.
- **Store contract.** `--contract-steps` sets the number of two-resource proposals per backend. The model covers creates, updates, ownership changes and soft deletions, plus a stale second resource or a conflicting idempotency key after the resource writes. It verifies both rows, the key and the clock after every proposal, and checks the final owner lists and journal. The direct test uses a separate key and owner namespace.
- **Cross-store comparison.** The runner compares successful HTTP runs on counts, status distributions and the model digest. An offline auditor can compare the captured journal to another store's oracle while allowing database-generated identifiers and legal race winners to differ.

Each successful HTTP run produces `expected.ndjson.gz`, `journal.ndjson.gz` and `result.json`. A successful direct-store run produces `contract.json`. HTTP and direct-store failures produce `failure.json` and `contract-failure.json`, respectively. The runner keeps diagnostic logs and removes its temporary databases.

Recheck captured data without a running service:

```sh
python3 tools/profile-store-fuzz/audit.py /tmp/profile-fuzz-001/pg18
python3 tools/profile-store-fuzz/audit.py --reference /tmp/profile-fuzz-001/memory \
  /tmp/profile-fuzz-001/pg17 /tmp/profile-fuzz-001/pg18
```

The exercised deployment is one service process per backend. The persistence check is a graceful service restart. Database crash recovery, multiple application instances and hosted Turso require separate runs.
