import { openStore } from './stores.mjs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { realpathSync } from 'node:fs';

const { BASE_DIR, SERVICE_DIR, FUZZ_SECRET } = process.env;
const appRequire = createRequire(join(SERVICE_DIR, 'package.json'));
const baseRequire = createRequire(join(BASE_DIR, 'package.json'));
if (realpathSync(appRequire.resolve('etchd-base')) !== realpathSync(baseRequire.resolve('etchd-base'))) {
  throw new Error('The service and the selected library resolve different builds of etchd-base');
}
const { createApp } = await import(pathToFileURL(join(SERVICE_DIR, 'src/app.ts')));
const { store, version, closeDatabase } = await openStore();
const app = createApp(store, { jwtSecret: FUZZ_SECRET, journalToken: 'fuzz-reader' });
const { serve } = await import(pathToFileURL(appRequire.resolve('@hono/node-server')));
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, ({ port }) => {
  console.log(JSON.stringify({ port, version, runtime: process.versions.bun || process.version }));
});
process.once('SIGTERM', () => {
  server.close(async () => {
    await closeDatabase();
    process.exit(0);
  });
  server.closeIdleConnections?.();
});
