export type ResourceMeta = {
  id: string;
  ownerId: string;
  version: number;
  deleted: boolean;
  action: string;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
  impersonatedBy?: string;
};

export type StoredResource<T = unknown> = ResourceMeta & {
  /** A JSON document. */
  resource: T;
};

export type JournalMeta = {
  commitId: string;
  actor?: string;
  correlationId?: string;
  idempotencyKey?: string;
};

export type JournalEntry<T = unknown> = {
  clock: bigint;
  createdAt: string;
  resource: StoredResource<T>;
  meta: JournalMeta;
};

export type UnclockedJournalEntry<T = unknown> = Omit<JournalEntry<T>, 'clock'>;

export type ResourceWrite = {
  id: string;
  /** null means the resource must not exist yet. */
  expectedVersion: number | null;
  /** Final state after every write to this resource in the commit. */
  next: StoredResource;
};

export type IdempotencyRecord = {
  key: string;
  id: string;
  /** The owner the create wrote, so a replay can tell when the resource has since changed hands. */
  ownerId: string;
  requestHash: string;
};

/**
 * Every store must reject a commit that breaks these rules with MalformedCommitError, by calling
 * assertValidCommit before touching storage. Each resource's journal entries climb one version at a
 * time from its expectedVersion, and the last one equals its `next`. Ids, owner ids and keys are 1 to 255
 * characters, no text anywhere holds a NUL or a lone surrogate, bodies are JSON, and times are written
 * as Date.toISOString writes them, so every backend stores and returns the same thing.
 */
export type Commit = {
  /** One per resource, even when the resource is written several times; each needs a journal entry. */
  resources: ResourceWrite[];
  /** At least one, each naming a resource in `resources`, in write order. The store assigns clocks in this order. */
  entries: UnclockedJournalEntry[];
  /** Must not exist yet, and must name a resource the commit creates (expectedVersion null), with its owner. */
  idempotency?: IdempotencyRecord;
};

export type VersionConflict = {
  kind: 'version';
  id: string;
  /**
   * The version seen at or after the rejection, so a later writer's version may show here.
   * Only for error messages: the core re-reads before any retry.
   */
  actual: number | null;
};

export type IdempotencyConflict = {
  kind: 'idempotency';
  key: string;
};

export type CommitResult =
  | { ok: true; entries: JournalEntry[] }
  | { ok: false; conflict: VersionConflict | IdempotencyConflict };

export type PageRequest = {
  after?: string;
  /** A positive integer below Number.MAX_SAFE_INTEGER: the core checks it, so stores need not. Left out, there is no limit. */
  limit?: number;
};

/**
 * A storage backend for one noun service. Stores know nothing about the pattern's rules:
 * the core decides what to write, and a store checks preconditions, applies each commit
 * atomically and assigns clocks. The core never passes a read an id, owner or key holding a NUL or
 * a lone surrogate. Run the conformance suite to prove a store.
 *
 * Clocks run from 1 to MAX_CLOCK (2^63 - 1); a store may assume every clock it is given is in
 * that range, and fails a commit that would run past it with StoreError: by calling assertClocksAvailable,
 * or with an equivalent check made atomically with its journal insert.
 */
export interface Store {
  /** Includes soft-deleted resources; the core decides what callers may see. */
  get(id: string): Promise<StoredResource | null>;
  /** The caller passes each id once. Missing ids are left out, and results come in any order. */
  getMany(ids: readonly string[]): Promise<StoredResource[]>;
  /** Non-deleted resources of one owner, in code point order of id, starting after `page.after`. */
  listByOwner(ownerId: string, page?: PageRequest): Promise<StoredResource[]>;
  getIdempotency(key: string): Promise<IdempotencyRecord | null>;
  /**
   * Applies every resource write, journal entry and the idempotency record, or none of them.
   * A failed precondition comes back as a conflict value. When several fail, a version conflict
   * wins over an idempotency conflict, and any one of the failing resource writes may be reported.
   * A malformed commit throws MalformedCommitError; one over the store's own limits throws CommitTooLargeError.
   */
  commit(commit: Commit): Promise<CommitResult>;
  /**
   * Never returns an entry while an entry with a lower clock could still appear. `limit` is a
   * positive integer and `afterClock` is from 0 to MAX_CLOCK; the core checks both.
   */
  readJournal(afterClock: bigint, limit: number): Promise<JournalEntry[]>;
  /** The largest clock inside the visible prefix, or 0n when the journal is empty. */
  maxClock(): Promise<bigint>;
}
