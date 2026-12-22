import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, inject } from 'vitest';
import {
  createJournalHandler,
  createNounService,
  defineResource,
  type NounService,
  StoreError,
  writeContext,
} from 'etchd-base';
import { fromPg } from '../src/client.ts';
import { createPostgresStore } from '../src/store.ts';

type Profile = { identityId: string; email: string; name?: string };

const connectionString = inject('databaseUrl');
const pool = new pg.Pool({ connectionString, max: 5 });
const profile = defineResource<Profile, 'EMAIL_UPDATED' | 'NAME_UPDATED'>({
  ownerId: (p) => p.identityId,
  actions: ['EMAIL_UPDATED', 'NAME_UPDATED'],
});
let profiles: NounService<Profile, 'EMAIL_UPDATED' | 'NAME_UPDATED'>;
const as = <R>(actor: string, fn: () => R) => writeContext.run({ actor }, fn);

beforeAll(async () => {
  await pool.query('drop table if exists "Resources", "Journal", "IdempotentResources"');
  profiles = createNounService({ store: await createPostgresStore(fromPg(pool)), resource: profile });
});

beforeEach(() => pool.query('truncate "Resources", "Journal", "IdempotentResources"'));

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

    const response = await createJournalHandler(profiles)(new Request('http://service.test/v1/journal?clock=1'));
    const { entries } = (await response.json()) as { entries: Array<{ clock: string; resource: { action: string } }> };
    expect(entries.map((entry) => [entry.clock, entry.resource.action])).toEqual([
      ['2', 'EMAIL_UPDATED'],
      ['3', 'NAME_UPDATED'],
    ]);
  });

  it('replays concurrent keyed creates and rolls back the losing write', async () => {
    const store = await createPostgresStore(fromPg(pool));
    let lookups = 0;
    let release!: () => void;
    const bothLookedUp = new Promise<void>((resolve) => {
      release = resolve;
    });
    const racing = createNounService({
      resource: profile,
      store: {
        ...store,
        async getIdempotency(key) {
          const record = await store.getIdempotency(key);
          if (++lookups <= 2) {
            expect(record).toBeNull();
            if (lookups === 2) release();
            await bothLookedUp;
          }
          return record;
        },
      },
    });
    const body = { identityId: 'alice', email: 'alice@example.com' };
    const [first, second] = await as('alice', () =>
      Promise.all([
        racing.create(body, { idempotencyKey: 'signup-race' }),
        racing.create(body, { idempotencyKey: 'signup-race' }),
      ]),
    );

    expect(second).toEqual(first);
    expect(lookups).toBe(3);
    expect(await store.getIdempotency('signup-race')).toMatchObject({ id: first!.id, ownerId: 'alice' });
    const { rows } = await pool.query(`
      select
        (select count(*)::int from "Resources") as resources,
        (select count(*)::int from "Journal") as journal,
        (select count(*)::int from "IdempotentResources") as keys
    `);
    expect(rows[0]).toEqual({ resources: 1, journal: 1, keys: 1 });
    expect(await store.maxClock()).toBe(1n);
  });
  it('fails with StoreError, writing nothing, when the journal runs out of clocks', async () => {
    await pool.query(
      `insert into "Journal" (clock, created_at, resource, meta) values (9223372036854775807, now(), '{}', '{}')`,
    );
    const body = { identityId: 'alice', email: 'alice@example.com' };
    await expect(as('alice', () => profiles.create(body))).rejects.toThrow(StoreError);
    await expect(as('alice', () => profiles.create(body))).rejects.toThrow('run out of clocks');
    const [row] = (await pool.query('select count(*)::int as n from "Resources"')).rows;
    expect(row.n).toBe(0);
  });
});
