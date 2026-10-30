import type { StandardSchemaV1 } from './standard-schema.ts';

export type ResourceDefinition<T, A extends string = string> = {
  readonly type: string;
  readonly ownerId: (resource: T) => string;
  readonly schema?: StandardSchemaV1<unknown, T>;
  /** Service actions beyond CREATED, UPDATED and DELETED. */
  readonly actions?: readonly A[];
};

export function defineResource<T, const A extends string = string>(
  definition: ResourceDefinition<T, A>,
): ResourceDefinition<T, A> {
  if (typeof definition.type !== 'string' || definition.type === '') {
    throw new TypeError('A resource needs a non-empty type');
  }
  if (typeof definition.ownerId !== 'function') {
    throw new TypeError(`Resource ${definition.type} needs an ownerId function`);
  }
  return Object.freeze({ ...definition, actions: Object.freeze([...(definition.actions ?? [])]) });
}
