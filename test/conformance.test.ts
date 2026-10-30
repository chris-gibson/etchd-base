import { describe, expect, it } from 'vitest';
import { runStoreConformance } from '../src/conformance/index.ts';
import { createMemoryStore } from '../src/memory-store.ts';
import type { JournalEntry, Store } from '../src/types.ts';

/** Hands out clocks before a commit finishes, so lower clocks can become visible late. */
function lateArrivingStore(): Store {
  const inner = createMemoryStore();
  const visible: JournalEntry[] = [];
  let clock = 0n;
  return {
    ...inner,
    async commit(commit) {
      const clocks = commit.entries.map(() => ++clock);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
      const result = await inner.commit(commit);
      if (!result.ok) return result;
      const entries = result.entries.map((entry, i) => ({ ...entry, clock: clocks[i]! }));
      visible.push(...entries);
      visible.sort((a, b) => (a.clock < b.clock ? -1 : 1));
      return { ok: true, entries };
    },
    async readJournal(type, afterClock, limit) {
      return visible.filter((entry) => entry.resource.type === type && entry.clock > afterClock).slice(0, limit);
    },
    async maxClock() {
      return clock;
    },
  };
}

describe('the conformance suite', () => {
  it('fails a store whose entries can arrive after a reader moved past them', async () => {
    const tests = new Map<string, () => Promise<void>>();
    runStoreConformance({
      create: lateArrivingStore,
      describe: (_name, fn) => fn(),
      it: (name, fn) => void tests.set(name, fn),
    });

    const visiblePrefix = tests.get('never lets a polling reader skip an entry while commits run concurrently');
    expect(visiblePrefix).toBeDefined();
    await expect(visiblePrefix!()).rejects.toThrow(/polling reader/);
  });
});
