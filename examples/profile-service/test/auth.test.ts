import { expect, it } from 'vitest';
import { decodeJwt, SignJWT } from 'jose';
import { createMemoryStore } from 'etchd-base';
import { createApp } from '../src/app.ts';
import { JWT_AUDIENCE, JWT_ISSUER } from '../src/auth.ts';

const jwtSecret = 'test-secret-with-at-least-thirty-two-bytes';
const key = new TextEncoder().encode(jwtSecret);
const profileBody = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' };

it('mints tokens publicly and derives owner and actor only from verified subjects', async () => {
  const store = createMemoryStore();
  const app = createApp(store, { jwtSecret });
  const mint = async (identityId: string) => {
    const response = await app.request('/auth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identityId }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const token = await response.json() as { access_token: string; expires_in: number; token_type: string };
    expect(token).toMatchObject({ expires_in: 3600, token_type: 'Bearer' });
    expect(decodeJwt(token.access_token)).toMatchObject({ sub: identityId, iss: JWT_ISSUER, aud: JWT_AUDIENCE });
    return token.access_token;
  };
  const token = await mint('owner-a');
  const response = await app.request('/profiles', {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Identity-Id': 'spoofed', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...profileBody, identityId: 'spoofed' }),
  });
  expect(response.status).toBe(201);
  const profile = await response.json() as { id: string; ownerId: string; updatedBy: string };
  expect(profile).toMatchObject({ ownerId: 'owner-a', updatedBy: 'owner-a' });
  expect((await store.readJournal(0n, 10))[0].meta.actor).toBe('owner-a');
  const otherToken = await mint('owner-b');
  expect((await app.request(`/profiles/${profile.id}`, { headers: { Authorization: `Bearer ${otherToken}` } })).status).toBe(404);
  expect((await app.request('/profiles', { headers: { 'X-Identity-Id': 'owner-a' } })).status).toBe(401);
});

it('rejects invalid subjects on the mint endpoint', async () => {
  const app = createApp(createMemoryStore());
  for (const body of [{}, { identityId: '' }, { identityId: ' ' }, { identityId: 12 }]) {
    const response = await app.request('/auth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(response.status).toBe(422);
  }
});

it('rejects forged, expired, incomplete, and incorrectly scoped tokens', async () => {
  const app = createApp(createMemoryStore(), { jwtSecret });
  const signed = (claims: Record<string, unknown> = {}, signingKey = key, alg = 'HS256') => new SignJWT({
    sub: 'owner-a', iss: JWT_ISSUER, aud: JWT_AUDIENCE, iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600, ...claims,
  }).setProtectedHeader({ alg, typ: 'JWT' }).sign(signingKey);
  const tokens = [
    'not-a-token', await signed({ exp: 1 }), await signed({ nbf: Math.floor(Date.now() / 1000) + 3600 }),
    await signed({ iss: 'wrong' }), await signed({ aud: 'wrong' }), await signed({ sub: '' }),
    await signed({ sub: undefined }), await signed({ exp: undefined }),
    await signed({}, new TextEncoder().encode('different-secret-at-least-thirty-two-bytes')),
    await signed({}, key, 'HS384'),
  ];
  for (const token of tokens) {
    const response = await app.request('/profiles', { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
  }
});

it('allows a configured key across app instances and isolates ephemeral keys', async () => {
  const app = createApp(createMemoryStore(), { jwtSecret });
  const response = await app.request('/auth/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"identityId":"owner-a"}' });
  const { access_token } = await response.json() as { access_token: string };
  const headers = { Authorization: `Bearer ${access_token}` };
  expect((await createApp(createMemoryStore(), { jwtSecret }).request('/profiles', { headers })).status).toBe(200);
  expect((await createApp(createMemoryStore()).request('/profiles', { headers })).status).toBe(401);
  expect(() => createApp(createMemoryStore(), { jwtSecret: 'too-short' })).toThrow('JWT_SECRET');
});
