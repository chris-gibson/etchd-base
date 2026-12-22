import { runStoreConformance } from '../src/conformance/index.ts';
import { describe, expect, it } from 'vitest';
import { MAX_CLOCK } from '../src/commit.ts';
import { createMemoryStore } from '../src/memory-store.ts';

runStoreConformance({
  name: 'memory store',
  create: () => createMemoryStore(),
  createAtClock: (lastClock) => createMemoryStore({ lastClock }),
  describe,
  it,
});

describe('memory store lastClock', () => {
  it('starts with one entry at lastClock, so maxClock and readJournal agree', async () => {
    const store = createMemoryStore({ lastClock: 5n });
    expect(await store.maxClock()).toBe(5n);
    expect((await store.readJournal(0n, 10)).map((entry) => entry.clock)).toEqual([5n]);
    expect(await createMemoryStore({ lastClock: 0n }).readJournal(0n, 10)).toEqual([]);
  });

  it('rejects a lastClock outside 0 to MAX_CLOCK', () => {
    expect(() => createMemoryStore({ lastClock: -5n })).toThrow(RangeError);
    expect(() => createMemoryStore({ lastClock: MAX_CLOCK + 1n })).toThrow(RangeError);
  });
});
