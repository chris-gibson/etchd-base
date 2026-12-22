/**
 * What every backend can hold. Postgres refuses NUL and lone surrogates in text and jsonb and cannot
 * index long text, while SQLite and memory accept both, so the strictest rule applies everywhere.
 */

const MAX_IDENTIFIER_LENGTH = 255;

export function textProblem(value: unknown): string | undefined {
  if (typeof value !== 'string') return `must be a string, got ${value === null ? 'null' : typeof value}`;
  if (value.includes('\0')) return 'must not contain a NUL character';
  if (!value.isWellFormed()) return 'must not contain a lone surrogate';
  return undefined;
}

/** Ids, owner ids and idempotency keys: they are indexed, so their length is bounded too. */
export function identifierProblem(value: unknown): string | undefined {
  const problem = textProblem(value);
  if (problem !== undefined) return problem;
  const { length } = value as string;
  return length < 1 || length > MAX_IDENTIFIER_LENGTH
    ? `must be 1 to ${MAX_IDENTIFIER_LENGTH} characters, got ${length}`
    : undefined;
}

export type JsonTextProblem = { message: string; path: (string | number)[] };

// JSON.stringify escapes exactly these characters. A literal backslash-u in the data matches as well,
// so a hit only means the walk below has to decide.
const SUSPECT = /\\u(?:0000|d[89a-f])/;

/** Finds text that not every backend could store, given a document's JSON. */
export function jsonTextProblem(json: string): JsonTextProblem | undefined {
  return SUSPECT.test(json) ? findTextProblem(JSON.parse(json), []) : undefined;
}

function findTextProblem(value: unknown, path: (string | number)[]): JsonTextProblem | undefined {
  if (typeof value === 'string') {
    const message = textProblem(value);
    return message === undefined ? undefined : { message, path };
  }
  if (value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const found = findTextProblem(item, [...path, i]);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [key, item] of Object.entries(value)) {
    const problem = textProblem(key);
    if (problem !== undefined) return { message: `object keys ${problem}`, path };
    const found = findTextProblem(item, [...path, key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Exactly what Date.toISOString returns for years 1 to 9999, the only form every backend returns unchanged. */
export function isStorableTime(value: unknown): boolean {
  if (typeof value !== 'string' || value.length !== 24 || value.startsWith('0000')) return false;
  const time = new Date(value);
  return !Number.isNaN(time.getTime()) && time.toISOString() === value;
}
