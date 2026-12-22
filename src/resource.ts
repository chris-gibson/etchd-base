import { identifierProblem } from './storable.ts';
import type { StandardSchemaV1 } from './standard-schema.ts';

// A declared DELETED would let an update journal itself as a delete.
const BUILT_IN_ACTIONS: ReadonlySet<string> = new Set(['CREATED', 'UPDATED', 'DELETED']);

export type ResourceDefinition<T, A extends string = string> = {
  readonly ownerId: (resource: T) => string;
  /**
   * Runs on every write, so an update validates a stored resource again: the schema must accept its own
   * output, and a transform must leave an already transformed value alone. Its output is stored as JSON,
   * so use strings rather than Dates.
   */
  readonly schema?: StandardSchemaV1<unknown, T>;
  /** Service actions beyond CREATED, UPDATED and DELETED. */
  readonly actions?: readonly A[];
};

export function defineResource<T, const A extends string = string>(
  definition: ResourceDefinition<T, A>,
): ResourceDefinition<T, A> {
  if (typeof definition.ownerId !== 'function') {
    throw new TypeError('A resource definition needs an ownerId function');
  }
  for (const action of definition.actions ?? []) {
    const problem = BUILT_IN_ACTIONS.has(action) ? 'is built in and needs no declaring' : identifierProblem(action);
    if (problem !== undefined) throw new TypeError(`Action ${JSON.stringify(action)} ${problem}`);
  }
  return Object.freeze({ ...definition, actions: Object.freeze([...(definition.actions ?? [])]) });
}
