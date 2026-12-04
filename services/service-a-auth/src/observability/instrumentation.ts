import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-grpc';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationType } from '@opentelemetry/sdk-metrics';
import { resourceFromAttributes } from '@opentelemetry/resources';

// Metrics: use the "pull" exporter without a separate server on port 9464.
// Express exposes metrics on GET /metrics (see server.ts).
export const prometheusExporter = new PrometheusExporter({ preventServerStart: true });

// Service A responds in 1-5 ms: with OpenTelemetry's default buckets (first
// bucket 0-5 ms), p95 stays "stuck" at 4.75 ms and hides any drift.
// These finer buckets make the actual latency visible.
export const LATENCY_BUCKETS_S = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

const sdk = new NodeSDK({
  // Service name as it appears in Jaeger (service) and Loki (service_name label).
  resource: resourceFromAttributes({ 'service.name': 'service-a-auth' }),

  // TRACES : OTLP gRPC -> otel-collector:4317 -> Jaeger
  // (the endpoint is read from OTEL_EXPORTER_OTLP_ENDPOINT)
  traceExporter: new OTLPTraceExporter(),

  // METRICS
  metricReader: prometheusExporter,

  // Apply the same fine-grained buckets to the automatic metric used by the
  // squad-wide dashboard (http_server_request_duration).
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
      // Overrides the Dockerfile's OTEL_NODE_ENABLED_INSTRUMENTATIONS variable
      // (which disabled http/express/undici...). USE metrics: CPU, memory...
      '@opentelemetry/instrumentation-host-metrics': { enabled: true },
      // Prometheus scrapes /metrics every 5 s and Docker checks /healthz every 10 s:
      // do not trace these probes, or "Recent traces" will be flooded by them.
      // They are still counted in the RED metrics (server.ts middleware); only the trace is suppressed.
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
