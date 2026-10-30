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
  type: string;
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
  type: string;
  id: string;
  /** null means the resource must not exist yet. */
  expectedVersion: number | null;
  /** Final state after every write to this resource in the commit. */
  next: StoredResource;
};

export type IdempotencyRecord = {
  key: string;
  type: string;
  id: string;
  requestHash: string;
};

export type Commit = {
  /** One per resource, even when the resource is written several times. */
  resources: ResourceWrite[];
  /** One per write, in write order. The store assigns clocks in this order. */
  entries: UnclockedJournalEntry[];
  /** Must not exist yet. */
  idempotency?: IdempotencyRecord;
};

export type VersionConflict = {
  kind: 'version';
  type: string;
  id: string;
  actual: number | null;
};

export type IdempotencyConflict = {
  kind: 'idempotency';
  type: string;
  key: string;
};

export type CommitResult =
  | { ok: true; entries: JournalEntry[] }
  | { ok: false; conflict: VersionConflict | IdempotencyConflict };

export type PageRequest = {
  after?: string;
  limit?: number;
};

/**
 * A storage backend. Stores know nothing about the pattern's rules: the core
 * decides what to write, and a store checks preconditions, applies each commit
 * atomically and assigns clocks. Run the conformance suite to prove a store.
 */
export interface Store {
  /** Includes soft-deleted resources; the core decides what callers may see. */
  get(type: string, id: string): Promise<StoredResource | null>;
  /** Missing ids are left out. */
  getMany(type: string, ids: readonly string[]): Promise<StoredResource[]>;
  /** Non-deleted resources of one owner, in code point order of id, starting after `page.after`. */
  listByOwner(type: string, ownerId: string, page?: PageRequest): Promise<StoredResource[]>;
  getIdempotency(type: string, key: string): Promise<IdempotencyRecord | null>;
  /**
   * Applies every resource write, journal entry and the idempotency record, or none of them.
   * A failed precondition comes back as a conflict value; a commit over the store's own
   * limits throws CommitTooLargeError.
   */
  commit(commit: Commit): Promise<CommitResult>;
  /** Never returns an entry while an entry with a lower clock could still appear. */
  readJournal(type: string, afterClock: bigint, limit: number): Promise<JournalEntry[]>;
  /** The largest clock inside the visible prefix, or 0n when the journal is empty. */
  maxClock(): Promise<bigint>;
}
