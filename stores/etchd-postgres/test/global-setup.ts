import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

const exec = promisify(execFile);
const IMAGE = 'postgres:17-alpine';
const READY_TIMEOUT_MS = 120_000;

/**
 * Starts a throwaway Postgres in Docker for the test run and removes it afterwards.
 * Set ETCHD_TEST_DATABASE_URL to test against an existing database instead.
 */
export default async function setup(project: TestProject) {
  const external = process.env.ETCHD_TEST_DATABASE_URL;
  if (external) {
    project.provide('databaseUrl', external);
    return;
  }

  const name = `etchd-postgres-test-${process.pid}-${Date.now()}`;
  try {
    await exec('docker', [
      'run', '--detach', '--rm', '--name', name,
      '--env', 'POSTGRES_PASSWORD=etchd', '--env', 'POSTGRES_DB=etchd',
      '--publish', '127.0.0.1::5432',
      IMAGE,
    ]);
  } catch (error) {
    fail(
      'The etchd-postgres tests start Postgres in Docker. Start Docker, or set ETCHD_TEST_DATABASE_URL to an existing database.',
      error,
    );
  }

  const teardown = () => exec('docker', ['stop', name]).then(() => undefined, () => undefined);
  try {
    const { stdout } = await exec('docker', ['port', name, '5432/tcp']);
    const port = stdout.trim().split('\n')[0]!.split(':').at(-1);
    const url = `postgres://postgres:etchd@127.0.0.1:${port}/etchd`;
    await waitUntilReady(url);
    project.provide('databaseUrl', url);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}

// The image initialises over a local socket first, so a TCP connection only succeeds once it is really ready.
async function waitUntilReady(url: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (error) {
      await client.end().catch(() => {});
      if (Date.now() > deadline) fail(`Postgres did not accept connections within ${READY_TIMEOUT_MS / 1000}s`, error);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

// Vitest 5 crashes while printing errors thrown from global setup, so say what went wrong first.
function fail(message: string, cause: unknown): never {
  const detail = cause instanceof Error ? cause.message.trim() : String(cause);
  process.stderr.write(`\n${message}\n${detail}\n\n`);
  throw new Error(message, { cause });
}
