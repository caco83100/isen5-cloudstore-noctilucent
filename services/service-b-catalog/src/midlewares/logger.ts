import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { trace } from '@opentelemetry/api';

const SERVICE_NAME = 'service-b-catalog';
const otelLogger = logs.getLogger(SERVICE_NAME);

// Business fields attached to a log (route, product_id, reservation_id...).
// They become filterable fields in Loki.
export type LogAttributes = Record<string, string | number | boolean>;

type Level = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
const SEVERITY: Record<Level, SeverityNumber> = {
  DEBUG: SeverityNumber.DEBUG,
  INFO: SeverityNumber.INFO,
  WARN: SeverityNumber.WARN,
  ERROR: SeverityNumber.ERROR,
};

// Minimum level written (LOG_LEVEL=DEBUG to see everything). Default INFO:
// DEBUG lines (e.g. "Products listed", called by C on every checkout) are dropped.
const MIN_LEVEL: Level = (['DEBUG', 'INFO', 'WARN', 'ERROR'] as Level[]).includes(
  (process.env.LOG_LEVEL ?? '').toUpperCase() as Level,
)
  ? ((process.env.LOG_LEVEL as string).toUpperCase() as Level)
  : 'INFO';

function log(level: Level, message: string, attributes: LogAttributes = {}) {
  if (SEVERITY[level] < SEVERITY[MIN_LEVEL]) return;
  // Console: one JSON line (docker compose logs), with the active trace context
  const span = trace.getActiveSpan()?.spanContext();
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: SERVICE_NAME,
    message,
    ...attributes,
    trace_id: span?.traceId ?? null,
    span_id: span?.spanId ?? null,
  });
  if (level === 'ERROR') console.error(line);
  else console.log(line);

  // Loki: the SDK attaches trace_id / span_id of the active span automatically
  otelLogger.emit({ severityNumber: SEVERITY[level], severityText: level, body: message, attributes });
}

/** High-volume detail with no diagnostic value by default (hidden unless LOG_LEVEL=DEBUG). */
export const logDebug = (message: string, attributes?: LogAttributes) => log('DEBUG', message, attributes);

/** Normal business event (stock reserved, products listed...). */
export const logInfo = (message: string, attributes?: LogAttributes) => log('INFO', message, attributes);

/** Request rejected because of the client (4xx): expected, not a service failure. */
export const logWarn = (message: string, attributes?: LogAttributes) => log('WARN', message, attributes);

/** Service failure (5xx, unexpected exception). */
export const logError = (message: string, attributes?: LogAttributes) => log('ERROR', message, attributes);
