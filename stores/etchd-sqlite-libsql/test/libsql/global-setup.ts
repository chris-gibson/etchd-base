import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createClient } from '@libsql/client';
const exec = promisify(execFile);
export default async function setup() {
  if (process.env.ETCHD_TEST_LIBSQL_URL) return;
  const name = `etchd-libsql-test-${process.pid}-${Date.now()}`;
  await exec('docker', [
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    '--publish',
    '127.0.0.1::8080',
    // Without it, this server can stop accepting writes: https://github.com/tursodatabase/libsql/issues/2286
    '--env',
    'SQLD_CHECKPOINT_INTERVAL_S=5',
    'ghcr.io/tursodatabase/libsql-server@sha256:6dd3eb276d9d3604e4a48ac4a999a2e267814732d57d7e94c04ba71482333a67',
  ]);
  const teardown = async () => {
    await exec('docker', ['stop', name]);
  };
  try {
    const { stdout } = await exec('docker', ['port', name, '8080/tcp']);
    const url = `http://127.0.0.1:${stdout.trim().split(':').at(-1)}`;
    const client = createClient({ url });
    const deadline = Date.now() + 30000;
    try {
      for (;;) {
        try {
          await client.execute('select 1');
          break;
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    } finally {
      client.close();
    }
    process.env.ETCHD_TEST_LIBSQL_URL = url;
    return teardown;
  } catch (error) {
    await teardown();
    throw error;
  }
}
