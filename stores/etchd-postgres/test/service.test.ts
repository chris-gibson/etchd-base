import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, inject } from 'vitest';
import { createJournalHandler, createNounService, defineResource, writeContext } from 'etchd-base';
import { fromPg } from '../src/client.ts';
import { createPostgresStore } from '../src/store.ts';

type Profile = { identityId: string; email: string; name?: string };

const connectionString = inject('databaseUrl');
const pool = new pg.Pool({ connectionString, max: 5 });
const profiles = createNounService({
  store: createPostgresStore(fromPg(pool)),
  resource: defineResource<Profile, 'EMAIL_UPDATED' | 'NAME_UPDATED'>({
    type: 'profile',
    ownerId: (p) => p.identityId,
    actions: ['EMAIL_UPDATED', 'NAME_UPDATED'],
  }),
});
const as = <R>(actor: string, fn: () => R) => writeContext.run({ actor }, fn);

beforeAll(async () => {
  await pool.query('DROP TABLE IF EXISTS etchd_resources, etchd_journal, etchd_clock, etchd_idempotency');
  await pool.query(readFileSync(new URL('../sql/schema.sql', import.meta.url), 'utf8'));
});

beforeEach(async () => {
  await pool.query('TRUNCATE etchd_resources, etchd_journal, etchd_idempotency');
  await pool.query('UPDATE etchd_clock SET last_clock = 0');
});

afterAll(() => pool.end());

describe('a noun service on Postgres', () => {
  it('creates, replays, updates with two actions and serves the journal', async () => {
    const body = { identityId: 'alice', email: 'alice@example.com' };
    const created = await as('alice', () => profiles.create(body, { idempotencyKey: 'signup-1' }));
    const replayed = await as('alice', () => profiles.create(body, { idempotencyKey: 'signup-1' }));
    expect(replayed).toEqual(created);

    const [email, name] = await as('alice', () =>
      profiles.commit((tx) => {
        tx.update('alice', created.id, {
          expectedVersion: 1,
          action: 'EMAIL_UPDATED',
          mutate: (p) => ({ ...p, email: 'new@example.com' }),
        });
        tx.update('alice', created.id, {
          expectedVersion: 2,
          action: 'NAME_UPDATED',
          mutate: (p) => ({ ...p, name: 'Alice' }),
        });
      }),
    );
    expect([email!.version, name!.version]).toEqual([2, 3]);
    expect(await profiles.get('alice', created.id)).toEqual(name);

    const response = await createJournalHandler(profiles)(new Request('http://service.test/v1/profile/journal?clock=1'));
    const { entries } = (await response.json()) as { entries: Array<{ clock: string; resource: { action: string } }> };
    expect(entries.map((entry) => [entry.clock, entry.resource.action])).toEqual([
      ['2', 'EMAIL_UPDATED'],
      ['3', 'NAME_UPDATED'],
    ]);
  });
});
