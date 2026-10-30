import {
  type Attributes,
  type Counter,
  type Histogram,
  type MeterProvider,
  type Span,
  SpanStatusCode,
  isSpanContextValid,
  metrics,
  trace,
} from '@opentelemetry/api';
import { EtchdError, StoreError } from './errors.ts';

const scope = 'etchd-base';
const tracer = trace.getTracer(scope);

type Instruments = {
  commitDuration: Histogram;
  versionConflicts: Counter;
  idempotentReplays: Counter;
  journalEntriesServed: Counter;
};

let instrumentsFor: MeterProvider | undefined;
let cached: Instruments | undefined;

// The metrics API has no proxy provider, so instruments are rebuilt if an SDK registers after import.
export function instruments(): Instruments {
  const provider = metrics.getMeterProvider();
  if (cached === undefined || provider !== instrumentsFor) {
    const meter = provider.getMeter(scope);
    cached = {
      commitDuration: meter.createHistogram('etchd.commit.duration', {
        unit: 'ms',
        description: 'Time to apply one commit in the store',
      }),
      versionConflicts: meter.createCounter('etchd.version_conflicts', {
        description: 'Writes rejected because the expected version was stale',
      }),
      idempotentReplays: meter.createCounter('etchd.idempotent_replays', {
        description: 'Creates answered from an existing idempotency key',
      }),
      journalEntriesServed: meter.createCounter('etchd.journal.entries_served', {
        description: 'Journal entries returned to readers',
      }),
    };
    instrumentsFor = provider;
  }
  return cached;
}

const isCallerError = (error: unknown) =>
  error instanceof EtchdError && !(error instanceof StoreError);

export function inSpan<R>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<R>,
): Promise<R> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      span.recordException(error instanceof Error ? error : String(error));
      if (!isCallerError(error)) span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}

export function activeTraceId(): string | undefined {
  const context = trace.getActiveSpan()?.spanContext();
  return context !== undefined && isSpanContextValid(context) ? context.traceId : undefined;
}
