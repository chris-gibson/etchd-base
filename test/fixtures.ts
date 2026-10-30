import { writeContext, type WriteContext } from '../src/context.ts';
import { createMemoryStore } from '../src/memory-store.ts';
import { defineResource } from '../src/resource.ts';
import { createNounService } from '../src/service.ts';
import type { StandardSchemaV1 } from '../src/standard-schema.ts';
import type { Store } from '../src/types.ts';

export type Profile = {
  identityId: string;
  email: string;
  name?: string;
};

export const ProfileSchema: StandardSchemaV1<unknown, Profile> = {
  '~standard': {
    version: 1,
    vendor: 'etchd-test',
    validate: (value) => {
      const candidate = value as Partial<Profile> | null;
      return typeof candidate?.email === 'string' && candidate.email.includes('@')
        ? { value: candidate as Profile }
        : { issues: [{ message: 'email must contain @', path: ['email'] }] };
    },
  },
};

export const profile = defineResource<Profile, 'EMAIL_UPDATED' | 'NAME_UPDATED'>({
  type: 'profile',
  ownerId: (p) => p.identityId,
  schema: ProfileSchema,
  actions: ['EMAIL_UPDATED', 'NAME_UPDATED'],
});

export const FIXED_NOW = new Date('2026-10-29T12:00:00.000Z');

export function setup(store: Store = createMemoryStore()) {
  return { store, profiles: createNounService({ store, resource: profile, now: () => FIXED_NOW }) };
}

export function as<R>(actor: string | WriteContext, fn: () => R): R {
  return writeContext.run(typeof actor === 'string' ? { actor } : actor, fn);
}

export async function journalOf(store: Store) {
  return store.readJournal('profile', 0n, 1000);
}

/** Wraps a store so a test can act between the core's read and its commit. */
export function intercepting(store: Store, beforeCommit: (call: number) => Promise<void>): Store {
  let calls = 0;
  return {
    ...store,
    async commit(commit) {
      await beforeCommit(++calls);
      return store.commit(commit);
    },
  };
}
