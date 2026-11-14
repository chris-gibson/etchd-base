import type { SqliteClient } from './client.ts';
import { schemaSql } from './schema.generated.ts';
export { schemaSql };
export const schemaStatements: readonly string[] = schemaSql
  .split(/;\s*$/m)
  .map((s) => s.trim())
  .filter((s) => s.split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('--')));
const SCHEMA_OBJECTS = ['Resources', 'Journal', 'IdempotentResources', 'IX_Resources_OwnerId'];
export function createSchemaIfMissing(client: SqliteClient): void {
  const present = client.all(
    `select name from sqlite_master where type in ('table', 'index') and name in (select value from json_each(?))`,
    [JSON.stringify(SCHEMA_OBJECTS)],
  );
  if (present.length === SCHEMA_OBJECTS.length) return;
  client.run('begin immediate');
  try {
    for (const sql of schemaStatements) client.run(sql);
    client.run('commit');
  } catch (error) {
    rollback(client);
    throw error;
  }
}
/** SQLite rolls back by itself on errors such as SQLITE_FULL; a second rollback would then hide the real error. */
export function rollback(client: SqliteClient): void {
  try {
    client.run('rollback');
  } catch {}
}
