import { makePacer } from './pacing.mjs';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './stores.mjs';
import { random } from './random.mjs';

const [seed, steps, rate] = process.argv.slice(2).map(Number);
const rand = random(seed, 0),
  { store, closeDatabase } = await openStore();
const state = new Map(),
  keys = new Map(),
  journal = [];
const results = { seed, steps, committed: 0, stale: 0, duplicateKey: 0, tombstones: 0 };
const baseClock = await store.maxClock();
const pace = makePacer(rate ? Math.min(rate, 5) : 0);
let step, lastProposal;

function proposed(id, ownerId, previous) {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, step)).toISOString();
  const deleted = !!previous && rand(5) === 0;
  return {
    id,
    ownerId,
    version: (previous?.version ?? 0) + 1,
    deleted,
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
    updatedBy: 'contract-fuzzer',
    action: deleted ? 'DELETED' : previous ? 'UPDATED' : 'CREATED',
    resource: { value: rand(100000), tags: ['radio', '雪'] },
  };
}

async function exercise() {
  for (step = 0; step < steps; step++) {
    await pace();
    const n = rand(64),
      ids = [n, (n + 1 + rand(63)) % 64].map((x) => 'contract-' + String(x).padStart(2, '0')).sort();
    const owner = () => 'contract-owner-' + rand(4);
    const commitId = 'contract-' + step;
    const writes = ids.map((id) => ({
      id,
      expectedVersion: state.get(id)?.version ?? null,
      next: proposed(id, owner(), state.get(id)),
    }));
    const stale = step % 5 === 2;
    if (stale) {
      writes[1].expectedVersion = (writes[1].expectedVersion ?? 0) + 9;
      writes[1].next.version = writes[1].expectedVersion + 1;
    }
    const entries = writes.map(({ next }) => ({
      createdAt: next.updatedAt,
      resource: next,
      meta: { actor: 'contract-fuzzer', commitId },
    }));
    // A failing final guard must undo the first resource write in the batch.
    const key = 'contract-key-' + (step % 7 === 4 ? 0 : step);
    const keyed = writes[0].expectedVersion === null && (step % 7 === 4 || step % 3 === 0);
    const record = { key, id: ids[0], ownerId: writes[0].next.ownerId, requestHash: 'hash-' + step };
    const proposal = { resources: writes, entries, ...(keyed && { idempotency: record }) };
    lastProposal = proposal;
    const result = await store.commit(structuredClone(proposal));
    const duplicate = keyed && keys.has(key);
    if (stale || duplicate) {
      assert.deepEqual(result, {
        ok: false,
        conflict: stale
          ? { kind: 'version', id: ids[1], actual: state.get(ids[1])?.version ?? null }
          : { kind: 'idempotency', key },
      });
      results[stale ? 'stale' : 'duplicateKey']++;
    } else {
      const want = entries.map((entry, index) => ({
        ...entry,
        clock: baseClock + BigInt(journal.length + 1 + index),
      }));
      assert.deepEqual(result, { ok: true, entries: want });
      journal.push(...want);
      for (const { id, next } of writes) {
        state.set(id, next);
        if (next.deleted) results.tombstones++;
      }
      if (keyed) keys.set(key, record);
      results.committed++;
    }
    const fetched = await store.getMany([...ids, 'missing-contract-id']);
    assert.deepEqual(
      fetched.sort((a, b) => a.id.localeCompare(b.id)),
      ids.flatMap((id) => (state.has(id) ? [state.get(id)] : [])),
    );
    assert.deepEqual(await store.getIdempotency(key), keys.get(key) ?? null);
    assert.equal(await store.maxClock(), baseClock + BigInt(journal.length));
  }
  for (let i = 0; i < 4; i++) {
    const owner = 'contract-owner-' + i;
    const want = [...state.values()]
      .filter((r) => r.ownerId === owner && !r.deleted)
      .sort((a, b) => a.id.localeCompare(b.id));
    assert.deepEqual(await store.listByOwner(owner), want);
  }
  for (let offset = 0; offset <= journal.length; offset += 37)
    assert.deepEqual(
      await store.readJournal(baseClock + BigInt(offset), 37),
      journal.slice(offset, offset + 37),
    );
  assert.deepEqual(await store.readJournal(baseClock + BigInt(journal.length), 1), []);
  writeFileSync(
    join(process.env.RESULT_DIR, 'contract.json'),
    JSON.stringify({ ...results, entries: journal.length }, null, 2) + '\n',
  );
}
try {
  await exercise();
} catch (error) {
  writeFileSync(
    join(process.env.RESULT_DIR, 'contract-failure.json'),
    JSON.stringify({ step, seed, lastProposal, error: error.stack }, null, 2),
  );
  throw error;
} finally {
  await closeDatabase();
}
