import { describe, expect, it } from 'vitest';
import { compareIds } from '../src/canonical.ts';
import {
  IdempotencyKeyReuseError,
  InvalidIdempotencyKeyError,
  MissingWriteContextError,
  NotFoundError,
  PreconditionRequiredError,
  ReplayedResourceGoneError,
  ValidationError,
  VersionConflictError,
} from '../src/errors.ts';
import { defineResource } from '../src/resource.ts';
import { createNounService } from '../src/service.ts';
import type { Commit, Store } from '../src/types.ts';
import { as, FIXED_NOW, intercepting, journalOf, profile, setup } from './fixtures.ts';

const alice = { identityId: 'alice', email: 'alice@example.com' };

describe('create', () => {
  it('stores version 1 and journals it with the write context', async () => {
    const { store, profiles } = setup();
    const stored = await as({ actor: 'agent-7', impersonatedBy: 'admin-1', correlationId: 'corr-1' }, () =>
      profiles.create(alice),
    );

    expect(stored).toMatchObject({
      ownerId: 'alice',
      version: 1,
      deleted: false,
      action: 'CREATED',
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
      updatedBy: 'agent-7',
      impersonatedBy: 'admin-1',
      resource: alice,
    });
    expect(stored.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const [entry] = await journalOf(store);
    expect(entry).toMatchObject({ clock: 1n, createdAt: FIXED_NOW.toISOString(), resource: stored });
    expect(entry!.meta).toMatchObject({ actor: 'agent-7', correlationId: 'corr-1' });
    expect(entry!.meta.commitId).toEqual(expect.any(String));
  });

  it('refuses to write outside a write context', async () => {
    const { store, profiles } = setup();
    await expect(profiles.create(alice)).rejects.toBeInstanceOf(MissingWriteContextError);
    expect(await journalOf(store)).toEqual([]);
  });

  it('validates against the schema', async () => {
    const { store, profiles } = setup();
    const error = await as('alice', () => profiles.create({ identityId: 'alice', email: 'nope' })).catch((e) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.issues[0].message).toBe('email must contain @');
    expect(await journalOf(store)).toEqual([]);
  });

  it('rejects an action the resource does not declare', async () => {
    const { profiles } = setup();
    await expect(
      as('alice', () => profiles.create(alice, { action: 'TYPO' as 'EMAIL_UPDATED' })),
    ).rejects.toThrow(/Unknown action TYPO/);
  });
});

describe('create with an id', () => {
  const email = (value: string) => (p: typeof alice) => ({ ...p, email: value });

  it('uses the id, and refuses one that is taken by anyone or was deleted', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice, { id: 'alice' }));
    expect(created).toMatchObject({ id: 'alice', ownerId: 'alice', version: 1 });
    expect(await profiles.get('alice', 'alice')).toEqual(created);

    const taken = { name: 'VersionConflictError', id: 'alice', expected: null };
    const bob = { identityId: 'bob', email: 'bob@example.com' };
    await expect(as('bob', () => profiles.create(bob, { id: 'alice' }))).rejects.toMatchObject(taken);
    await as('alice', () => profiles.delete('alice', 'alice', { expectedVersion: 1 }));
    await expect(as('alice', () => profiles.create(alice, { id: 'alice' }))).rejects.toMatchObject(taken);
    expect(await journalOf(store)).toHaveLength(2);
  });

  it('rejects an id no store could hold', async () => {
    const { store, profiles } = setup();
    for (const id of ['', 'a\0', '\ud800', 'i'.repeat(256), null, 5]) {
      await expect(as('alice', () => profiles.create(alice, { id: id as string }))).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await journalOf(store)).toEqual([]);
  });

  it('can be updated later in the same commit, but not created twice or over an existing resource', async () => {
    const { store, profiles } = setup();
    const written = await as('alice', () =>
      profiles.commit((tx) => {
        tx.create(alice, { id: 'alice' });
        tx.update('alice', 'alice', { expectedVersion: 1, mutate: email('new@example.com') });
      }),
    );
    expect(written.map((stored) => [stored.id, stored.version])).toEqual([['alice', 1], ['alice', 2]]);

    const conflicts: Parameters<typeof profiles.commit>[0][] = [
      (tx) => {
        tx.create(alice, { id: 'twice' });
        tx.create(alice, { id: 'twice' });
      },
      (tx) => {
        tx.update('alice', 'alice', { expectedVersion: 2, mutate: email('newer@example.com') });
        tx.create(alice, { id: 'alice' });
      },
      (tx) => {
        tx.create(alice, { id: 'alice' });
        tx.update('alice', 'alice', { expectedVersion: 1, mutate: email('newer@example.com') });
      },
    ];
    for (const record of conflicts) {
      await expect(as('alice', () => profiles.commit(record))).rejects.toMatchObject({
        name: 'VersionConflictError',
        expected: null,
      });
    }
    expect(await journalOf(store)).toHaveLength(2);
  });

  it('replays a keyed create, and treats another id as a different request', async () => {
    const { profiles } = setup();
    const options = { id: 'alice', idempotencyKey: 'key-1' };
    const first = await as('alice', () => profiles.create(alice, options));
    expect(await as('alice', () => profiles.create(alice, options))).toEqual(first);
    for (const id of ['other', undefined]) {
      await expect(as('alice', () => profiles.create(alice, { ...options, id }))).rejects.toBeInstanceOf(
        IdempotencyKeyReuseError,
      );
    }
  });

  it('replays when a concurrent copy of the same keyed create wins', async () => {
    const base = setup();
    const options = { id: 'alice', idempotencyKey: 'race' };
    let winner: unknown;
    const { profiles } = setup(
      intercepting(base.store, async () => {
        winner = await as('alice', () => base.profiles.create(alice, options));
      }),
    );
    expect(await as('alice', () => profiles.create(alice, options))).toEqual(winner);
    expect(await journalOf(base.store)).toHaveLength(1);
  });

  it('reports the taken id when the key was never used', async () => {
    const { profiles } = setup();
    await as('alice', () => profiles.create(alice, { id: 'alice' }));
    await expect(
      as('alice', () => profiles.create(alice, { id: 'alice', idempotencyKey: 'fresh' })),
    ).rejects.toBeInstanceOf(VersionConflictError);
  });
});

