import { SpanStatusCode } from '@opentelemetry/api';
import { journalReadProblem, limitProblem, MAX_CLOCK } from './commit.ts';
import { inSpan, instruments } from './telemetry.ts';
import type { JournalEntry } from './types.ts';

export const JOURNAL_PROTOCOL_VERSION = 'v1';

export type JournalSource = {
  readJournal(afterClock: bigint, limit: number): Promise<JournalEntry[]>;
  maxClock(): Promise<bigint>;
};

export type JournalHandlerOptions = {
  /** Return false to answer 401. */
  authorize?: (request: Request) => boolean | Promise<boolean>;
  /** Path prefix the endpoints are mounted under, such as '/internal'. */
  basePath?: string;
  defaultLimit?: number;
  /**
   * Larger requested limits are lowered to this. A positive integer: there is no unlimited setting, so
   * one request can never pull the whole journal.
   */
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
const MAX_CLOCK_DIGITS = MAX_CLOCK.toString().length;

/**
 * Serves GET <basePath>/v1/maxClock and GET <basePath>/v1/journal?clock=<c>&limit=<n>,
 * where clock is exclusive and defaults to 0.
 */
export function createJournalHandler(
  source: JournalSource,
  options: JournalHandlerOptions = {},
): (request: Request) => Promise<Response> {
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  const defaultLimit = options.defaultLimit ?? 100;
  const maxLimit = options.maxLimit ?? 1000;
  for (const [name, value] of [['defaultLimit', defaultLimit], ['maxLimit', maxLimit]] as const) {
    const problem = limitProblem(value);
    if (problem !== undefined) throw new RangeError(`${name}: ${problem}`);
  }
  const maxClockPath = `${basePath}/${JOURNAL_PROTOCOL_VERSION}/maxClock`;
  const journalPath = `${basePath}/${JOURNAL_PROTOCOL_VERSION}/journal`;

  async function serveJournal(url: URL): Promise<Response> {
    const clockParam = url.searchParams.get('clock') ?? '0';
    const limitParam = url.searchParams.get('limit');
    // Length first, so a huge digit string is turned away before BigInt parses it.
    const significant = clockParam.replace(/^0+(?=\d)/, '');
    if (!DIGITS.test(clockParam) || significant.length > MAX_CLOCK_DIGITS) {
      return json(400, { error: `clock must be an integer from 0 to ${MAX_CLOCK}` });
    }
    if (limitParam !== null && (!DIGITS.test(limitParam) || Number(limitParam) < 1)) {
      return json(400, { error: 'limit must be a positive integer' });
    }
    const clock = BigInt(significant);
    const limit = Math.min(limitParam === null ? defaultLimit : Number(limitParam), maxLimit);
    const problem = journalReadProblem(clock, limit);
    if (problem !== undefined) return json(400, { error: problem });
    const entries = await source.readJournal(clock, limit);
    instruments().journalEntriesServed.add(entries.length);
    return json(200, { entries: entries.map(serializeJournalEntry) });
  }

  return (request) =>
    inSpan('etchd.journal.request', {}, async (span) => {
      if (options.authorize !== undefined && !(await options.authorize(request))) {
        return json(401, { error: 'unauthorized' });
      }
      const url = new URL(request.url);
      const path = url.pathname;
      if (path !== maxClockPath && path !== journalPath) return json(404, { error: 'not found' });
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return json(405, { error: 'method not allowed' }, { allow: 'GET, HEAD' });
      }
      span.setAttribute('url.path', path);

      try {
        if (path === maxClockPath) return json(200, { maxClock: (await source.maxClock()).toString() });
        return await serveJournal(url);
      } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        return json(500, { error: 'journal unavailable' });
      }
    });
}
