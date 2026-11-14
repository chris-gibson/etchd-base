export type SqliteValue = string | number | bigint | null;
export interface SqliteClient {
  all(sql: string, params?: readonly SqliteValue[]): Record<string, unknown>[];
  run(sql: string, params?: readonly SqliteValue[]): { changes: number };
}
type Statement = {
  all(...params: SqliteValue[]): unknown[];
  run(...params: SqliteValue[]): { changes: number | bigint };
};
type NodeStatement = Statement & { setReadBigInts(enabled: boolean): void };
export function fromNodeSqlite(db: { prepare(sql: string): NodeStatement }): SqliteClient {
  const cache = new Map<string, NodeStatement>();
  const statement = (sql: string) => {
    let prepared = cache.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      prepared.setReadBigInts(true);
      cache.set(sql, prepared);
    }
    return prepared;
  };
  return {
    all: (sql, params = []) => statement(sql).all(...params) as Record<string, unknown>[],
    run: (sql, params = []) => ({ changes: Number(statement(sql).run(...params).changes) }),
  };
}
export function fromBunSqlite(db: { query(sql: string): Statement }): SqliteClient {
  return {
    all: (sql, params = []) => db.query(sql).all(...params) as Record<string, unknown>[],
    run: (sql, params = []) => ({ changes: Number(db.query(sql).run(...params).changes) }),
  };
}
