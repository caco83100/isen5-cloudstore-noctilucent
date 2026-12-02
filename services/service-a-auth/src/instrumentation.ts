import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationType } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';

// METRICS : exporter en mode "pull", sans serveur fantôme sur le port 9464.
// Les métriques sont exposées par Express sur GET /metrics (voir server.ts).
export const prometheusExporter = new PrometheusExporter({ preventServerStart: true });

// A répond en 1 à 5 ms : avec les buckets par défaut d'OpenTelemetry (premier
// bucket 0-5 ms), la p95 reste « collée » à 4,75 ms et ne montre aucune dérive.
// Ces buckets plus fins rendent la latence réelle visible.
export const LATENCY_BUCKETS_S = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

const sdk = new NodeSDK({
  // Nom du service tel qu'il apparaîtra dans Jaeger (service) et Loki (label service_name)
  resource: resourceFromAttributes({ 'service.name': 'service-a-auth' }),

  // TRACES : OTLP gRPC -> otel-collector:4317 -> Jaeger
  // (l'endpoint est lu dans OTEL_EXPORTER_OTLP_ENDPOINT)
  traceExporter: new OTLPTraceExporter(),

  // METRICS
  metricReader: prometheusExporter,

  // Même découpage fin pour la métrique automatique utilisée par le dashboard
  // global de la squad (http_server_request_duration).
  views: [
    {
      instrumentName: 'http.server.request.duration',
      aggregation: {
        type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
        options: { boundaries: LATENCY_BUCKETS_S },
      },
    },
  ],

  // LOGS : OTLP gRPC -> otel-collector:4317 -> Loki
  logRecordProcessors: [new BatchLogRecordProcessor({ exporter: new OTLPLogExporter() })],

  instrumentations: [
    getNodeAutoInstrumentations({
      // Remplace la variable d'env OTEL_NODE_ENABLED_INSTRUMENTATIONS du Dockerfile
      // (qui désactivait http/express/undici...). Métriques USE : CPU, mémoire...
      '@opentelemetry/instrumentation-host-metrics': { enabled: true },
      // Prometheus appelle /metrics toutes les 5 s et Docker /healthz toutes les 10 s : on ne les trace pas,
      // sinon « Traces récentes » est noyé sous ces sondes. Elles restent comptées dans les métriques RED
      // (middleware de server.ts) ; seule la trace est supprimée.
      '@opentelemetry/instrumentation-http': {
        ignoreIncomingRequestHook: (req) => {
          const path = (req.url ?? '').split('?')[0];
          return path === '/metrics' || path === '/healthz';
        },
      },
    }),
  ],
});

sdk.start();
