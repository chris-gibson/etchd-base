import { makePacer } from './pacing.mjs';
import { random } from './random.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createWriteStream, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const [seed, size, rounds, concurrency, raceWidth, rate] = process.argv.slice(2).map(Number);
const { STORE, RESULT_DIR } = process.env;
const stats = {
  store: STORE,
  seed,
  size,
  rounds,
  concurrency,
  raceWidth,
  requestsPerSecond: rate,
  requests: 0,
  statuses: {},
  operations: {},
  image: process.env.IMAGE_ID || undefined,
};
const pace = makePacer(rate, Math.max(concurrency, raceWidth));
const started = Date.now();
const tokens = new Map();
const models = [];
let server, closed, url;
const journalHeaders = { 'X-Journal-Token': 'fuzz-reader' };
const save = (name, obj) => writeFileSync(join(RESULT_DIR, name), JSON.stringify(obj, null, 2) + '\n');

async function boot() {
  const runtime = STORE === 'bun-sqlite' ? 'bun' : process.execPath;
  server = spawn(runtime, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  closed = once(server, 'exit');
  const lines = createInterface({ input: server.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line'),
      closed.then(([code]) => {
        throw new Error('Server exited before listening, status ' + code);
      }),
    ]);
    const info = JSON.parse(line);
    stats.version = info.version;
    stats.runtime = info.runtime;
    url = 'http://127.0.0.1:' + info.port;
  } finally {
    lines.close();
  }
}

async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill('SIGTERM');
    await closed;
  }
}

async function parallel(items, fn) {
  let next = 0,
    failure;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failure && next < items.length) {
        const index = next++;
        try {
          await fn(items[index], index);
        } catch (error) {
          failure ??= error;
        }
      }
    }),
  );
  if (failure) throw failure;
}

