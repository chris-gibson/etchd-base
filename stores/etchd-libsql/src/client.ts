export type SqlStatement = {
  sql: string;
  args: readonly (string | number | bigint | null)[];
};
export interface BatchClient {
  query(statement: SqlStatement): Promise<Record<string, unknown>[]>;
  batch(statements: readonly SqlStatement[]): Promise<Record<string, unknown>[][]>;
}
export class BatchRejected extends Error {
  readonly statementIndex: number;
  constructor(statementIndex: number, cause: unknown) {
    super('Atomic batch rejected', { cause });
    this.statementIndex = statementIndex;
  }
}
type DriverStatement = {
  sql: string;
  args: (string | number | bigint | null)[];
};
export type LibsqlClientLike = {
  execute(statement: DriverStatement): Promise<{ rows: Record<string, unknown>[] }>;
  batch(statements: DriverStatement[], mode: 'write'): Promise<{ rows: Record<string, unknown>[] }[]>;
};
export function fromLibsql(client: LibsqlClientLike): BatchClient {
  return {
    async query(statement) {
      return (await client.execute({ sql: statement.sql, args: [...statement.args] })).rows;
    },
    async batch(statements) {
      try {
        return (
          await client.batch(
            statements.map((s) => ({ sql: s.sql, args: [...s.args] })),
            'write',
          )
        ).map((r) => r.rows);
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 'SQLITE_CONSTRAINT' &&
          'statementIndex' in error &&
          Number.isInteger(error.statementIndex)
        ) {
          throw new BatchRejected(Number(error.statementIndex), error);
        }
        throw error;
      }
    },
  };
}
