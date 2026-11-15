import { canonicalJson, jsonEqual, sha256Hex } from './canonical.ts';
import { MAX_CLOCK } from './commit.ts';
import { type WriteContext, writeContext } from './context.ts';
import {
  EtchdError,
  IdempotencyKeyReuseError,
  InvalidIdempotencyKeyError,
  MissingWriteContextError,
  NotFoundError,
  PreconditionRequiredError,
  ReplayedResourceGoneError,
  StoreError,
  ValidationError,
  VersionConflictError,
} from './errors.ts';
import type { ResourceDefinition } from './resource.ts';
import { activeTraceId, inSpan, instruments } from './telemetry.ts';
import type {
  Commit,
  IdempotencyRecord,
  JournalEntry,
  JournalMeta,
  Store,
  StoredResource,
  UnclockedJournalEntry,
} from './types.ts';
import { uuidv7 } from './uuid.ts';

export const CREATED = 'CREATED';
export const UPDATED = 'UPDATED';
export const DELETED = 'DELETED';

export type CreateOptions<A extends string> = {
  /** null and undefined both mean no key, so a missing header can be passed straight through. */
  idempotencyKey?: string | null;
  action?: A;
};

export type UpdateOptions<T, A extends string> = {
  expectedVersion: number;
  /** Must be synchronous: nothing can be awaited inside a write. */
  mutate: (current: T) => T;
  action?: A;
  /** Re-read and re-run mutate on a conflict. Only for writes the client never named. */
  retryOnConflict?: boolean;
};

export type DeleteOptions = {
  expectedVersion: number;
  retryOnConflict?: boolean;
};

export type Page<T> = {
  items: StoredResource<T>[];
  next: string | null;
};

export interface Transaction<T, A extends string> {
  create(body: T, options?: Omit<CreateOptions<A>, 'idempotencyKey'>): void;
  update(ownerId: string, id: string, options: UpdateOptions<T, A>): void;
  delete(ownerId: string, id: string, options: DeleteOptions): void;
}

export interface NounService<T, A extends string = string> {
  readonly definition: ResourceDefinition<T, A>;
  create(body: T, options?: CreateOptions<A>): Promise<StoredResource<T>>;
  update(ownerId: string, id: string, options: UpdateOptions<T, A>): Promise<StoredResource<T>>;
  delete(ownerId: string, id: string, options: DeleteOptions): Promise<StoredResource<T>>;
  get(ownerId: string, id: string): Promise<StoredResource<T> | null>;
  /**
   * For machine-level callers only, such as a service or admin token allowed to read every owner's data.
   * Ignores the owner, so the caller must be authorized for any owner before this is reached;
   * user requests go through get.
   */
  getById(id: string): Promise<StoredResource<T> | null>;
  /**
   * For machine-level callers only, like getById. Returns the non-deleted resources among ids in the
   * order first asked for; missing and deleted ids are left out.
   */
  getMany(ids: readonly string[]): Promise<StoredResource<T>[]>;
  listByOwner(ownerId: string, page?: { after?: string; limit?: number }): Promise<Page<T>>;
  /** Records writes synchronously, then applies them as one atomic commit. Returns each resource in write order. */
  commit(record: (tx: Transaction<T, A>) => void): Promise<StoredResource<T>[]>;
  readJournal(afterClock: bigint, limit: number): Promise<JournalEntry<T>[]>;
  maxClock(): Promise<bigint>;
}

export type NounServiceOptions<T, A extends string> = {
  store: Store;
  resource: ResourceDefinition<T, A>;
  now?: () => Date;
  /** Attempts after the first for writes marked retryOnConflict. */
  maxRetries?: number;
};

type CreateOp<T> = {
  kind: 'create';
  body: T;
  action: string;
  idempotency?: { key: string; requestHash: string };
};

type UpdateOp<T> = {
  kind: 'update';
  ownerId: string;
  id: string;
  expectedVersion: number;
  mutate: (current: T) => T;
  action: string;
  retry: boolean;
};

type DeleteOp = {
  kind: 'delete';
  ownerId: string;
  id: string;
  expectedVersion: number;
  retry: boolean;
};

type Op<T> = CreateOp<T> | UpdateOp<T> | DeleteOp;

type Outcome<T> = { entry: number } | { unchanged: StoredResource<T> };

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function';