describe('what a resource may hold', () => {
  const anything = defineResource<Record<string, unknown>>({ ownerId: (body) => body.owner as string });
  const open = (store?: Store) => {
    const base = setup(store);
    return { store: base.store, things: createNounService({ store: base.store, resource: anything }) };
  };

  it('rejects text some stores cannot hold, naming where it is', async () => {
    const { store, things } = open();
    const cases: [Record<string, unknown>, (string | number)[]][] = [
      [{ owner: 'a', list: ['ok', { note: 'nul\0' }] }, ['list', 1, 'note']],
      [{ owner: 'a', note: 'lone\ud800' }, ['note']],
      [{ owner: 'a', inner: { 'key\0': 1 } }, ['inner']],
    ];
    for (const [body, path] of cases) {
      const error = await as('a', () => things.create(body)).catch((e) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error.issues[0].path).toEqual(path);
    }
    const literal = await as('a', () => things.create({ owner: 'a', note: '\\u0000 \\ud800 😀' }));
    expect(literal.resource.note).toBe('\\u0000 \\ud800 😀');
    await expect(
      as('a', () => things.update('a', literal.id, { expectedVersion: 1, mutate: (b) => ({ ...b, note: '\0' }) })),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await journalOf(store)).toHaveLength(1);
  });

  it('rejects an owner that is missing, not a string, unstorable or too long', async () => {
    const { store, things } = open();
    for (const owner of [undefined, null, 5, '', 'a\0', 'o'.repeat(256)]) {
      await expect(as('a', () => things.create({ owner }))).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await journalOf(store)).toEqual([]);
  });

  it('returns a write as a later read will', async () => {
    const { things } = open();
    const created = await as('a', () => things.create({ owner: 'a', at: FIXED_NOW, gone: undefined }));
    expect(created.resource).toStrictEqual({ owner: 'a', at: FIXED_NOW.toISOString() });
    expect(await things.get('a', created.id)).toStrictEqual(created);
  });

  it('refuses a write context with no usable actor', async () => {
    const { store, things } = open();
    for (const actor of [undefined, '', 'a\0'] as string[]) {
      await expect(as({ actor }, () => things.create({ owner: 'a' }))).rejects.toThrow(/writeContext actor/);
    }
    await expect(as({ actor: 'a', correlationId: 'c\0' }, () => things.create({ owner: 'a' }))).rejects.toThrow(
      /writeContext correlationId/,
    );
    expect(await journalOf(store)).toEqual([]);
  });

  it('never hands a store an id it cannot look up', async () => {
    const { store } = setup();
    const strict = (value: string) => {
      if (value.includes('\0')) throw new Error('invalid byte sequence');
    };
    const { things } = open({
      ...store,
      get: (id) => (strict(id), store.get(id)),
      getMany: (ids) => (ids.forEach(strict), store.getMany(ids)),
      listByOwner: (owner, page) => (strict(owner), strict(page?.after ?? ''), store.listByOwner(owner, page)),
    });
    expect(await things.get('a', '\0')).toBeNull();
    expect(await things.getById('\0')).toBeNull();
    expect(await things.getMany(['\0'])).toEqual([]);
    expect(await things.listByOwner('\0', { limit: 'all' })).toEqual({ items: [], next: null });
    await expect(things.listByOwner('a', { after: '\0', limit: 'all' })).rejects.toBeInstanceOf(ValidationError);
    await expect(
      as('a', () => things.update('a', '\0', { expectedVersion: 1, mutate: (b) => b })),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses to declare a built-in or unusable action', () => {
    for (const action of ['DELETED', 'CREATED', '', 'A\0']) {
      expect(() => defineResource<object>({ ownerId: () => 'a', actions: [action] })).toThrow(TypeError);
    }
  });
});

describe('idempotency', () => {
  it('replays a key with the resource as it is now and writes nothing', async () => {
    const { store, profiles } = setup();
    const first = await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));
    await as('alice', () =>
      profiles.update('alice', first.id, { expectedVersion: 1, mutate: (p) => ({ ...p, name: 'Alice' }) }),
    );

    const reordered = { email: alice.email, identityId: alice.identityId };
    const replayed = await as('alice', () => profiles.create(reordered, { idempotencyKey: 'key-1' }));

    expect(replayed).toMatchObject({ id: first.id, version: 2, resource: { name: 'Alice' } });
    expect(await journalOf(store)).toHaveLength(2);
  });

  it('rejects a key reused with a different body', async () => {
    const { profiles } = setup();
    await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));
    await expect(
      as('alice', () => profiles.create({ ...alice, email: 'other@example.com' }, { idempotencyKey: 'key-1' })),
    ).rejects.toBeInstanceOf(IdempotencyKeyReuseError);
  });

  it('replays the winner when two creates race on one key', async () => {
    const base = setup();
    let hidden = true;
    const racing: Store = {
      ...base.store,
      async getIdempotency(key) {
        if (hidden) {
          hidden = false;
          return null;
        }
        return base.store.getIdempotency(key);
      },
    };
    const winner = await as('alice', () => base.profiles.create(alice, { idempotencyKey: 'race' }));
    hidden = true;

    const { profiles } = setup(racing);
    const loser = await as('alice', () => profiles.create(alice, { idempotencyKey: 'race' }));
    expect(loser).toEqual(winner);
    expect(await journalOf(base.store)).toHaveLength(1);
  });

  it('treats a null key as no key', async () => {
    const { store, profiles } = setup();
    const first = await as('alice', () => profiles.create(alice, { idempotencyKey: null }));
    const second = await as('alice', () => profiles.create(alice, { idempotencyKey: null }));

    expect(second.id).not.toBe(first.id);
    const journal = await journalOf(store);
    expect(journal).toHaveLength(2);
    expect(journal.every((entry) => !('idempotencyKey' in entry.meta))).toBe(true);
  });

  it('rejects an empty, overlong, non-string or unstorable key and writes nothing', async () => {
    const { store, profiles } = setup();
    for (const key of ['', 'k'.repeat(256), 42 as unknown as string, 'nul\0', 'lone\ud800']) {
      await expect(as('alice', () => profiles.create(alice, { idempotencyKey: key }))).rejects.toBeInstanceOf(
        InvalidIdempotencyKeyError,
      );
    }
    await as('alice', () => profiles.create(alice, { idempotencyKey: 'k'.repeat(255) }));
    expect(await journalOf(store)).toHaveLength(1);
  });

  it('rejects a key reused with the same body and a different action', async () => {
    const { profiles } = setup();
    await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));
    await expect(
      as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1', action: 'EMAIL_UPDATED' })),
    ).rejects.toBeInstanceOf(IdempotencyKeyReuseError);
  });

  it('replays a key sent with the default action named explicitly', async () => {
    const { profiles } = setup();
    const first = await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));
    const replayed = await as('alice', () =>
      profiles.create(alice, { idempotencyKey: 'key-1', action: 'CREATED' as 'EMAIL_UPDATED' }),
    );
    expect(replayed).toEqual(first);
  });

  it('reports a replayed resource that was deleted as gone', async () => {
    const { profiles } = setup();
    const first = await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));
    await as('alice', () => profiles.delete('alice', first.id, { expectedVersion: 1 }));

    const error = await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' })).catch((e) => e);
    expect(error).toBeInstanceOf(ReplayedResourceGoneError);
    expect(error).toBeInstanceOf(NotFoundError);
    expect(error.id).toBe(first.id);
  });

  it('reports a replayed resource that moved to another owner as gone', async () => {
    const { profiles } = setup();
    const first = await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));
    await as('support', () =>
      profiles.update('alice', first.id, { expectedVersion: 1, mutate: (p) => ({ ...p, identityId: 'bob' }) }),
    );

    await expect(as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }))).rejects.toBeInstanceOf(
      ReplayedResourceGoneError,
    );
  });

  it('replays against the owner recorded with the key, not one derived again from the body', async () => {
    const { store, profiles } = setup();
    const first = await as('alice', () => profiles.create(alice, { idempotencyKey: 'key-1' }));

    const redeployed = createNounService({
      store,
      resource: defineResource<typeof alice>({ ownerId: (p) => p.identityId.toUpperCase() }),
    });
    expect(await as('alice', () => redeployed.create(alice, { idempotencyKey: 'key-1' }))).toEqual(first);
  });

  it('reports a gone resource when the replay comes from a lost race', async () => {
    const base = setup();
    const first = await as('alice', () => base.profiles.create(alice, { idempotencyKey: 'race' }));
    await as('alice', () => base.profiles.delete('alice', first.id, { expectedVersion: 1 }));
    let hidden = true;
    const racing: Store = {
      ...base.store,
      async getIdempotency(key) {
        if (hidden) {
          hidden = false;
          return null;
        }
        return base.store.getIdempotency(key);
      },
    };

    const { profiles } = setup(racing);
    await expect(as('alice', () => profiles.create(alice, { idempotencyKey: 'race' }))).rejects.toBeInstanceOf(
      ReplayedResourceGoneError,
    );
  });
});

