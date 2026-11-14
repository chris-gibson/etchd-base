export {
  fromNodeSqlite,
  fromBunSqlite,
  fromLibsql,
  BatchRejected,
  type BatchClient,
  type BunSqliteLike,
  type LibsqlClientLike,
  type LibsqlOptions,
  type NodeSqliteLike,
  type SqlStatement,
  type SqlValue,
  /** @deprecated Use BatchClient. */
  type BatchClient as SqliteClient,
  /** @deprecated Use SqlValue. */
  type SqlValue as SqliteValue,
} from './client.ts';
/** @deprecated Use SqliteStoreOptions; the libSQL size limit is set with fromLibsql(client, { maxBatchBytes }). */
export type { SqliteStoreOptions as LibsqlStoreOptions } from './store.ts';
export { createSqliteStore, type SqliteStoreOptions } from './store.ts';
export { schemaSql, schemaStatements, createSchemaIfMissing } from './schema.ts';
