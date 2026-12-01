/* instrumentation.ts
 * Initialise OpenTelemetry AVANT le reste de l'application :
 *   - traces  -> collector (OTLP gRPC) -> Jaeger
 *   - logs    -> collector (OTLP gRPC) -> Loki
 *   - metrics -> exposées sur GET /metrics (format Prometheus) via l'exporter OpenTelemetry
 * Chargé au démarrage avec : node --require ./dist/instrumentation.js dist/server.js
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

// Adresse du collector (fournie par docker-compose, sinon localhost)
const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || 'http://localhost:4317';

// Routes techniques : ni tracées, ni comptées dans le RED
export const TECHNICAL_ROUTES = ['/metrics', '/healthz', '/readyz'];

// Métriques : l'exporter Prometheus d'OpenTelemetry.
// preventServerStart: on n'ouvre pas de 2e port, c'est la route Express /metrics qui l'expose.
export const prometheusExporter = new PrometheusExporter({ preventServerStart: true });

// ------------------------------------------------------------------
// C est le point d'entrée de la saga : il ne fait pas confiance au traceparent du client.
// Le load generator envoie un traceparent dont il n'exporte jamais le span parent :
// les traces avaient donc une racine orpheline ("invalid parent span IDs" dans Jaeger).
// Ici, C démarre une NOUVELLE trace et garde le contexte du client à part :
// server.ts l'attache en "span link" sur le span saga.checkout (on ne perd pas l'info).
// TRUST_INCOMING_TRACEPARENT=true rétablit l'ancien comportement.
// Les appels sortants (A, B, D) continuent d'envoyer le traceparent W3C normalement.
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

// Nom lisible pour les spans sortants : "POST service-d /payments/charge" au lieu de "POST"
const DOWNSTREAM_NAMES: Record<string, string> = {
  [process.env.AUTH_SERVICE_URL || 'http://service-a:8081']: 'service-a',
  [process.env.CATALOG_SERVICE_URL || 'http://service-b:8082']: 'service-b',
  [process.env.PAYMENT_SERVICE_URL || 'http://service-d:8084']: 'service-d',
};

const sdk = new NodeSDK({
  // Identité du service (nom affiché dans Jaeger, Loki et Prometheus)
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'service-c-order',
    [ATTR_SERVICE_VERSION]: '1.1.0',
  }),

  // Propagation W3C (traceparent + baggage), avec C comme point d'entrée (voir plus haut)
  textMapPropagator: new EntryPointPropagator(
    new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
  ),

  // Traces -> collector (gRPC, port 4317) -> Jaeger
  traceExporter: new OTLPTraceExporter({ url: endpoint }),

  // Logs -> collector (gRPC, port 4317) -> Loki
  logRecordProcessors: [new logs.BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: endpoint }) })],

  // Metrics -> lues par Prometheus sur GET /metrics
  metricReader: prometheusExporter,

  // Ce qu'on instrumente
  instrumentations: [
    // On ne trace pas le scraping Prometheus ni les sondes Docker (/healthz, /readyz)
    new HttpInstrumentation({
      ignoreIncomingRequestHook: (req) => TECHNICAL_ROUTES.some((route) => (req.url ?? '').startsWith(route)),
    }),
    // Les middlewares Express (query, expressInit, cors, jsonParser…) faisaient 25 spans sur 44 :
    // on ne garde que les request handlers.
    new ExpressInstrumentation({ ignoreLayersType: [ExpressLayerType.MIDDLEWARE] }),
    // fetch() (undici) : span client + en-tête W3C traceparent vers A, B et D.
    // requestHook : le span dit vers quel service il part.
    new UndiciInstrumentation({
      requestHook: (span, request) => {
        const downstream = DOWNSTREAM_NAMES[request.origin] ?? request.origin;
        span.updateName(`${request.method} ${downstream} ${request.path.split('?')[0]}`);
        span.setAttribute('peer.service', downstream);
      },
    }),
    // L'envoi des logs se fait dans server.ts (hook pino) pour avoir un severity_text en majuscules.
    // L'instrumentation ajoute quand même trace_id / span_id au JSON de la console.
    new PinoInstrumentation({ disableLogSending: true }),
    new RuntimeNodeInstrumentation(), // USE : boucle d'événements, mémoire V8
  ],
});

sdk.start();

// USE : CPU et mémoire du processus (et de la machine)
new HostMetrics({ name: 'service-c-order' }).start();

// Vide les buffers (spans, logs) avant l'arrêt : sinon les dernières données,
// souvent les plus utiles (un crash), sont perdues avec le processus.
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

// Arrêt normal du conteneur (docker compose stop / restart)
process.on('SIGTERM', () => {
  shutdownTelemetry().finally(() => process.exit(0));
});
