import { describe, expect, it } from 'vitest';
import { createJournalHandler } from '../src/journal-handler.ts';
import type { Store } from '../src/types.ts';
import { as, setup } from './fixtures.ts';

const BASE = 'http://service.test';

async function seeded(count: number) {
  const { store, profiles } = setup();
  for (let i = 0; i < count; i++) {
    await as('writer', () => profiles.create({ identityId: `owner-${i}`, email: `user${i}@example.com` }));
  }
  return { store, profiles };
}

type JournalResponse = {
  entries: Array<{ clock: string; resource: unknown; meta: unknown }>;
  maxClock?: string;
  error?: string;
};

async function body(response: Response) {
  return { status: response.status, json: (await response.json()) as JournalResponse };
}

describe('journal handler', () => {
  it('serves maxClock as a string', async () => {
    const { profiles } = await seeded(3);
    const journal = createJournalHandler(profiles);
    expect(await body(await journal(new Request(`${BASE}/v1/maxClock`)))).toEqual({
      status: 200,
      json: { maxClock: '3' },
    });
  });

  it('serves entries after an exclusive clock, oldest first', async () => {
    const { profiles } = await seeded(5);
    const journal = createJournalHandler(profiles);

    const all = await body(await journal(new Request(`${BASE}/v1/journal`)));
    expect(all.status).toBe(200);
    expect(all.json.entries.map((entry) => entry.clock)).toEqual(['1', '2', '3', '4', '5']);
    expect(all.json.entries[0]).toMatchObject({ resource: { version: 1 }, meta: { actor: 'writer' } });

    const page = await body(await journal(new Request(`${BASE}/v1/journal?clock=2&limit=2`)));
    expect(page.json.entries.map((entry) => entry.clock)).toEqual(['3', '4']);
  });

  it('lowers a limit above the maximum', async () => {
    const { profiles } = await seeded(4);
    const journal = createJournalHandler(profiles, { maxLimit: 2 });
    const page = await body(await journal(new Request(`${BASE}/v1/journal?limit=50`)));
    expect(page.json.entries).toHaveLength(2);
  });

  it('answers bad requests with 400, 404, 405 and 401', async () => {
    const { profiles } = await seeded(1);
    const journal = createJournalHandler(profiles);
    const status = async (path: string, init?: RequestInit) => (await journal(new Request(`${BASE}${path}`, init))).status;

    expect(await status('/v1/journal?clock=-1')).toBe(400);
    expect(await status('/v1/journal?clock=abc')).toBe(400);
    expect(await status('/v1/journal?clock=9223372036854775808')).toBe(400);
    expect(await status('/v1/journal?clock=9223372036854775807')).toBe(200);
    expect(await status('/v1/journal?clock=0009223372036854775807')).toBe(200);
    expect(await status(`/v1/journal?clock=${'9'.repeat(100_000)}`)).toBe(400);
    expect(await status('/v1/journal?limit=0')).toBe(400);
    const limitError = async (limit: string) =>
      (await (await journal(new Request(`${BASE}/v1/journal?limit=${limit}`))).json()) as { error: string };
    for (const limit of ['0', '-1', 'abc']) expect(await limitError(limit)).toEqual({ error: 'limit must be a positive integer' });
    expect(await status('/v1/profile/journal')).toBe(404);
    expect(await status('/v2/profile/journal')).toBe(404);
    expect(await status('/elsewhere')).toBe(404);
    expect(await status('/v1/maxClock', { method: 'POST' })).toBe(405);

    const guarded = createJournalHandler(profiles, { authorize: (request) => request.headers.has('authorization') });
    expect((await guarded(new Request(`${BASE}/v1/maxClock`))).status).toBe(401);
    expect((await guarded(new Request(`${BASE}/v1/maxClock`, { headers: { authorization: 'token' } }))).status).toBe(200);
  });

  it('serves under a base path', async () => {
    const { profiles } = await seeded(1);
    const journal = createJournalHandler(profiles, { basePath: '/internal/' });
    expect((await journal(new Request(`${BASE}/internal/v1/maxClock`))).status).toBe(200);
    expect((await journal(new Request(`${BASE}/internal/v1/journal`))).status).toBe(200);
    expect((await journal(new Request(`${BASE}/v1/maxClock`))).status).toBe(404);
  });

  it('answers 500 when the store fails', async () => {
    const { store } = await seeded(1);
    const broken: Store = { ...store, readJournal: () => Promise.reject(new Error('connection lost')) };
    const { profiles } = setup(broken);
    const response = await createJournalHandler(profiles)(new Request(`${BASE}/v1/journal`));
    expect(await body(response)).toEqual({ status: 500, json: { error: 'journal unavailable' } });
  });
});

describe('journal handler options', () => {
  it('rejects limits that are not positive integers when the handler is created', () => {
    const { profiles } = setup();
    for (const options of [
      { defaultLimit: 0 },
      { maxLimit: Infinity },
      { maxLimit: 2.5 },
      { defaultLimit: Number.NaN },
      { maxLimit: Number.MAX_SAFE_INTEGER },
    ]) {
      expect(() => createJournalHandler(profiles, options)).toThrow(RangeError);
    }
    expect(() => createJournalHandler(profiles, { maxLimit: Number.MAX_SAFE_INTEGER - 1 })).not.toThrow();
  });
});
