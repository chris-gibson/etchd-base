import type { SqlClient } from './client.ts';
import { schemaSql } from './schema.generated.ts';

/** The contents of sql/schema.sql, for teams whose migrations own the schema. */
export { schemaSql };

/** The script as separate statements, since not every driver runs several statements in one query. */
export const schemaStatements: readonly string[] = schemaSql
  .split(/;\s*$/m)
  .map((statement) => statement.trim())
  .filter((statement) => statement.split('\n').some((line) => line.trim() !== '' && !line.trim().startsWith('--')));

/** Checks first, so a normal startup takes no schema lock. */
export async function createSchemaIfMissing(client: SqlClient): Promise<void> {
  const [row] = await client.query(
    `select to_regclass('"Resources"') is not null and to_regclass('"Journal"') is not null
       and to_regclass('"IdempotentResources"') is not null as exists`,
  );
  if (row?.exists === true) return;

  await client.transaction(async (tx) => {
    // Service instances starting together would otherwise race on CREATE TABLE IF NOT EXISTS.
    await tx.query(`select pg_advisory_xact_lock(hashtext('etchd.schema'))`);
    for (const statement of schemaStatements) await tx.query(statement);
  });
}
