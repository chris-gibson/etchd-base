import { serve } from '@hono/node-server';
import pg from 'pg';
import { createMemoryStore } from 'etchd-base';
import { createPostgresStore, fromPg } from 'etchd-postgres';
import { createApp } from './app.ts';

const pool = process.env.DATABASE_URL
  ? new pg.Pool({ connectionString: process.env.DATABASE_URL }) : undefined;
try {
  const store = pool ? await createPostgresStore(fromPg(pool)) : createMemoryStore();
  const app = createApp(store, { journalToken: process.env.JOURNAL_TOKEN || undefined, jwtSecret: process.env.JWT_SECRET });
  const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (info) => {
    console.log(`Profile service listening on http://localhost:${info.port} (${pool ? 'Postgres' : 'memory'})`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      server.close(async () => { await pool?.end(); });
    });
  }
} catch (error) {
  await pool?.end();
  throw error;
}
