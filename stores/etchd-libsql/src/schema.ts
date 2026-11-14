import type { BatchClient } from './client.ts';
import { schemaSql } from './schema.generated.ts';
export { schemaSql };
export const schemaStatements = schemaSql
  .split(';')
  .map((sql) => sql.trim())
  .filter(Boolean);
export async function createSchemaIfMissing(client: BatchClient): Promise<void> {
  await client.batch(schemaStatements.map((sql) => ({ sql, args: [] })));
}
