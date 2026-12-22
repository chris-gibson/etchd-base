import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import {
  createJournalHandler, createNounService, EtchdError, httpStatusOf,
  NotFoundError, ValidationError, writeContext, type Store,
} from 'etchd-base';
import { profile, ProfileSchema, updates } from './profile.ts';
import { mountDocs } from './docs.ts';
import { createJwtAuth, TokenRequestSchema } from './auth.ts';

const versionFrom = (header: string | undefined) => Number(header?.replaceAll('"', ''));

export function createApp(store: Store, options: { journalToken?: string; jwtSecret?: string } = {}) {
  const profiles = createNounService({ store, resource: profile });
  const app = new Hono<{ Variables: { identityId: string } }>();

  mountDocs(app);
  const auth = createJwtAuth(options.jwtSecret);
  app.post('/auth/token', async (c) => {
    const parsed = TokenRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) throw new ValidationError(parsed.error.issues);
    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json(await auth.mint(parsed.data.identityId));
  });

  app.use('*', async (c, next) => {
    const actor = await auth.authenticate(c.req.raw);
    if (!actor) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'A valid bearer JWT is required' }, 401);
    }
    c.set('identityId', actor);
    return writeContext.run({ actor, correlationId: c.req.header('X-Correlation-Id') }, next);
  });

  const journal = createJournalHandler(profiles, {
    basePath: '/internal',
    authorize: (request) => options.journalToken === undefined ||
      request.headers.get('X-Journal-Token') === options.journalToken,
  });
  app.all('/internal/*', (c) => journal(c.req.raw));

  app.post('/profiles', async (c) => {
    const body = await c.req.json();
    const identityId = c.get('identityId');
    const created = await profiles.create(
      { ...body, identityId },
      { id: identityId, idempotencyKey: c.req.header('Idempotency-Key') },
    );
    c.header('ETag', `"${created.version}"`);
    return c.json(created, 201);
  });

  app.get('/profiles/:id', async (c) => {
    const stored = await profiles.get(c.get('identityId'), c.req.param('id'));
    if (stored === null) throw new NotFoundError(c.req.param('id'));
    c.header('ETag', `"${stored.version}"`);
    return c.json(stored);
  });

  app.get('/profiles', async (c) => {
    const limit = c.req.query('limit');
    if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) {
      throw new ValidationError([{ message: 'limit must be a positive integer', path: ['limit'] }]);
    }
    return c.json(await profiles.listByOwner(c.get('identityId'), {
      after: c.req.query('after'), limit: limit === undefined ? 100 : Number(limit),
    }));
  });

  for (const [endpoint, field, action, schema] of updates) {
    app.post(`/profiles/:id/${endpoint}`, async (c) => {
      const parsed = z.object({ [field]: schema }).safeParse(await c.req.json());
      if (!parsed.success) throw new ValidationError(parsed.error.issues);
      const value = parsed.data[field];
      const updated = await profiles.update(c.get('identityId'), c.req.param('id'), {
        expectedVersion: versionFrom(c.req.header('If-Match')),
        action,
        mutate: (current) => {
          if (value === null) {
            const next = { ...current };
            delete next[field as 'phoneNumber' | 'age' | 'heightCm'];
            return next;
          }
          return { ...current, [field]: value };
        },
      });
      c.header('ETag', `"${updated.version}"`);
      return c.json(updated);
    });
  }

  app.post('/profiles/:id/updateName', async (c) => {
    const parsed = ProfileSchema.pick({ firstName: true, lastName: true }).safeParse(await c.req.json());
    if (!parsed.success) throw new ValidationError(parsed.error.issues);
    const ownerId = c.get('identityId');
    const id = c.req.param('id');
    const expectedVersion = versionFrom(c.req.header('If-Match'));
    const current = await profiles.get(ownerId, id);
    if (current === null) throw new NotFoundError(id);
    // A no-op first update leaves the version unchanged for the second write.
    const secondVersion = expectedVersion + Number(current.resource.firstName !== parsed.data.firstName);
    const results = await profiles.commit((tx) => {
      tx.update(ownerId, id, { expectedVersion, action: 'FIRST_NAME_UPDATED',
        mutate: (p) => ({ ...p, firstName: parsed.data.firstName }) });
      tx.update(ownerId, id, { expectedVersion: secondVersion, action: 'LAST_NAME_UPDATED',
        mutate: (p) => ({ ...p, lastName: parsed.data.lastName }) });
    });
    const updated = results.at(-1)!;
    c.header('ETag', `"${updated.version}"`);
    return c.json(updated);
  });

  app.onError((error, c) => c.json({
    error: error instanceof EtchdError ? error.message : 'internal error',
    ...(error instanceof ValidationError && { issues: error.issues }),
  }, httpStatusOf(error) as ContentfulStatusCode));
  return app;
}
