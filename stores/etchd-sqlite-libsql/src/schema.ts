import type { BatchClient } from './client.ts';
import { schemaSql } from './schema.generated.ts';
export { schemaSql };
export const schemaStatements: readonly string[] = schemaSql
  .split(/;\s*$/m)
  .map((sql) => sql.trim())
  .filter((sql) => sql.split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('--')));
const SCHEMA_OBJECTS = ['Resources', 'Journal', 'IdempotentResources', 'CommitGuard', 'IX_Resources_OwnerId'];
/** Checks with a read first, so a read-only token works and a normal startup takes no write lock. */
export async function createSchemaIfMissing(client: BatchClient): Promise<void> {
  const present = await client.query({
    sql: `select name from sqlite_master where type in ('table', 'index') and name in (select value from json_each(?))`,
    args: [JSON.stringify(SCHEMA_OBJECTS)],
  });
  if (present.length === SCHEMA_OBJECTS.length) return;
  await client.batch(schemaStatements.map((sql) => ({ sql, args: [] })));
}
