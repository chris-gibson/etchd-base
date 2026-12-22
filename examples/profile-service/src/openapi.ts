import { z } from 'zod';
import { ProfileSchema, updates } from './profile.ts';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ 'application/json': { schema } });
const errorResponse = (description: string) => ({ description, content: json(ref('Error')) });
const errors = {
  '401': errorResponse('Missing or invalid bearer JWT or journal token'),
  '404': errorResponse('Resource not found for this identity'),
  '422': errorResponse('Validation failed or idempotency key reused with another body'),
  '500': errorResponse('Internal error'),
  '503': errorResponse('Store failure; a write may have committed'),
};
const etag = { ETag: { description: 'Quoted resource version for the next If-Match', schema: { type: 'string', example: '"1"' } } };
const storedResponse = (description: string) => ({ description, headers: etag, content: json(ref('StoredProfile')) });
const pathId = { name: 'id', in: 'path', required: true, description: 'The identity ID', schema: { type: 'string' } };
const ifMatch = { name: 'If-Match', in: 'header', required: true,
  description: 'Current ETag. A retry after a successful write returns 409; read the profile again.',
  schema: { type: 'string', example: '"1"' } };
const correlation = { name: 'X-Correlation-Id', in: 'header', schema: { type: 'string' } };
const requestBody = (schema: unknown) => ({ required: true, content: json(schema) });
const updateResponses = {
  '200': storedResponse('Updated profile; a no-op keeps its version and writes no journal entry'),
  ...errors,
  '409': errorResponse('Stale resource version'),
  '428': errorResponse('Missing or unusable If-Match'),
};

const paths: Record<string, unknown> = {
  '/auth/token': {
    post: { tags: ['Authentication'], operationId: 'mintToken', summary: 'Mint an example JWT', security: [],
      description: 'Development only: accepts any identity without checking credentials. Tokens expire after one hour.',
      requestBody: requestBody({ type: 'object', required: ['identityId'], properties: {
        identityId: { type: 'string', minLength: 1, maxLength: 255, example: 'example-identity' },
      } }),
      responses: { '200': { description: 'Signed bearer token', content: json({ type: 'object', required: ['access_token', 'token_type', 'expires_in'],
        properties: { access_token: { type: 'string' }, token_type: { type: 'string', const: 'Bearer' }, expires_in: { type: 'integer', const: 3600 } } }) },
        '422': errorResponse('Invalid identity') } },
  },
  '/profiles': {
    post: {
      tags: ['Profiles'], operationId: 'createProfile', summary: 'Create a profile',
      description: 'The verified JWT subject becomes both the profile ID and its owner, so each identity has one profile. Replaying a create key returns 201 with the existing resource.',
      parameters: [correlation, { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', minLength: 1, maxLength: 255 } }],
      requestBody: requestBody(ref('CreateProfile')),
      responses: { '201': storedResponse('Created or replayed profile'), ...errors,
        '400': errorResponse('Invalid idempotency key'), '409': errorResponse('This identity already has a profile'), '413': errorResponse('Commit too large') },
    },
    get: {
      tags: ['Profiles'], operationId: 'listProfiles', summary: 'List the caller’s profiles',
      parameters: [
        { name: 'after', in: 'query', schema: { type: 'string' } },
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, default: 100 } },
      ],
      responses: { '200': { description: 'Page of profiles', content: json({ type: 'object', required: ['items', 'next'],
        properties: { items: { type: 'array', items: ref('StoredProfile') }, next: { type: ['string', 'null'] } } }) }, ...errors },
    },
  },
  '/profiles/{id}': {
    get: { tags: ['Profiles'], operationId: 'getProfile', summary: 'Read a profile', parameters: [pathId],
      responses: { '200': storedResponse('Profile owned by the caller'), ...errors } },
  },
  '/profiles/{id}/updateName': {
    post: { tags: ['Profiles'], operationId: 'updateName', summary: 'Update both names atomically',
      description: 'Each changed name records its own action and increments the version once, in a single commit.',
      parameters: [pathId, ifMatch, correlation],
      requestBody: requestBody(z.toJSONSchema(ProfileSchema.pick({ firstName: true, lastName: true }))),
      responses: updateResponses },
  },
  '/internal/v1/maxClock': {
    get: { tags: ['Journal'], operationId: 'maxClock', summary: 'Get the largest safe journal clock',
      security: [{ BearerAuth: [], JournalToken: [] }],
      responses: { '200': { description: 'Safe clock', content: json({ type: 'object', required: ['maxClock'],
        properties: { maxClock: { type: 'string', pattern: '^\\d+$', example: '0' } } }) }, ...errors } },
  },
  '/internal/v1/journal': {
    get: { tags: ['Journal'], operationId: 'readJournal', summary: 'Read journal entries after a clock',
      description: 'Clocks are exclusive string cursors. JOURNAL_TOKEN is only required when configured on the server.',
      security: [{ BearerAuth: [], JournalToken: [] }],
      parameters: [
        { name: 'clock', in: 'query', schema: { type: 'string', pattern: '^\\d+$', default: '0' } },
        { name: 'limit', in: 'query', description: 'Values above 1000 are capped', schema: { type: 'integer', minimum: 1, default: 100 } },
      ],
      responses: { '200': { description: 'Entries in ascending clock order', content: json({ type: 'object', required: ['entries'],
        properties: { entries: { type: 'array', items: ref('JournalEntry') } } }) },
        ...errors, '400': errorResponse('Invalid clock or limit') } },
  },
};