describe('update', () => {
  it('bumps the version, records the action and leaves the read copy alone', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));

    const updated = await as('alice', () =>
      profiles.update('alice', created.id, {
        expectedVersion: 1,
        action: 'EMAIL_UPDATED',
        mutate: (p) => {
          p.email = 'new@example.com';
          return p;
        },
      }),
    );

    expect(updated).toMatchObject({ version: 2, action: 'EMAIL_UPDATED', createdAt: created.createdAt });
    expect(created.resource.email).toBe('alice@example.com');
    expect((await journalOf(store)).map((entry) => entry.clock)).toEqual([1n, 2n]);
  });

  it('requires an expected version', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    const mutate = (p: typeof alice) => ({ ...p, name: 'x' });

    for (const missing of [Number(undefined), Number(''), 0, 1.5]) {
      await expect(
        as('alice', () => profiles.update('alice', created.id, { expectedVersion: missing, mutate })),
      ).rejects.toBeInstanceOf(PreconditionRequiredError);
    }
    await expect(
      as('alice', () => profiles.delete('alice', created.id, { expectedVersion: Number(undefined) })),
    ).rejects.toBeInstanceOf(PreconditionRequiredError);
    expect(await journalOf(store)).toHaveLength(1);
  });

  it('throws on a stale version without calling mutate', async () => {
    const { profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    let called = false;
    const error = await as('alice', () =>
      profiles.update('alice', created.id, {
        expectedVersion: 3,
        mutate: (p) => {
          called = true;
          return p;
        },
      }),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(VersionConflictError);
    expect(error).toMatchObject({ expected: 3, actual: 1 });
    expect(called).toBe(false);
  });

  it('treats another owner, a missing id and a deleted resource as not found', async () => {
    const { profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    const touch = (ownerId: string, id: string, expectedVersion = 1) =>
      as('mallory', () => profiles.update(ownerId, id, { expectedVersion, mutate: (p) => ({ ...p, name: 'x' }) }));

    await expect(touch('mallory', created.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(touch('alice', 'missing')).rejects.toBeInstanceOf(NotFoundError);
    expect(await profiles.get('mallory', created.id)).toBeNull();

    await as('alice', () => profiles.delete('alice', created.id, { expectedVersion: 1 }));
    await expect(touch('alice', created.id, 2)).rejects.toBeInstanceOf(NotFoundError);
    expect(await profiles.get('alice', created.id)).toBeNull();
  });

  it('skips a write that changes nothing', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    const result = await as('alice', () =>
      profiles.update('alice', created.id, {
        expectedVersion: 1,
        mutate: (p) => ({ email: p.email, identityId: p.identityId }),
      }),
    );
    expect(result).toEqual(created);
    expect(await journalOf(store)).toHaveLength(1);
  });

  it('rejects an async mutate and writes nothing', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    const asyncMutate = (async (p: typeof alice) => p) as unknown as (p: typeof alice) => typeof alice;
    await expect(
      as('alice', () => profiles.update('alice', created.id, { expectedVersion: 1, mutate: asyncMutate })),
    ).rejects.toThrow(/mutate must be synchronous/);
    expect(await journalOf(store)).toHaveLength(1);
  });

  it('moves a resource to a new owner when the owner field changes', async () => {
    const { profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    await as('support', () =>
      profiles.update('alice', created.id, { expectedVersion: 1, mutate: (p) => ({ ...p, identityId: 'bob' }) }),
    );
    expect(await profiles.get('alice', created.id)).toBeNull();
    expect((await profiles.get('bob', created.id))?.ownerId).toBe('bob');
  });
});

describe('delete', () => {
  it('soft-deletes with a DELETED journal entry', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    const deleted = await as('alice', () => profiles.delete('alice', created.id, { expectedVersion: 1 }));

    expect(deleted).toMatchObject({ version: 2, deleted: true, action: 'DELETED', resource: alice });
    expect((await profiles.listByOwner('alice', { limit: 'all' })).items).toEqual([]);
    expect((await journalOf(store)).map((entry) => entry.resource.action)).toEqual(['CREATED', 'DELETED']);
  });
});

describe('commit', () => {
  it('folds chained writes to one resource into one resource write and one entry per write', async () => {
    const base = setup();
    const sent: Commit[] = [];
    const spying: Store = { ...base.store, commit: (commit) => (sent.push(commit), base.store.commit(commit)) };
    const { profiles } = setup(spying);
    const created = await as('alice', () => profiles.create(alice));

    const results = await as('alice', () =>
      profiles.commit((tx) => {
        tx.update('alice', created.id, {
          expectedVersion: 1,
          action: 'EMAIL_UPDATED',
          mutate: (p) => ({ ...p, email: 'b@example.com' }),
        });
        tx.update('alice', created.id, {
          expectedVersion: 2,
          action: 'NAME_UPDATED',
          mutate: (p) => ({ ...p, name: 'Alice' }),
        });
      }),
    );

    const last = sent.at(-1)!;
    expect(last.resources).toHaveLength(1);
    expect(last.resources[0]).toMatchObject({ expectedVersion: 1, next: { version: 3 } });
    expect(last.entries.map((entry) => [entry.resource.version, entry.resource.action])).toEqual([
      [2, 'EMAIL_UPDATED'],
      [3, 'NAME_UPDATED'],
    ]);
    expect(new Set(last.entries.map((entry) => entry.meta.commitId)).size).toBe(1);
    expect(results.map((stored) => stored.version)).toEqual([2, 3]);
    expect(results[0]!.resource).toEqual({ ...alice, email: 'b@example.com' });
    expect((await journalOf(base.store)).map((entry) => entry.clock)).toEqual([1n, 2n, 3n]);
  });

  it('writes nothing when one write in the commit fails', async () => {
    const { store, profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    await expect(
      as('alice', () =>
        profiles.commit((tx) => {
          tx.create({ identityId: 'carol', email: 'carol@example.com' });
          tx.update('alice', created.id, { expectedVersion: 9, mutate: (p) => ({ ...p, name: 'x' }) });
        }),
      ),
    ).rejects.toBeInstanceOf(VersionConflictError);
    expect(await journalOf(store)).toHaveLength(1);
    expect((await profiles.listByOwner('carol', { limit: 'all' })).items).toEqual([]);
  });

  it('rejects an async callback and a transaction used after the commit', async () => {
    const { profiles } = setup();
    await expect(as('alice', () => profiles.commit((async () => {}) as unknown as () => void))).rejects.toThrow(
      /must be synchronous/,
    );
    let leaked: Parameters<Parameters<typeof profiles.commit>[0]>[0] | undefined;
    await as('alice', () => profiles.commit((tx) => void (leaked = tx)));
    expect(() => leaked!.create(alice)).toThrow(/already been committed/);
  });

  it('retries a write marked retryOnConflict against the latest version', async () => {
    const base = setup();
    const created = await as('alice', () => base.profiles.create(alice));
    const racing = intercepting(base.store, async (call) => {
      if (call === 1) {
        await as('someone-else', () =>
          base.profiles.update('alice', created.id, { expectedVersion: 1, mutate: (p) => ({ ...p, name: 'Raced' }) }),
        );
      }
    });
    const { profiles } = setup(racing);

    const [result] = await as('cascade', () =>
      profiles.commit((tx) =>
        tx.update('alice', created.id, {
          expectedVersion: 1,
          retryOnConflict: true,
          mutate: (p) => ({ ...p, email: 'cascaded@example.com' }),
        }),
      ),
    );

    expect(result).toMatchObject({ version: 3, resource: { name: 'Raced', email: 'cascaded@example.com' } });
  });

  it('never retries a write that carries the client version', async () => {
    const base = setup();
    const created = await as('alice', () => base.profiles.create(alice));
    const racing = intercepting(base.store, async (call) => {
      if (call === 1) {
        await as('someone-else', () =>
          base.profiles.update('alice', created.id, { expectedVersion: 1, mutate: (p) => ({ ...p, name: 'Raced' }) }),
        );
      }
    });
    const { profiles } = setup(racing);

    await expect(
      as('alice', () =>
        profiles.update('alice', created.id, {
          expectedVersion: 1,
          mutate: (p) => ({ ...p, email: 'mine@example.com' }),
        }),
      ),
    ).rejects.toMatchObject({ name: 'VersionConflictError', expected: 1, actual: 2 });
  });
});

describe('listByOwner', () => {
  it('returns every resource when asked for all, and a cursor when paging', async () => {
    const { profiles } = setup();
    const created = [];
    for (let i = 0; i < 3; i++) created.push(await as('alice', () => profiles.create(alice)));
    const [a, b, c] = created.map((stored) => stored.id).sort(compareIds);

    expect(await profiles.listByOwner('alice', { limit: 'all' })).toMatchObject({
      items: [{ id: a }, { id: b }, { id: c }],
      next: null,
    });
    expect(await profiles.listByOwner('alice', { after: a, limit: 'all' })).toMatchObject({
      items: [{ id: b }, { id: c }],
      next: null,
    });
    for (const limit of [undefined as unknown as number, 0, 1.5, 1e300, 2 ** 63, Number.MAX_SAFE_INTEGER]) {
      await expect(profiles.listByOwner('alice', { limit })).rejects.toThrow(RangeError);
    }
    expect((await profiles.listByOwner('alice', { limit: Number.MAX_SAFE_INTEGER - 1 })).items).toHaveLength(3);

    const first = await profiles.listByOwner('alice', { limit: 2 });
    expect(first).toMatchObject({ items: [{ id: a }, { id: b }], next: b });
    const second = await profiles.listByOwner('alice', { after: first.next!, limit: 2 });
    expect(second).toMatchObject({ items: [{ id: c }], next: null });
  });
});

describe('machine-level reads', () => {
  it('getById reads any owner but hides deleted resources', async () => {
    const { profiles } = setup();
    const created = await as('alice', () => profiles.create(alice));
    expect(await profiles.get('bob', created.id)).toBeNull();
    expect(await profiles.getById(created.id)).toMatchObject({ id: created.id, ownerId: 'alice' });

    await as('alice', () => profiles.delete('alice', created.id, { expectedVersion: created.version }));
    expect(await profiles.getById(created.id)).toBeNull();
    expect(await profiles.getById('missing')).toBeNull();
  });

  it('getMany reads across owners in request order, once per id, skipping missing and deleted', async () => {
    const { profiles } = setup();
    const a = await as('alice', () => profiles.create(alice));
    const b = await as('bob', () => profiles.create({ identityId: 'bob', email: 'bob@example.com' }));
    const gone = await as('alice', () => profiles.create(alice));
    await as('alice', () => profiles.delete('alice', gone.id, { expectedVersion: gone.version }));

    const found = await profiles.getMany([b.id, 'missing', a.id, gone.id, b.id]);
    expect(found.map((stored) => [stored.id, stored.ownerId])).toEqual([[b.id, 'bob'], [a.id, 'alice']]);
    expect(await profiles.getMany([])).toEqual([]);
  });
});

describe('readJournal', () => {
  it('rejects a limit or clock the store contract does not allow', async () => {
    const { profiles } = setup();
    await expect(profiles.readJournal(0n, 0)).rejects.toThrow(RangeError);
    await expect(profiles.readJournal(0n, -1)).rejects.toThrow(RangeError);
    await expect(profiles.readJournal(0n, 1.5)).rejects.toThrow(RangeError);
    await expect(profiles.readJournal(-1n, 10)).rejects.toThrow(RangeError);
    await expect(profiles.readJournal(2n ** 63n, 10)).rejects.toThrow(RangeError);
    expect(await profiles.readJournal(2n ** 63n - 1n, 10)).toEqual([]);
    await expect(profiles.readJournal(0 as unknown as bigint, 10)).rejects.toThrow('afterClock must be a bigint');
  });
});

describe('store errors', () => {
  it('passes through an etchd error from another copy of etchd-base instead of wrapping it as StoreError', async () => {
    const { store } = setup();
    const foreign = new Error('built by another copy');
    Object.defineProperty(foreign, Symbol.for('etchd-base.error'), { value: ['MalformedCommitError', 'EtchdError'] });
    const profiles = createNounService({ store: { ...store, commit: () => Promise.reject(foreign) }, resource: profile });
    await expect(as('alice', () => profiles.create(alice))).rejects.toBe(foreign);
  });
});
