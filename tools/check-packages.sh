#!/usr/bin/env bash
# Installs the packages the way an npm user would, since the workspace links hide a missing file,
# a bad export or a dependency that only resolves inside this repo.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cd "$root"
npm run build --silent
mkdir "$work/tarballs"
npm pack --silent --pack-destination "$work/tarballs" --include-workspace-root --workspaces
for tarball in "$work"/tarballs/*.tgz; do
  tar -xzOf "$tarball" package/LICENSE >/dev/null 2>&1 || { echo "$tarball has no LICENSE" >&2; exit 1; }
done

mkdir "$work/app"
cd "$work/app"
cat > package.json <<'JSON'
{ "name": "consumer", "private": true, "type": "module" }
JSON
cat > check.test.ts <<'TS'
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { createMemoryStore } from 'etchd-base';
import { runStoreConformance } from 'etchd-base/conformance';
import { createPostgresStore, schemaSql } from 'etchd-postgres';
import { createSqliteStore, fromNodeSqlite } from 'etchd-sqlite-libsql';

if (typeof createPostgresStore !== 'function' || schemaSql.length === 0) throw new Error('etchd-postgres is incomplete');

const suite = (name: string, fn: () => void) => void describe(name, fn);
const test = (name: string, fn: () => Promise<void>) => void it(name, fn);
runStoreConformance({ name: 'memory', create: async () => createMemoryStore(), describe: suite, it: test });
runStoreConformance({
  name: 'sqlite',
  create: () => createSqliteStore(fromNodeSqlite(new DatabaseSync(':memory:'))),
  describe: suite,
  it: test,
});
TS
version_of() { node -p "require('$root/package.json').devDependencies['$1']"; }
npm install --silent --no-audit --no-fund "$work"/tarballs/*.tgz \
  "typescript@$(version_of typescript)" "@types/node@$(version_of @types/node)"
npx tsc --noEmit --strict --skipLibCheck false --target es2025 --module nodenext --types node check.test.ts
npx tsc --noEmit --strict --skipLibCheck false --target es2025 --module esnext --moduleResolution bundler --types node check.test.ts
node --test check.test.ts
