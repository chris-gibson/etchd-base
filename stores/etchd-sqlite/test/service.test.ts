import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createJournalHandler,
  createNounService,
  defineResource,
  type NounService,
  writeContext,
} from 'etchd-base';
import { fromNodeSqlite } from '../src/client.ts';
import { createSqliteStore } from '../src/store.ts';

type Profile = { identityId: string; email: string; name?: string };

const db = new DatabaseSync(':memory:');
const client = fromNodeSqlite(db);
const profile = defineResource<Profile, 'EMAIL_UPDATED' | 'NAME_UPDATED'>({
  ownerId: (p) => p.identityId,
  actions: ['EMAIL_UPDATED', 'NAME_UPDATED'],
});
let profiles: NounService<Profile, 'EMAIL_UPDATED' | 'NAME_UPDATED'>;
const as = <R>(actor: string, fn: () => R) => writeContext.run({ actor }, fn);

beforeAll(async () => {
  profiles = createNounService({ store: await createSqliteStore(client), resource: profile });
});
beforeEach(() => {
  for (const table of ['Resources', 'Journal', 'IdempotentResources']) client.run(`delete from "${table}"`);
});
afterAll(() => db.close());

describe('a noun service on SQLite', () => {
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

    const response = await createJournalHandler(profiles)(
      new Request('http://service.test/v1/journal?clock=1'),
    );
    const { entries } = (await response.json()) as {
      entries: Array<{ clock: string; resource: { action: string } }>;
    };
    expect(entries.map((entry) => [entry.clock, entry.resource.action])).toEqual([
      ['2', 'EMAIL_UPDATED'],
      ['3', 'NAME_UPDATED'],
    ]);
  });

  it('replays concurrent keyed creates and rolls back the losing write', async () => {
    const store = await createSqliteStore(client);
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
    const rows = client.all(`
      select
        (select count(*) from "Resources") as resources,
        (select count(*) from "Journal") as journal,
        (select count(*) from "IdempotentResources") as keys
    `);
    expect(JSON.parse(JSON.stringify(rows[0], (_k, v) => (typeof v === 'bigint' ? Number(v) : v)))).toEqual({
      resources: 1,
      journal: 1,
      keys: 1,
    });
    expect(await store.maxClock()).toBe(1n);
  });
});
