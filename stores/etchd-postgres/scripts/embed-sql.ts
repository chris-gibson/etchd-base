// Embeds sql/schema.sql in a module, so the store needs no filesystem at runtime and runs on edge runtimes too.
import { readFileSync, writeFileSync } from 'node:fs';

const source = new URL('../sql/schema.sql', import.meta.url);
const target = new URL('../src/schema.generated.ts', import.meta.url);

export function generatedModule(sql: string): string {
  return `// Generated from sql/schema.sql by \`npm run generate\`. Edit the SQL file, not this one.\nexport const schemaSql = ${JSON.stringify(sql)};\n`;
}

if (import.meta.main) {
  writeFileSync(target, generatedModule(readFileSync(source, 'utf8')));
  console.log('Embedded sql/schema.sql in src/schema.generated.ts');
}
