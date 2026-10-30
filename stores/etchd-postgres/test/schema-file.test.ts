import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { generatedModule } from '../scripts/embed-sql.ts';
import { schemaStatements } from '../src/schema.ts';

describe('sql/schema.sql', () => {
  it('matches the embedded copy; run `npm run generate` after editing it', () => {
    const sql = readFileSync(new URL('../sql/schema.sql', import.meta.url), 'utf8');
    const embedded = readFileSync(new URL('../src/schema.generated.ts', import.meta.url), 'utf8');
    expect(embedded).toBe(generatedModule(sql));
  });

  it('splits into one statement per create', () => {
    expect(schemaStatements).toHaveLength(4);
    expect(schemaStatements.every((statement) => /^(--.*\n)*\s*create /.test(statement))).toBe(true);
  });
});
