import { AsyncLocalStorage } from 'node:async_hooks';

export type WriteContext = {
  actor: string;
  impersonatedBy?: string;
  correlationId?: string;
};

const storage = new AsyncLocalStorage<WriteContext>();

/** Set once per request; every write inside it records who made the change. */
export const writeContext = {
  run<R>(context: WriteContext, fn: () => R): R {
    return storage.run(context, fn);
  },
  current(): WriteContext | undefined {
    return storage.getStore();
  },
};