for (const [endpoint, field, action, schema] of updates) {
  paths[`/profiles/{id}/${endpoint}`] = {
    post: { tags: ['Profiles'], operationId: endpoint, summary: `Update ${field}`,
      description: `Records ${action} when the value changes.${['phoneNumber', 'age', 'heightCm'].includes(field) ? ' Send null to clear the property.' : ''}`,
      parameters: [pathId, ifMatch, correlation],
      requestBody: requestBody(z.toJSONSchema(z.object({ [field]: schema }))),
      responses: updateResponses },
  };
}

export const openapi = {
  openapi: '3.1.0',
  info: { title: 'Etchd Profile Service', version: '0.1.0',
    description: 'Mint a token using POST /auth/token, then paste access_token into Authorize → BearerAuth. Tokens use sub for ownership. The mint endpoint is for development only and accepts any identity. JournalToken is required only when JOURNAL_TOKEN is configured.' },
  security: [{ BearerAuth: [] }],
  tags: [{ name: 'Authentication' }, { name: 'Profiles' }, { name: 'Journal' }],
  paths,
  components: {
    securitySchemes: {
      BearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Paste access_token from POST /auth/token' },
      JournalToken: { type: 'apiKey', in: 'header', name: 'X-Journal-Token', description: 'Additional journal credential, required only when JOURNAL_TOKEN is set' },
    },
    schemas: {
      CreateProfile: z.toJSONSchema(ProfileSchema.omit({ identityId: true })),
      Profile: z.toJSONSchema(ProfileSchema),
      StoredProfile: {
        type: 'object', required: ['id', 'ownerId', 'version', 'deleted', 'action', 'createdAt', 'updatedAt', 'updatedBy', 'resource'],
        properties: {
          id: { type: 'string', description: 'Same as ownerId' }, ownerId: { type: 'string' },
          version: { type: 'integer', minimum: 1 }, deleted: { type: 'boolean' }, action: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' }, updatedAt: { type: 'string', format: 'date-time' },
          updatedBy: { type: 'string' }, impersonatedBy: { type: 'string' }, resource: ref('Profile'),
        },
      },
      JournalEntry: {
        type: 'object', required: ['clock', 'createdAt', 'resource', 'meta'],
        properties: {
          clock: { type: 'string', pattern: '^\\d+$' }, createdAt: { type: 'string', format: 'date-time' },
          resource: ref('StoredProfile'), meta: { type: 'object', properties: {
            commitId: { type: 'string' }, actor: { type: 'string' }, correlationId: { type: 'string' }, idempotencyKey: { type: 'string' },
          } },
        },
      },
      Error: { type: 'object', required: ['error'], properties: {
        error: { type: 'string' }, issues: { type: 'array', items: { type: 'object', properties: { message: { type: 'string' }, path: { type: 'array', items: {} } } } },
      } },
    },
  },
};
