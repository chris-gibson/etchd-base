#!/usr/bin/env bash
# Installs the package the way an npm user would, since running from the repo hides a missing file or a bad export.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cd "$root"
npm pack --silent --pack-destination "$work"
tarball=$(ls "$work"/*.tgz)
tar -xzOf "$tarball" package/LICENSE >/dev/null

mkdir "$work/app"
cd "$work/app"
cat > package.json <<'JSON'
{ "name": "consumer", "private": true, "type": "module" }
JSON
cat > check.test.ts <<'TS'
import { describe, it } from 'node:test';
import { createMemoryStore } from 'etchd-base';
import { runStoreConformance } from 'etchd-base/conformance';

const suite = (name: string, fn: () => void) => void describe(name, fn);
const test = (name: string, fn: () => Promise<void>) => void it(name, fn);
runStoreConformance({ name: 'memory', create: async () => createMemoryStore(), describe: suite, it: test });
TS
version_of() { node -p "require('$root/package.json').devDependencies['$1']"; }
npm install --silent --no-audit --no-fund "$tarball" \
  "typescript@$(version_of typescript)" "@types/node@$(version_of @types/node)"
npx tsc --noEmit --strict --skipLibCheck false --target es2025 --module nodenext --types node check.test.ts
npx tsc --noEmit --strict --skipLibCheck false --target es2025 --module esnext --moduleResolution bundler --types node check.test.ts
node --test check.test.ts
