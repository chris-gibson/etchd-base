import { describe, expect, it } from 'vitest';
import { createMemoryStore, type StoredResource, type Page } from 'etchd-base';
import { createApp } from '../src/app.ts';
import { createJwtAuth } from '../src/auth.ts';
import type { Profile } from '../src/profile.ts';

type StoredProfile = StoredResource<Profile>;
const readProfile = (response: Response) => response.json() as Promise<StoredProfile>;
const readPage = (response: Response) => response.json() as Promise<Page<Profile>>;
const readJournal = (response: Response) => response.json() as Promise<{ entries: { clock: string }[] }>;

const jwtSecret = 'test-signing-key-at-least-32-bytes-long';
const auth = createJwtAuth(jwtSecret);
const bearer = `Bearer ${(await auth.mint('identity-1')).access_token}`;
const otherBearer = `Bearer ${(await auth.mint('other')).access_token}`;

const body = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' };
function setup(journalToken?: string) {
  const store = createMemoryStore();
  const app = createApp(store, { journalToken, jwtSecret });
  const request = (path: string, data?: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { Authorization: bearer, 'Content-Type': 'application/json', ...headers },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const create = async () => (await request('/profiles', body)).json() as Promise<StoredResource<Profile>>;
  return { store, app, request, create };
}

describe('profile service', () => {
  it('serves Swagger and its spec publicly while keeping API identity checks', async () => {
    const { app } = setup();
    const redirect = await app.request('/');
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('Location')).toBe('/docs');
    const docs = await app.request('/docs');
    expect(docs.status).toBe(200);
    expect(await docs.text()).toContain('swagger-ui');
    for (const asset of ['swagger-ui.css', 'swagger-ui-bundle.js', 'swagger-ui-standalone-preset.js', 'init.js']) {
      expect((await app.request(`/docs/${asset}`)).status).toBe(200);
    }
    const spec = await app.request('/openapi.json');
    expect(spec.status).toBe(200);
    const document = await spec.json() as { openapi: string; paths: Record<string, unknown> };
    expect(document.openapi).toBe('3.1.0');
    expect(Object.keys(document.paths)).toHaveLength(12);
    expect((await app.request('/profiles')).status).toBe(401);
  });

  it('creates the profile under the identity ID with an ETag and request context', async () => {
    const { request, store } = setup();
    const response = await request('/profiles', { ...body, identityId: 'spoofed' }, { 'X-Correlation-Id': 'trace-1' });
    expect(response.status).toBe(201);
    expect(response.headers.get('ETag')).toBe('"1"');
    const profile = await readProfile(response);
    expect(profile).toMatchObject({ id: 'identity-1', ownerId: 'identity-1' });
    expect(profile.resource.identityId).toBe('identity-1');
    expect((await store.readJournal(0n, 100))[0].meta).toMatchObject({ actor: 'identity-1', correlationId: 'trace-1' });
  });

  it('allows one profile per identity', async () => {
    const { request, create, store } = setup();
    await create();
    expect((await request('/profiles', body)).status).toBe(409);
    expect((await request('/profiles', body, { 'Idempotency-Key': 'second' })).status).toBe(409);
    expect((await request('/profiles', { ...body, id: 'identity-1' }, { Authorization: otherBearer })).status).toBe(201);
    expect(await store.maxClock()).toBe(2n);
  });

  it('replays creates and rejects key reuse with a different body', async () => {
    const { request, store } = setup();
    const headers = { 'Idempotency-Key': 'create-1' };
    const first = await request('/profiles', body, headers);
    const replay = await request('/profiles', body, headers);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(await first.json());
    expect((await request('/profiles', { ...body, firstName: 'Grace' }, headers)).status).toBe(422);
    expect(await store.maxClock()).toBe(1n);
  });

  it.each([
    { firstName: '' }, { firstName: 'x'.repeat(101) }, { lastName: '' }, { lastName: 'x'.repeat(101) },
    { email: 'invalid' }, { phoneNumber: '5551234' }, { age: -1 }, { age: 151 }, { age: 1.5 },
    { heightCm: 0 }, { heightCm: 301 }, { age: null },
  ])('rejects invalid profile values %j', async (invalid) => {
    const { request } = setup();
    const response = await request('/profiles', { ...body, ...invalid });
    expect(response.status).toBe(422);
    expect(((await response.json()) as { issues: unknown[] }).issues.length).toBeGreaterThan(0);
  });

  it('reads with ETags and isolates owners', async () => {
    const { request, create } = setup();
    const profile = await create();
    const read = await request(`/profiles/${profile.id}`);
    expect(read.status).toBe(200);
    expect(read.headers.get('ETag')).toBe('"1"');
    expect(await read.json()).toEqual(profile);
    expect((await request(`/profiles/${profile.id}`, undefined, { Authorization: otherBearer })).status).toBe(404);
    expect((await request(`/profiles/${profile.id}/updateEmail`, { email: 'other@example.com' }, {
      Authorization: otherBearer, 'If-Match': '1',
    })).status).toBe(404);
  });

  it.each([
    ['updateFirstName', 'firstName', 'Grace', 'FIRST_NAME_UPDATED'],
    ['updateLastName', 'lastName', 'Hopper', 'LAST_NAME_UPDATED'],
    ['updateEmail', 'email', 'grace@example.com', 'EMAIL_UPDATED'],
    ['updatePhoneNumber', 'phoneNumber', '+15551234567', 'PHONE_NUMBER_UPDATED'],
    ['updateAge', 'age', 85, 'AGE_UPDATED'],
    ['updateHeight', 'heightCm', 170.5, 'HEIGHT_UPDATED'],
  ])('%s updates one field and journals its action', async (endpoint, field, value, action) => {
    const { request, create, store } = setup();
    const profile = await create();
    const response = await request(`/profiles/${profile.id}/${endpoint}`, { [field]: value, emailIgnored: 'ignored' }, { 'If-Match': '"1"' });
    expect(response.status).toBe(200);
    expect(response.headers.get('ETag')).toBe('"2"');
    const updated = await readProfile(response);
    expect(updated.resource).toEqual({ ...profile.resource, [field]: value });
    const entries = await store.readJournal(0n, 100);
    expect(entries.map((e) => e.resource.action)).toEqual(['CREATED', action]);
  });

  it.each([
    ['updatePhoneNumber', 'phoneNumber', '+15551234567'], ['updateAge', 'age', 42], ['updateHeight', 'heightCm', 180],
  ])('%s clears only on explicit null', async (endpoint, field, value) => {
    const { request, store } = setup();
    const profile = await readProfile(await request('/profiles', { ...body, [field]: value }));
    expect((await request(`/profiles/${profile.id}/${endpoint}`, {}, { 'If-Match': '1' })).status).toBe(422);
    const cleared = await request(`/profiles/${profile.id}/${endpoint}`, { [field]: null }, { 'If-Match': '1' });
    expect(cleared.status).toBe(200);
    expect((await readProfile(cleared)).resource).not.toHaveProperty(field);
    expect(await store.maxClock()).toBe(2n);
  });

  it.each([undefined, '', 'garbage', '0', '-1', '1.5', '*', 'W/"1"'])('requires a usable version (%s)', async (version) => {
    const { request, create } = setup();
    const profile = await create();
    expect((await request(`/profiles/${profile.id}/updateEmail`, { email: 'new@example.com' },
      version === undefined ? {} : { 'If-Match': version })).status).toBe(428);
  });

  it('returns 409 on stale versions and leaves no-op writes unjournaled', async () => {
    const { request, create, store } = setup();
    const profile = await create();
    const path = `/profiles/${profile.id}/updateEmail`;
    expect((await request(path, { email: body.email }, { 'If-Match': '1' })).status).toBe(200);
    expect(await store.maxClock()).toBe(1n);
    expect((await request(path, { email: 'new@example.com' }, { 'If-Match': '1' })).status).toBe(200);
    expect((await request(path, { email: 'new@example.com' }, { 'If-Match': '1' })).status).toBe(409);
    expect(await store.maxClock()).toBe(2n);
  });

  it.each([['Grace', 'Hopper', 3, 3], ['Ada', 'Hopper', 2, 2], ['Grace', 'Lovelace', 2, 2], ['Ada', 'Lovelace', 1, 1]])(
    'atomically updates names (%s %s), including no-ops', async (firstName, lastName, version, clock) => {
      const { request, create, store } = setup();
      const profile = await create();
      const response = await request(`/profiles/${profile.id}/updateName`, { firstName, lastName }, { 'If-Match': '1' });
      expect(response.status).toBe(200);
      expect((await readProfile(response)).version).toBe(version);
      expect(await store.maxClock()).toBe(BigInt(clock));
      const entries = (await store.readJournal(1n, 100));
      if (entries.length === 2) {
        expect(entries.map((e) => e.resource.action)).toEqual(['FIRST_NAME_UPDATED', 'LAST_NAME_UPDATED']);
        expect(entries[0].meta.commitId).toBe(entries[1].meta.commitId);
      }
      expect((await request(`/profiles/${profile.id}/updateName`, { firstName: 'Changed', lastName }, { 'If-Match': '99' })).status).toBe(409);
      expect(await store.maxClock()).toBe(BigInt(clock));
    },
  );

  it('lists only the caller’s profile', async () => {
    const { request, create } = setup();
    const profile = await create();
    await request('/profiles', body, { Authorization: otherBearer });
    for (const path of ['/profiles', '/profiles?limit=1']) {
      expect(await readPage(await request(path))).toEqual({ items: [profile], next: null });
    }
    expect(await readPage(await request(`/profiles?after=${profile.id}`))).toEqual({ items: [], next: null });
    expect((await request('/profiles?limit=invalid')).status).toBe(422);
  });

  it('serves ordered journals with string clocks and exclusive cursors', async () => {
    const { request, create } = setup();
    await create();
    await request('/profiles', body, { Authorization: otherBearer });
    const response = await request('/internal/v1/journal?clock=0');
    expect(response.status).toBe(200);
    expect((await readJournal(response)).entries.map((e: { clock: string }) => e.clock)).toEqual(['1', '2']);
    expect(await (await request('/internal/v1/maxClock')).json()).toEqual({ maxClock: '2' });
    expect((await readJournal(await request('/internal/v1/journal?clock=1'))).entries).toHaveLength(1);
    expect((await request('/internal/v1/journal?clock=bad')).status).toBe(400);
  });

  it('requires identity on all routes and optionally protects the journal', async () => {
    const { app, request } = setup('secret');
    expect((await app.request('/profiles')).status).toBe(401);
    expect((await app.request('/internal/v1/maxClock')).status).toBe(401);
    expect((await request('/internal/v1/maxClock')).status).toBe(401);
    expect((await request('/internal/v1/maxClock', undefined, { 'X-Journal-Token': 'wrong' })).status).toBe(401);
    expect((await request('/internal/v1/maxClock', undefined, { 'X-Journal-Token': 'secret' })).status).toBe(200);
  });
});
