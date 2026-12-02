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

// Les valeurs texte viennent souvent du client (username, chemin...) : on les
// tronque pour qu'une requête malveillante ne puisse pas gonfler les logs.
const MAX_LEN = 200;
export const clip = (value: string, max = MAX_LEN): string =>
  value.length > max ? `${value.slice(0, max)}…(+${value.length - max} car.)` : value;

/**
 * Émet un log structuré :
 *  - via OpenTelemetry (-> collector -> Loki), avec trace_id / span_id automatiques ;
 *  - ET en JSON sur la sortie standard, pour que `docker compose logs service-a`
 *    fonctionne même si le collector est injoignable (même format que B, C et D).
 */
export function log(level: LogLevel, message: string, attributes: Record<string, LogValue> = {}): void {
  // On retire les champs vides et on tronque les textes trop longs.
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
