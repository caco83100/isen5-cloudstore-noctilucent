/* instrumentation.ts
 * Initialize OpenTelemetry BEFORE the rest of the application:
 *   - traces  -> collector (OTLP gRPC) -> Jaeger
 *   - logs    -> collector (OTLP gRPC) -> Loki
 *   - metrics -> exposed on GET /metrics (Prometheus format) through the OpenTelemetry exporter
 * Loaded at startup with: node --require ./dist/instrumentation.js dist/server.js
 */
import { NodeSDK, logs } from '@opentelemetry/sdk-node';
import { Context, SpanContext, TextMapGetter, TextMapPropagator, TextMapSetter, createContextKey, trace } from '@opentelemetry/api';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { HostMetrics } from '@opentelemetry/host-metrics';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation, ExpressLayerType } from '@opentelemetry/instrumentation-express';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';
import { PinoInstrumentation } from '@opentelemetry/instrumentation-pino';
import { RuntimeNodeInstrumentation } from '@opentelemetry/instrumentation-runtime-node';

// Collector address (provided by docker-compose; defaults to localhost).
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4317';

// Technical routes: neither traced nor counted in RED metrics.
export const TECHNICAL_ROUTES = ['/metrics', '/healthz', '/readyz'];

// Metrics: OpenTelemetry's Prometheus exporter.
// preventServerStart: do not open a second port; the Express /metrics route exposes it.
export const prometheusExporter = new PrometheusExporter({ preventServerStart: true });

// ------------------------------------------------------------------
// C is the saga entry point and does not trust the client's traceparent.
// The load generator sends a traceparent but never exports its parent span,
// which produced orphaned trace roots ("invalid parent span IDs" in Jaeger).
// C starts a NEW trace and keeps the client's context separately:
// server.ts attaches it as a "span link" to the saga.checkout span (no context is lost).
// TRUST_INCOMING_TRACEPARENT=true restores the previous behavior.
// Outgoing calls (A, B, D) continue to send the W3C traceparent as usual.
// ------------------------------------------------------------------
export const INCOMING_CONTEXT_KEY = createContextKey('cloudstore.incoming_span_context');
const TRUST_INCOMING = process.env.TRUST_INCOMING_TRACEPARENT === 'true';

class EntryPointPropagator implements TextMapPropagator {
  constructor(private readonly inner: TextMapPropagator) {}

  inject(ctx: Context, carrier: unknown, setter: TextMapSetter): void {
    this.inner.inject(ctx, carrier, setter);
  }

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const extracted = this.inner.extract(ctx, carrier, getter);
    if (TRUST_INCOMING) return extracted;
    const incoming: SpanContext | undefined = trace.getSpanContext(extracted);
    return incoming ? ctx.setValue(INCOMING_CONTEXT_KEY, incoming) : ctx;
  }

  fields(): string[] {
    return this.inner.fields();
  }
}

// Readable names for outgoing spans: "POST service-d /payments/charge" instead of "POST".
const DOWNSTREAM_NAMES: Record<string, string> = {
  [process.env.AUTH_SERVICE_URL || 'http://service-a:8081']: 'service-a',
  [process.env.CATALOG_SERVICE_URL || 'http://service-b:8082']: 'service-b',
  [process.env.PAYMENT_SERVICE_URL || 'http://service-d:8084']: 'service-d',
};

const sdk = new NodeSDK({
  // Service identity (name displayed in Jaeger, Loki, and Prometheus).
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'service-c-order',
    [ATTR_SERVICE_VERSION]: '1.1.0',
  }),

  // W3C propagation (traceparent + baggage), with C as the entry point (see above).
  textMapPropagator: new EntryPointPropagator(
    new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
  ),

  // Traces -> collector (gRPC, port 4317) -> Jaeger
  traceExporter: new OTLPTraceExporter({ url: endpoint }),

  // Logs -> collector (gRPC, port 4317) -> Loki
  logRecordProcessors: [new logs.BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: endpoint }) })],

  // Metrics -> scraped by Prometheus from GET /metrics.
  metricReader: prometheusExporter,

  // Instrumentation configuration.
  instrumentations: [
    // Do not trace Prometheus scrapes or Docker probes (/healthz, /readyz).
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (req) => TECHNICAL_ROUTES.some((route) => (req.url ?? '').startsWith(route)),
    }),
    // Express middleware (query, expressInit, cors, jsonParser...) created 25 of 44 spans;
    // keep only request handlers.
    new ExpressInstrumentation({ ignoreLayersType: [ExpressLayerType.MIDDLEWARE] }),
    // fetch() (undici): client span + W3C traceparent header to A, B, and D.
    // requestHook: records the destination service on the span.
    new UndiciInstrumentation({
      requestHook: (span, request) => {
        const downstream = DOWNSTREAM_NAMES[request.origin] ?? request.origin;
        span.updateName(`${request.method} ${downstream} ${request.path.split('?')[0]}`);
        span.setAttribute('peer.service', downstream);
      },
    }),
    // Logs are sent in server.ts (pino hook) to keep severity_text uppercase.
    // Instrumentation still adds trace_id / span_id to the console JSON.
    new PinoInstrumentation({ disableLogSending: true }),
    new RuntimeNodeInstrumentation(), // USE: event loop and V8 memory.
  ],
});

sdk.start();

// USE: process (and host) CPU and memory.
new HostMetrics({ name: 'service-c-order' }).start();

// Flush buffers (spans, logs) before shutdown; otherwise the latest data,
// often the most useful (e.g. a crash), is lost with the process.
let shuttingDown: Promise<void> | undefined;
export function shutdownTelemetry(timeoutMs = 3000): Promise<void> {
  if (!shuttingDown) {
    shuttingDown = Promise.race([
      sdk.shutdown().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }
  return shuttingDown;
}

// Normal container shutdown (docker compose stop / restart).
process.on('SIGTERM', () => {
  shutdownTelemetry().finally(() => process.exit(0));
});
