import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { context, trace } from '@opentelemetry/api';

const SERVICE_NAME = 'service-a-auth';
const otelLogger = logs.getLogger(SERVICE_NAME);

const SEVERITY = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
} as const;

export type LogLevel = keyof typeof SEVERITY;
export type LogValue = string | number | boolean | undefined;

// Text values often come from the client (username, path, etc.): truncate them
// so a malicious request cannot inflate the logs.
const MAX_LEN = 200;
export const clip = (value: string, max = MAX_LEN): string =>
  value.length > max ? `${value.slice(0, max)}…(+${value.length - max} car.)` : value;

/**
 * Emits a structured log:
 *  - through OpenTelemetry (-> collector -> Loki), with trace_id / span_id attached automatically;
 *  - AND as JSON on stdout, so `docker compose logs service-a` still works when
 *    the collector is unreachable (same format as services B, C, and D).
 */
export function log(level: LogLevel, message: string, attributes: Record<string, LogValue> = {}): void {
  // Remove empty fields and truncate overly long text.
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    clean[key] = typeof value === 'string' ? clip(value) : value;
  }

  otelLogger.emit({
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    body: message,
    attributes: clean,
    context: context.active(),
  });

  const spanContext = trace.getSpan(context.active())?.spanContext();
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: level.toUpperCase(),
      service: SERVICE_NAME,
      message,
      ...clean,
      trace_id: spanContext?.traceId ?? null,
      span_id: spanContext?.spanId ?? null,
    }),
  );
}