function requireContext(): WriteContext {
  const context = writeContext.current();
  if (context === undefined) throw new MissingWriteContextError();
  return context;
}

function idempotencyKeyOf(received: unknown): string | undefined {
  if (received === undefined || received === null) return undefined;
  // A NUL or a lone surrogate would reach the store as a different key, or as none it can hold.
  const storable =
    typeof received === 'string' &&
    received.length >= 1 &&
    received.length <= 255 &&
    received.isWellFormed() &&
    !received.includes('\0');
  if (!storable) throw new InvalidIdempotencyKeyError(received);
  return received;
}

// Number(undefined) and Number('') land here too, so a request without If-Match gets a 428.
function requireVersion(expectedVersion: number): void {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
    throw new PreconditionRequiredError(expectedVersion);
  }
}

export function createNounService<T, A extends string>(
  options: NounServiceOptions<T, A>,
): NounService<T, A> {
  const { store, resource: definition } = options;
  const now = options.now ?? (() => new Date());
  const maxRetries = options.maxRetries ?? 3;
  const declared = definition.actions ?? [];
  const createActions = new Set<string>([CREATED, ...declared]);
  const updateActions = new Set<string>([UPDATED, ...declared]);

  async function fromStore<R>(operation: string, fn: () => Promise<R>): Promise<R> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof EtchdError) throw error;
      throw new StoreError(`Store ${operation} failed`, { cause: error });
    }
  }

  function conflict(id: string, expected: number | null, actual: number | null) {
    instruments().versionConflicts.add(1);
    return new VersionConflictError(id, expected, actual);
  }

  function action(requested: string | undefined, allowed: Set<string>, fallback: string): string {
    if (requested === undefined) return fallback;
    if (!allowed.has(requested)) {
      throw new TypeError(`Unknown action ${requested}; declare it on the resource definition`);
    }
    return requested;
  }

  async function validate(body: unknown): Promise<T> {
    if (definition.schema === undefined) return body as T;
    const result = await definition.schema['~standard'].validate(body);
    if (result.issues !== undefined) throw new ValidationError(result.issues);
    return result.value;
  }

  const visibleTo = (stored: StoredResource | undefined | null, ownerId: string) =>
    stored != null && !stored.deleted && stored.ownerId === ownerId;

  async function replay(record: IdempotencyRecord, requestHash: string): Promise<StoredResource<T>> {
    if (record.requestHash !== requestHash) throw new IdempotencyKeyReuseError(record.key);
    const stored = await fromStore('get', () => store.get(record.id));
    if (!visibleTo(stored, record.ownerId)) throw new ReplayedResourceGoneError(record.id);
    instruments().idempotentReplays.add(1);
    return stored as StoredResource<T>;
  }

  async function plan(
    ops: readonly Op<T>[],
    context: WriteContext,
  ): Promise<{ commit: Commit; outcomes: Outcome<T>[] }> {
    const targets = [...new Set(ops.flatMap((op) => (op.kind === 'create' ? [] : [op.id])))];
    const loaded =
      targets.length === 0
        ? []
        : await inSpan('etchd.store.read', { 'etchd.read.count': targets.length }, () =>
            fromStore('getMany', () => store.getMany(targets)),
          );
    const current = new Map(loaded.map((stored) => [stored.id, stored as StoredResource<T>]));
    const working = new Map<string, StoredResource<T>>();
    const expected = new Map<string, number | null>();
    const entries: UnclockedJournalEntry[] = [];
    const outcomes: Outcome<T>[] = [];
    let idempotency: IdempotencyRecord | undefined;

    const at = now().toISOString();
    const correlationId = context.correlationId ?? activeTraceId();
    const meta: JournalMeta = {
      commitId: crypto.randomUUID(),
      actor: context.actor,
      ...(correlationId !== undefined && { correlationId }),
    };
    const stamp = {
      updatedAt: at,
      updatedBy: context.actor,
      ...(context.impersonatedBy !== undefined && { impersonatedBy: context.impersonatedBy }),
    };

    // The resource write reuses its last entry's snapshot, so the store's commit check finds them identical cheaply.
    const snapshots = new Map<string, StoredResource<T>>();
    const write = (next: StoredResource<T>, idempotencyKey?: string) => {
      working.set(next.id, next);
      const snapshot = structuredClone(next);
      snapshots.set(next.id, snapshot);
      entries.push({
        createdAt: at,
        resource: snapshot,
        meta: idempotencyKey === undefined ? meta : { ...meta, idempotencyKey },
      });
      outcomes.push({ entry: entries.length - 1 });
    };

    for (const op of ops) {
      if (op.kind === 'create') {
        const body = await validate(op.body);
        const id = uuidv7(Date.parse(at));
        const ownerId = definition.ownerId(body);
        expected.set(id, null);
        if (op.idempotency !== undefined) idempotency = { ...op.idempotency, id, ownerId };
        write(
          {
            id,
            ownerId,
            version: 1,
            deleted: false,
            action: op.action,
            createdAt: at,
            ...stamp,
            resource: body,
          },
          op.idempotency?.key,
        );
        continue;
      }

      const existing = working.get(op.id) ?? current.get(op.id);
      if (existing === undefined || !visibleTo(existing, op.ownerId)) throw new NotFoundError(op.id);
      if (!op.retry && existing.version !== op.expectedVersion) {
        throw conflict(op.id, op.expectedVersion, existing.version);
      }
      if (!expected.has(op.id)) expected.set(op.id, existing.version);
      const base = {
        id: existing.id,
        version: existing.version + 1,
        createdAt: existing.createdAt,
        ...stamp,
      };

      if (op.kind === 'delete') {
        write({ ...base, ownerId: existing.ownerId, deleted: true, action: DELETED, resource: existing.resource });
        continue;
      }

      const mutated: unknown = op.mutate(structuredClone(existing.resource));
      if (isThenable(mutated)) {
        throw new TypeError('mutate must be synchronous: do async work before the write');
      }
      const body = await validate(mutated);
      if (jsonEqual(body, existing.resource)) {
        outcomes.push({ unchanged: structuredClone(existing) });
        continue;
      }
      write({ ...base, ownerId: definition.ownerId(body), deleted: false, action: op.action, resource: body });
    }

    const resources = [...expected]
      .filter(([id]) => snapshots.has(id))
      .map(([id, expectedVersion]) => ({ id, expectedVersion, next: snapshots.get(id)! }));
    return {
      commit: { resources, entries, ...(idempotency !== undefined && { idempotency }) },
      outcomes,
    };
  }

  async function run(ops: readonly Op<T>[], context: WriteContext): Promise<StoredResource<T>[]> {
    for (let attempt = 0; ; attempt++) {
      const { commit, outcomes } = await plan(ops, context);
      if (commit.entries.length === 0) {
        return outcomes.map((outcome) => (outcome as { unchanged: StoredResource<T> }).unchanged);
      }

      const started = performance.now();
      const result = await inSpan(
        'etchd.commit',
        { 'etchd.commit.entries': commit.entries.length },
        () => fromStore('commit', () => store.commit(commit)),
      );
      instruments().commitDuration.record(performance.now() - started);

      if (result.ok) {
        return outcomes.map((outcome) => {
          if ('unchanged' in outcome) return outcome.unchanged;
          return result.entries[outcome.entry]!.resource as StoredResource<T>;
        });
      }

      const { conflict: found } = result;
      if (found.kind === 'idempotency') {
        const record = await fromStore('getIdempotency', () => store.getIdempotency(found.key));
        if (record === null) throw new StoreError(`Store reported idempotency key ${found.key} but has no record of it`);
        if (commit.idempotency === undefined) {
          throw new StoreError(`Store reported idempotency key ${found.key} for a commit that carried none`);
        }
        return [await replay(record, commit.idempotency.requestHash)];
      }

      const sent = commit.resources.find((write) => write.id === found.id);
      const touching = ops.filter((op) => op.kind !== 'create' && op.id === found.id);
      const retryable =
        attempt < maxRetries &&
        sent !== undefined &&
        sent.expectedVersion !== null &&
        touching.length > 0 &&
        touching.every((op) => op.kind !== 'create' && op.retry);
      if (!retryable) throw conflict(found.id, sent?.expectedVersion ?? null, found.actual);
      instruments().versionConflicts.add(1);
    }
  }

  function createOp(body: T, options: Omit<CreateOptions<A>, 'idempotencyKey'>): CreateOp<T> {
    return { kind: 'create', body, action: action(options.action, createActions, CREATED) };
  }

  function updateOp(ownerId: string, id: string, options: UpdateOptions<T, A>): UpdateOp<T> {
    requireVersion(options.expectedVersion);
    return {
      kind: 'update',
      ownerId,
      id,
      expectedVersion: options.expectedVersion,
      mutate: options.mutate,
      action: action(options.action, updateActions, UPDATED),
      retry: options.retryOnConflict === true,
    };
  }

  function deleteOp(ownerId: string, id: string, options: DeleteOptions): DeleteOp {
    requireVersion(options.expectedVersion);
    return { kind: 'delete', ownerId, id, expectedVersion: options.expectedVersion, retry: options.retryOnConflict === true };
  }

  return {
    definition,

    async create(body, options = {}) {
      const context = requireContext();
      const op = createOp(body, options);
      const key = idempotencyKeyOf(options.idempotencyKey);
      if (key === undefined) return (await run([op], context))[0]!;

      const requestHash = await sha256Hex(canonicalJson({ action: op.action, body }));
      const recorded = await fromStore('getIdempotency', () => store.getIdempotency(key));
      if (recorded !== null) return replay(recorded, requestHash);
      return (await run([{ ...op, idempotency: { key, requestHash } }], context))[0]!;
    },

    async update(ownerId, id, options) {
      return (await run([updateOp(ownerId, id, options)], requireContext()))[0]!;
    },

    async delete(ownerId, id, options) {
      return (await run([deleteOp(ownerId, id, options)], requireContext()))[0]!;
    },

    async get(ownerId, id) {
      const stored = await fromStore('get', () => store.get(id));
      return stored !== null && visibleTo(stored, ownerId) ? (stored as StoredResource<T>) : null;
    },

    async getById(id) {
      const stored = await fromStore('get', () => store.get(id));
      return stored !== null && !stored.deleted ? (stored as StoredResource<T>) : null;
    },

    async getMany(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return [];
      const found = await fromStore('getMany', () => store.getMany(unique));
      const byId = new Map(found.map((stored) => [stored.id, stored]));
      return unique.flatMap((id) => {
        const stored = byId.get(id);
        return stored !== undefined && !stored.deleted ? [stored as StoredResource<T>] : [];
      });
    },

    async listByOwner(ownerId, page = {}) {
      const { after, limit } = page;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        throw new RangeError(`limit must be a positive integer, got ${limit}`);
      }
      const rows = (
        await fromStore('listByOwner', () =>
          store.listByOwner(ownerId, {
            ...(after !== undefined && { after }),
            ...(limit !== undefined && { limit: limit + 1 }),
          }),
        )
      ) as StoredResource<T>[];
      if (limit === undefined || rows.length <= limit) return { items: rows, next: null };
      const items = rows.slice(0, limit);
      return { items, next: items.at(-1)!.id };
    },

    async commit(record) {
      const context = requireContext();
      const ops: Op<T>[] = [];
      let open = true;
      const recording = <F extends (...args: never[]) => Op<T>>(build: F) =>
        (...args: Parameters<F>) => {
          if (!open) throw new TypeError('This transaction has already been committed');
          ops.push(build(...args));
        };
      const tx: Transaction<T, A> = {
        create: recording((body: T, options: Omit<CreateOptions<A>, 'idempotencyKey'> = {}) => createOp(body, options)),
        update: recording(updateOp),
        delete: recording(deleteOp),
      };
      const returned: unknown = record(tx);
      open = false;
      if (isThenable(returned)) {
        throw new TypeError('The commit callback must be synchronous: read first, then record writes');
      }
      return ops.length === 0 ? [] : run(ops, context);
    },

    async readJournal(afterClock, limit) {
      if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`limit must be a positive integer, got ${limit}`);
      if (typeof afterClock !== 'bigint' || afterClock < 0n || afterClock > MAX_CLOCK) {
        throw new RangeError(`afterClock must be from 0 to ${MAX_CLOCK}, got ${String(afterClock)}`);
      }
      return (await fromStore('readJournal', () => store.readJournal(afterClock, limit))) as JournalEntry<T>[];
    },

    async maxClock() {
      return fromStore('maxClock', () => store.maxClock());
    },
  };
}
