import { SpanStatusCode } from '@opentelemetry/api';
import { inSpan, instruments } from './telemetry.ts';
import type { JournalEntry } from './types.ts';

export const JOURNAL_PROTOCOL_VERSION = 'v1';

export type JournalSource = {
  readonly definition: { readonly type: string };
  readJournal(afterClock: bigint, limit: number): Promise<JournalEntry[]>;
  maxClock(): Promise<bigint>;
};

export type JournalHandlerOptions = {
  /** Return false to answer 401. */
  authorize?: (request: Request) => boolean | Promise<boolean>;
  /** Path prefix the endpoints are mounted under, such as '/internal'. */
  basePath?: string;
  defaultLimit?: number;
  /** Larger requested limits are lowered to this. */
  maxLimit?: number;
};

export type SerializedJournalEntry<T = unknown> = Omit<JournalEntry<T>, 'clock'> & { clock: string };

export function serializeJournalEntry<T>(entry: JournalEntry<T>): SerializedJournalEntry<T> {
  return { ...entry, clock: entry.clock.toString() };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const DIGITS = /^\d+$/;

/**
 * Serves GET <basePath>/maxClock and GET <basePath>/v1/<type>/journal?clock=<c>&limit=<n>,
 * where clock is exclusive and defaults to 0.
 */
export function createJournalHandler(
  source: JournalSource,
  options: JournalHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const defaultLimit = options.defaultLimit ?? 100;
  const maxLimit = options.maxLimit ?? 1000;
  const { type } = source.definition;
  const journalPath = `${basePath}/${JOURNAL_PROTOCOL_VERSION}/${encodeURIComponent(type)}/journal`;
  const journalPattern = new RegExp(`^${escapeRegExp(basePath)}/${JOURNAL_PROTOCOL_VERSION}/([^/]+)/journal$`);

  async function serveJournal(url: URL): Promise<Response> {
    const clockParam = url.searchParams.get('clock') ?? '0';
    const limitParam = url.searchParams.get('limit');
    if (!DIGITS.test(clockParam)) return json(400, { error: 'clock must be a non-negative integer' });
    if (limitParam !== null && (!DIGITS.test(limitParam) || Number(limitParam) < 1)) {
      return json(400, { error: 'limit must be a positive integer' });
    }
    const limit = Math.min(limitParam === null ? defaultLimit : Number(limitParam), maxLimit);
    const entries = await source.readJournal(BigInt(clockParam), limit);
    instruments().journalEntriesServed.add(entries.length, { 'etchd.resource.type': type });
    return json(200, { entries: entries.map(serializeJournalEntry) });
  }

  return (request) =>
    inSpan('etchd.journal.request', { 'etchd.resource.type': type }, async (span) => {
      if (options.authorize !== undefined && !(await options.authorize(request))) {
        return json(401, { error: 'unauthorized' });
      }
      const url = new URL(request.url);
      const path = url.pathname;
      const isMaxClock = path === `${basePath}/maxClock`;
      const journalMatch = journalPattern.exec(path);
      if (!isMaxClock && journalMatch === null) return json(404, { error: 'not found' });
      if (journalMatch !== null && path !== journalPath) {
        return json(404, { error: `unknown resource type ${decodeURIComponent(journalMatch[1]!)}` });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json(405, { error: 'method not allowed' }, { allow: 'GET, HEAD' });
      }
      span.setAttribute('url.path', path);

      try {
        if (isMaxClock) return json(200, { maxClock: (await source.maxClock()).toString() });
        return await serveJournal(url);
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        return json(500, { error: 'journal unavailable' });
      }
    });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