async function request(label, owner, path, body, headers = {}, expected = 200) {
  await pace();
  const method = body === undefined ? 'GET' : 'POST';
  const response = await fetch(url + path, {
    method,
    signal: AbortSignal.timeout(30000),
    headers: {
      ...(tokens.has(owner) && { Authorization: 'Bearer ' + tokens.get(owner) }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  stats.requests++;
  stats.statuses[response.status] = (stats.statuses[response.status] || 0) + 1;
  stats.operations[label] = (stats.operations[label] || 0) + 1;
  assert(
    [expected].flat().includes(response.status),
    JSON.stringify({ label, method, path, body, headers, expected, status: response.status, data }),
  );
  return { data, status: response.status, etag: response.headers.get('etag') };
}

// A profile's ID is its identity's, so every profile, including the contended ones, needs its own.
const hotCount = Math.min(32, size);
const owners = Array.from({ length: size + hotCount }, (_, i) => 'station-' + i);
function newModel(i) {
  const rand = random(seed, i);
  const owner = owners[i];
  const body = {
    firstName: ['Zoë', 'José', '雪', 'June', 'O’Brien'][rand(5)],
    lastName: 'Host-' + i,
    email: 'host' + i + '@radio.example',
    age: rand(151),
  };
  if (rand(2)) body.phoneNumber = '+12025550123';
  return { i, rand, owner, body, snapshots: [], history: [], key: 'key-' + seed + '-' + i };
}
function advance(m, body, action, correlation) {
  m.snapshots.push({ body, action, correlation, version: m.snapshots.length + 1 });
}
function checkStored(m, row, s = m.snapshots.at(-1)) {
  assert.equal(row.id, m.id);
  assert.equal(row.ownerId, m.owner);
  assert.equal(row.updatedBy, m.owner);
  assert.equal(row.version, s.version);
  assert.equal(row.action, s.action);
  assert.equal(row.deleted, false);
  assert.deepEqual(row.resource, s.body);
  assert.equal(row.createdAt, m.createdAt);
  assert.equal(new Date(row.updatedAt).toISOString(), row.updatedAt);
}
function checkResponse(m, r) {
  checkStored(m, r.data);
  assert.equal(r.etag, '"' + m.snapshots.length + '"');
}

async function create(m, race = false) {
  const correlation = 'create-' + m.i;
  const send = () =>
    request(
      race ? 'create-race' : 'create',
      m.owner,
      '/profiles',
      { ...m.body, identityId: 'spoofed-owner' },
      { 'Idempotency-Key': m.key, 'X-Correlation-Id': correlation },
      201,
    );
  const results = await Promise.all(Array.from({ length: race ? raceWidth : 1 }, send));
  m.id = results[0].data.id;
  assert.equal(m.id, m.owner);
  m.createdAt = results[0].data.createdAt;
  assert.equal(new Date(m.createdAt).toISOString(), m.createdAt);
  advance(m, { ...m.body, identityId: m.owner }, 'CREATED', correlation);
  for (const r of results) checkResponse(m, r);
}

const fields = [
  ['firstName', 'updateFirstName', 'FIRST_NAME_UPDATED', (r) => ['Élodie', '雪', 'Ana María', 'Juno'][r(4)]],
  ['lastName', 'updateLastName', 'LAST_NAME_UPDATED', (r) => 'Studio ' + r(1000)],
  ['email', 'updateEmail', 'EMAIL_UPDATED', (r) => 'air' + r(50000) + '@radio.example'],
  [
    'phoneNumber',
    'updatePhoneNumber',
    'PHONE_NUMBER_UPDATED',
    (r) => (r(3) ? '+1202555' + String(r(10000)).padStart(4, '0') : null),
  ],
  ['age', 'updateAge', 'AGE_UPDATED', (r) => (r(4) ? r(151) : null)],
  ['heightCm', 'updateHeight', 'HEIGHT_UPDATED', (r) => (r(4) ? (r(3000) + 1) / 10 : null)],
];
function mutate(m, field, value, action, corr) {
  const old = m.snapshots.at(-1).body;
  if (old[field] === value || (value === null && !(field in old))) return;
  const next = { ...old, [field]: value };
  if (value === null) delete next[field];
  advance(m, next, action, corr);
}

async function operation(m, seq) {
  const r = m.rand,
    roll = r(100),
    old = m.snapshots.at(-1);
  const [field, endpoint, action, gen] = fields[r(fields.length)];
  const corr = 'edit-' + m.i + '-' + seq,
    path = '/profiles/' + m.id;
  const headers = { 'If-Match': '"' + old.version + '"', 'X-Correlation-Id': corr };
  let body,
    route = endpoint,
    owner = m.owner,
    status = 200,
    kind;
  if (roll < 47) {
    kind = 'edit';
    body = { [field]: gen(r) };
  } else if (roll < 67) {
    kind = 'rename';
    route = 'updateName';
    body = {
      firstName: r(4) ? 'DJ ' + r(1000) : old.body.firstName,
      lastName: r(4) ? 'FM ' + r(1000) : old.body.lastName,
    };
  } else if (roll < 73) {
    kind = 'no-op';
    body = { [field]: old.body[field] ?? null };
  } else if (roll < 79) {
    kind = 'wrong-version';
    body = { [field]: gen(r) };
    headers['If-Match'] = String(old.version + 1);
    status = 409;
  } else if (roll < 83) {
    kind = 'missing-version';
    body = { [field]: gen(r) };
    delete headers['If-Match'];
    status = 428;
  } else if (roll < 87) {
    kind = 'invalid-body';
    body = { [field]: { bad: true } };
    status = 422;
  } else if (roll < 91) {
    kind = 'foreign-write';
    body = { [field]: gen(r) };
    owner = owners[(m.i + 1) % owners.length];
    status = 404;
  } else if (roll < 94) {
    kind = 'foreign-read';
    route = '';
    owner = owners[(m.i + 1) % owners.length];
    status = 404;
  } else if (roll < 97) {
    kind = 'read';
    route = '';
  } else {
    kind = roll === 99 ? 'key-mismatch' : 'replay';
    route = 'create';
    body = { ...m.body };
    headers['Idempotency-Key'] = m.key;
    if (kind === 'key-mismatch') {
      body.email = 'mismatch@radio.example';
      status = 422;
    } else status = 201;
  }
  m.history.push({ seq, kind, route, body, owner, headers, status });
  const res = await request(
    kind,
    owner,
    route === 'create' ? '/profiles' : path + (route ? '/' + route : ''),
    body,
    headers,
    status,
  );
  if (status >= 400) return;
  if (kind === 'rename') {
    mutate(m, 'firstName', body.firstName, 'FIRST_NAME_UPDATED', corr);
    mutate(m, 'lastName', body.lastName, 'LAST_NAME_UPDATED', corr);
  } else if (kind === 'edit' || kind === 'no-op') mutate(m, field, body[field], action, corr);
  checkResponse(m, res);
}

async function race(m) {
  const before = m.snapshots.at(-1);
  const contenders = Array.from({ length: raceWidth }, (_, k) => ({
    name: 'Racer ' + k,
    corr: 'race-' + m.i + '-' + k,
  }));
  const replies = await Promise.all(
    contenders.map(({ name, corr }) =>
      request(
        'version-race',
        m.owner,
        '/profiles/' + m.id + '/updateFirstName',
        { firstName: name },
        { 'If-Match': String(before.version), 'X-Correlation-Id': corr },
        [200, 409],
      ),
    ),
  );
  const winners = replies.flatMap((x, i) => (x.status === 200 ? [i] : []));
  assert.equal(winners.length, 1, 'Exactly one writer must win the same ETag');
  const i = winners[0];
  mutate(m, 'firstName', contenders[i].name, 'FIRST_NAME_UPDATED', contenders[i].corr);
  checkResponse(m, replies[i]);
}

async function guarded(m, fn) {
  try {
    await fn(m);
  } catch (cause) {
    throw new Error(
      JSON.stringify({ profileIndex: m.i, id: m.id, owner: m.owner, create: m.body, history: m.history }),
      { cause },
    );
  }
}

async function saveOracle() {
  function* rows() {
    for (const m of models) {
      yield JSON.stringify({ index: m.i, id: m.id, owner: m.owner, key: m.key, snapshots: m.snapshots }) +
        '\n';
    }
  }
  await pipeline(
    Readable.from(rows()),
    createGzip(),
    createWriteStream(join(RESULT_DIR, 'expected.ndjson.gz')),
  );
}

async function verify() {
  const byId = new Map(models.map((m) => [m.id, m]));
  assert.equal(byId.size, models.length, 'Duplicate create');
  const expectedCount = models.reduce((n, m) => n + m.snapshots.length, 0);
  const { data: max } = await request(
    'max-clock',
    owners[0],
    '/internal/v1/maxClock',
    undefined,
    journalHeaders,
  );
  assert.equal(max.maxClock, String(expectedCount));
  const output = createWriteStream(join(RESULT_DIR, 'journal.ndjson.gz'));
  const gzip = createGzip();
  const finished = pipeline(gzip, output);
  const counts = new Map(),
    commits = new Map(),
    latest = new Map();
  let cursor = 0;
  try {
    for (;;) {
      const {
        data: { entries },
      } = await request(
        'journal-page',
        owners[0],
        '/internal/v1/journal?limit=173&clock=' + cursor,
        undefined,
        journalHeaders,
      );
      assert(entries.length <= 173);
      if (!entries.length) break;
      for (const e of entries) {
        assert.equal(e.clock, String(++cursor));
        const m = byId.get(e.resource.id);
        assert(m, 'Unexpected resource in journal');
        const index = counts.get(m.id) || 0,
          expected = m.snapshots[index];
        assert(expected, 'Extra journal snapshot');
        checkStored(m, e.resource, expected);
        assert.equal(e.createdAt, e.resource.updatedAt);
        assert.equal(e.meta.actor, m.owner);
        assert.equal(e.meta.correlationId, expected.correlation);
        assert.equal(e.meta.idempotencyKey, index === 0 ? m.key : undefined);
        assert.match(e.meta.commitId, /^[0-9a-f-]{36}$/);
        if (commits.has(e.meta.commitId)) {
          const previous = commits.get(e.meta.commitId);
          assert.deepEqual(previous, { cursor: cursor - 1, id: m.id, correlation: expected.correlation });
        } else if (index && m.snapshots[index - 1].correlation === expected.correlation) {
          assert.fail('A single rename crossed commit IDs');
        }
        commits.set(e.meta.commitId, { cursor, id: m.id, correlation: expected.correlation });
        counts.set(m.id, index + 1);
        latest.set(m.id, e.resource);
        if (!gzip.write(JSON.stringify(e) + '\n')) await once(gzip, 'drain');
      }
    }
  } finally {
    gzip.end();
    await finished;
  }
  assert.equal(cursor, expectedCount);
  for (const m of models) assert.equal(counts.get(m.id), m.snapshots.length);
  const pageLimit = 37;
  await parallel(owners, async (owner) => {
    const ids = models
      .filter((m) => m.owner === owner)
      .map((m) => m.id)
      .sort();
    let offset = 0,
      after = '';
    do {
      const { data } = await request(
        'owner-page',
        owner,
        '/profiles?limit=' + pageLimit + (after ? '&after=' + after : ''),
      );
      assert.deepEqual(
        data.items.map((row) => row.id),
        ids.slice(offset, offset + pageLimit),
      );
      for (const row of data.items) {
        checkStored(byId.get(row.id), row);
        assert.deepEqual(row, latest.get(row.id));
      }
      offset += data.items.length;
      after = data.next;
      assert.equal(after, offset < ids.length ? ids[offset - 1] : null);
    } while (after);
    assert.equal(offset, ids.length);
  });
  await parallel(
    models.filter((_, i) => i % 32 === 0),
    async (m) => {
      const replay = await request(
        'final-key-replay',
        m.owner,
        '/profiles',
        m.body,
        { 'Idempotency-Key': m.key },
        201,
      );
      checkResponse(m, replay);
      await request('second-profile', m.owner, '/profiles', m.body, { 'Idempotency-Key': m.key + '-second' }, 409);
    },
  );
  assert.equal(
    (await request('final-clock', owners[0], '/internal/v1/maxClock', undefined, journalHeaders)).data.maxClock,
    String(cursor),
  );
  return {
    profiles: models.length,
    snapshots: cursor,
    commits: commits.size,
    modelDigest: createHash('sha256')
      .update(JSON.stringify(models.slice(0, size).map((m) => m.snapshots)))
      .digest('hex'),
  };
}

try {
  await boot();
  await parallel(owners, async (owner) => {
    const { data } = await request('token', null, '/auth/token', { identityId: owner });
    tokens.set(owner, data.access_token);
  });
  await request('unauthenticated', null, '/profiles', undefined, {}, 401);
  await request('journal-denied', owners[0], '/internal/v1/maxClock', undefined, {}, 401);
  await request('invalid-limit', owners[0], '/profiles?limit=0', undefined, {}, 422);
  await request('invalid-clock', owners[0], '/internal/v1/journal?clock=-1', undefined, journalHeaders, 400);
  for (let i = 0; i < size; i++) models.push(newModel(i));
  await parallel(models, (m) => guarded(m, create));
  console.log('Created', size, 'profiles');
  for (let seq = 0; seq < rounds; seq++) {
    await parallel(models, (m) => guarded(m, (m) => operation(m, seq)));
    console.log('Completed round', seq + 1);
  }
  for (let i = 0; i < hotCount; i++) {
    const m = newModel(size + i);
    models.push(m);
    await guarded(m, async (m) => {
      await create(m, true);
      await race(m);
    });
  }
  stats.raceGroups = hotCount;
  await saveOracle();
  if (STORE !== 'memory') {
    await stop();
    await boot();
    stats.reopened = true;
  } else stats.reopened = false;
  Object.assign(stats, await verify());
  stats.seconds = Math.round((Date.now() - started) / 100) / 10;
  save('result.json', stats);
  console.log('PASS', JSON.stringify(stats));
} catch (error) {
  const errors = [];
  for (let e = error; e; e = e.cause) errors.push(e.stack || String(e));
  save('failure.json', { ...stats, errors });
  console.error(errors.join('\nCaused by: '));
  process.exitCode = 1;
} finally {
  await stop();
}
