import { describe, it } from 'vitest';
import { runStoreConformance } from '../src/conformance/index.ts';
import { createMemoryStore } from '../src/memory-store.ts';

runStoreConformance({
  name: 'memory store',
  create: () => createMemoryStore(),
  createAtClock: (lastClock) => createMemoryStore({ lastClock }),
  describe,
  it,
});
