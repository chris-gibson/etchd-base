import type { SqliteClient } from './client.ts';
import { schemaSql } from './schema.generated.ts';
export { schemaSql };
export const schemaStatements = schemaSql
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);
export function createSchemaIfMissing(client: SqliteClient): void {
  const tables = client.all(
    `select name from sqlite_master where type = 'table' and name in ('Resources', 'Journal', 'IdempotentResources')`,
  );
  if (tables.length === 3) return;
  client.run('begin immediate');
  try {
    for (const sql of schemaStatements) client.run(sql);
    client.run('commit');
  } catch (error) {
    client.run('rollback');
    throw error;
  }
}
